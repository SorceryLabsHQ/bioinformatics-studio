/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Slides store — one deck document per file tab (keyed by tabId, like
 * the canvas store). Every committed mutation: deck → canonical JSON →
 * noteEdit(tabId, json). The workbench then does what it does for code
 * files: dirty flag, hot-exit backup, BroadcastChannel mirror into
 * other windows. Backups therefore carry deck JSON; buffers carry the
 * real .pptx bytes (base64) — SlidesView renders
 * `backups[id] ? json : parse(buffer)`.
 *
 * Undo = canonical-JSON snapshots: decks are small (tens of KB), so
 * whole-doc snapshots beat inverse ops on robustness. Drag/resize is
 * transient (mutate commit:false) until pointer-up commits once. */

import { create } from "zustand"
import { useWorkbench } from "@/lib/workbench"
import { canonical, newDeck, slideAt } from "./model/ops"
import { publishDeck } from "./collab"
import type { DeckDoc } from "./model/types"
import { writePptx } from "./model/pptx-write"

export interface SlidesDoc {
  deck: DeckDoc
  /** canonical JSON at last ingest/save — dirty = canonical !== saved */
  savedJson: string
  history: string[]
  hIdx: number
  /** selection state */
  slideId: string
  elIds: string[]
  zoom: number // stage scale, 0 = fit-to-view
  editingElId?: string
  /** last focused cell inside an editing table — context-menu row/col
   *  ops anchor here (append at end when absent) */
  cellSel?: { r: number; c: number }
  /** a remote deck arrived while we were dirty — banner, not overwrite */
  pendingRemote?: DeckDoc
  presenting?: boolean
  presentIdx?: number
}

interface SlidesState {
  docs: Record<string, SlidesDoc>
  /** create/replace a doc from parsed deck + its canonical baseline */
  ingest: (tabId: string, deck: DeckDoc) => void
  /** drop state for a closed tab */
  drop: (tabId: string) => void
  /** mutate with history + noteEdit (commit) or transiently */
  mutate: (tabId: string, fn: (d: DeckDoc) => DeckDoc, commit?: boolean) => void
  /** end of a transient drag: fold current deck into history+dirty */
  commit: (tabId: string) => void
  undo: (tabId: string) => void
  redo: (tabId: string) => void
  canUndo: (tabId: string) => boolean
  canRedo: (tabId: string) => boolean
  select: (tabId: string, slideId: string, elIds?: string[]) => void
  selectEls: (tabId: string, elIds: string[]) => void
  setZoom: (tabId: string, zoom: number) => void
  setEditing: (tabId: string, elId?: string) => void
  setCell: (tabId: string, cell?: { r: number; c: number }) => void
  setPresenting: (tabId: string, on: boolean, idx?: number) => void
  /** deck → .pptx bytes → base64 for wb.saveFile */
  serialize: (tabId: string) => Promise<string | null>
  /** mark the just-saved canonical as clean */
  markSaved: (tabId: string) => void
  /** remote op (collab channel / another window): adopt or stash */
  applyRemote: (tabId: string, deck: DeckDoc) => void
  adoptRemote: (tabId: string) => void
  doc: (tabId: string) => SlidesDoc | undefined
}

const HISTORY_MAX = 100

export const useSlides = create<SlidesState>((set, get) => ({
  docs: {},

  doc: (tabId) => get().docs[tabId],

  ingest: (tabId, deck) =>
    set((s) => {
      const cur = s.docs[tabId]
      const json = canonical(deck)
      // no-op when the incoming deck equals what we already hold —
      // backups echo our own noteEdit after every mutate; re-ingesting
      // them would reset history to hIdx=0 and silently kill undo
      if (cur && canonical(cur.deck) === json) return s
      // a same-bytes reload (buffer re-read of the saved file) is also
      // free — history survives
      if (cur && cur.savedJson === json && cur.history.length) return s
      return {
        docs: {
          ...s.docs,
          [tabId]: {
            deck,
            savedJson: json,
            history: [json],
            hIdx: 0,
            slideId: deck.slides[0]?.id ?? "",
            elIds: [],
            zoom: 0,
          },
        },
      }
    }),

  drop: (tabId) =>
    set((s) => {
      const { [tabId]: _gone, ...docs } = s.docs
      return { docs }
    }),

  mutate: (tabId, fn, commit = true) => {
    const d = get().docs[tabId]
    if (!d) return
    const deck = fn(d.deck)
    if (deck === d.deck) return
    const json = canonical(deck)
    set((s) => {
      const cur = s.docs[tabId]
      if (!cur) return s
      const history = commit
        ? [...cur.history.slice(0, cur.hIdx + 1), json].slice(-HISTORY_MAX)
        : cur.history
      return {
        docs: {
          ...s.docs,
          [tabId]: {
            ...cur, deck,
            history,
            hIdx: commit ? history.length - 1 : cur.hIdx,
          },
        },
      }
    })
    if (commit) {
      useWorkbench.getState().noteEdit(tabId, json)
      publishDeck(tabId, deck)
    }
  },

  commit: (tabId) => {
    const d = get().docs[tabId]
    if (!d) return
    const json = canonical(d.deck)
    if (json === d.history[d.hIdx]) return
    set((s) => {
      const cur = s.docs[tabId]
      if (!cur) return s
      const history = [...cur.history.slice(0, cur.hIdx + 1), json].slice(-HISTORY_MAX)
      return {
        docs: { ...s.docs, [tabId]: { ...cur, history, hIdx: history.length - 1 } },
      }
    })
    useWorkbench.getState().noteEdit(tabId, json)
    publishDeck(tabId, d.deck)
  },

  undo: (tabId) => {
    const d = get().docs[tabId]
    if (!d || d.hIdx <= 0) return
    const hIdx = d.hIdx - 1
    set((s) => ({
      docs: {
        ...s.docs,
        [tabId]: { ...s.docs[tabId], deck: JSON.parse(d.history[hIdx]) as DeckDoc, hIdx },
      },
    }))
    useWorkbench.getState().noteEdit(tabId, d.history[hIdx])
  },

  redo: (tabId) => {
    const d = get().docs[tabId]
    if (!d || d.hIdx >= d.history.length - 1) return
    const hIdx = d.hIdx + 1
    set((s) => ({
      docs: {
        ...s.docs,
        [tabId]: { ...s.docs[tabId], deck: JSON.parse(d.history[hIdx]) as DeckDoc, hIdx },
      },
    }))
    useWorkbench.getState().noteEdit(tabId, d.history[hIdx])
  },

  canUndo: (tabId) => (get().docs[tabId]?.hIdx ?? 0) > 0,
  canRedo: (tabId) => {
    const d = get().docs[tabId]
    return !!d && d.hIdx < d.history.length - 1
  },

  select: (tabId, slideId, elIds) => {
    /* switching slides while the text/table editor is open would drop
     * the uncommitted text — blur first so its onBlur commit runs */
    ;(document.activeElement as HTMLElement | null)?.blur()
    set((s) => {
      const d = s.docs[tabId]
      if (!d) return s
      return {
        docs: {
          ...s.docs,
          [tabId]: {
            ...d, slideId,
            elIds: elIds ?? (slideId === d.slideId ? d.elIds : []),
            editingElId: undefined,
          },
        },
      }
    })
  },

  selectEls: (tabId, elIds) =>
    set((s) => {
      const d = s.docs[tabId]
      if (!d) return s
      return { docs: { ...s.docs, [tabId]: { ...d, elIds } } }
    }),

  setZoom: (tabId, zoom) =>
    set((s) => {
      const d = s.docs[tabId]
      if (!d) return s
      return { docs: { ...s.docs, [tabId]: { ...d, zoom } } }
    }),

  setEditing: (tabId, elId) =>
    set((s) => {
      const d = s.docs[tabId]
      if (!d) return s
      return { docs: { ...s.docs, [tabId]: { ...d, editingElId: elId } } }
    }),

  setCell: (tabId, cell) =>
    set((s) => {
      const d = s.docs[tabId]
      if (!d) return s
      return { docs: { ...s.docs, [tabId]: { ...d, cellSel: cell } } }
    }),

  setPresenting: (tabId, on, idx) =>
    set((s) => {
      const d = s.docs[tabId]
      if (!d) return s
      return {
        docs: {
          ...s.docs,
          [tabId]: {
            ...d, presenting: on,
            presentIdx: on ? idx ?? d.deck.slides.findIndex((x) => x.id === d.slideId) : undefined,
          },
        },
      }
    }),

  serialize: async (tabId) => {
    const d = get().docs[tabId]
    if (!d) return null
    const buf = await writePptx(d.deck)
    // chunked btoa — same path as units.dataUri
    const bytes = new Uint8Array(buf)
    let bin = ""
    for (let i = 0; i < bytes.length; i += 0x8000)
      bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
    return btoa(bin)
  },

  markSaved: (tabId) =>
    set((s) => {
      const d = s.docs[tabId]
      if (!d) return s
      return {
        docs: {
          ...s.docs,
          [tabId]: { ...d, savedJson: canonical(d.deck) },
        },
      }
    }),

  applyRemote: (tabId, deck) =>
    set((s) => {
      const d = s.docs[tabId]
      if (!d) return s
      if (canonical(d.deck) === canonical(deck)) return s
      const dirty = canonical(d.deck) !== d.savedJson
      if (dirty) {
        return { docs: { ...s.docs, [tabId]: { ...d, pendingRemote: deck } } }
      }
      return {
        docs: {
          ...s.docs,
          [tabId]: {
            ...d, deck,
            savedJson: canonical(deck),
            history: [...d.history.slice(0, d.hIdx + 1), canonical(deck)].slice(-HISTORY_MAX),
            hIdx: Math.min(d.hIdx + 1, HISTORY_MAX - 1),
          },
        },
      }
    }),

  adoptRemote: (tabId) =>
    set((s) => {
      const d = s.docs[tabId]
      if (!d?.pendingRemote) return s
      const json = canonical(d.pendingRemote)
      return {
        docs: {
          ...s.docs,
          [tabId]: {
            ...d, deck: d.pendingRemote, pendingRemote: undefined,
            history: [json], hIdx: 0,
          },
        },
      }
    }),
}))

/** convenience selector helpers */
export function slideElements(d: SlidesDoc | undefined) {
  return d ? slideAt(d.deck, d.slideId)?.elements ?? [] : []
}
export function newDoc(): DeckDoc {
  return newDeck()
}
