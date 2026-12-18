/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { create } from "zustand"
import { api } from "@/lib/api"
import { standaloneWindow } from "@/lib/standalone"
import { track } from "@/lib/posthog"

/* Docking model, after VS Code's editorGrid + editorDropTarget:
 * each area owns a binary split tree — leaves are panes (tab bar +
 * stacked content), splits are row/col pairs separated by a sash.
 * Dragging a tab onto a pane's edge splits it; the center merges.
 * Both the editor area and the bottom area share the same model, so
 * files, diffs and terminals can live in either. */

export type TabKind =
  | "file"
  | "diff"
  | "terminal"
  | "campaign"
  | "graph"
  | "chat"

export type PaneTab = {
  id: string
  kind: TabKind
  title: string
  dirty?: boolean
  /** file tabs: workspace id + workspace-relative path */
  ws?: string
  path?: string
  /** preview tabs are italic + replaced by the next single-click open */
  preview?: boolean
  /** vanished on disk while open (dirty tab kept alive) */
  deleted?: boolean
  /** save hit an etag conflict — the server's current etag */
  conflictEtag?: string
  /** the agent opened this tab in the background — glyph marker,
   *  never conflated with dirty ● */
  agent?: boolean
  /** campaign tabs: which campaign the knowledge graph shows */
  campaignId?: string
  /** graph tabs: which agent knowledge graph to show */
  graphId?: string
  /** chat tabs docked from the session strip: which conversation this
   *  tab binds to — unset = the whole chat surface (rail-icon dock) */
  sessionId?: string
}

export type Pane = { id: string; tabs: PaneTab[]; active: string | null }

export type PaneNode =
  | { t: "leaf"; id: string; pane: string }
  | { t: "split"; id: string; dir: "row" | "col"; children: [PaneNode, PaneNode] }

export type AreaId = "editor" | "bottom"
export type DropZone = "left" | "right" | "up" | "down" | "center"

type Drag = { tab: PaneTab; fromPane: string; fromArea: AreaId }

const nid = (p: string) => `${p}${Math.random().toString(36).slice(2, 9)}`
const leaf = (pane: string): PaneNode => ({ t: "leaf", id: nid("n"), pane })

function removeLeaf(node: PaneNode, pane: string): PaneNode | null {
  if (node.t === "leaf") return node.pane === pane ? null : node
  const a = removeLeaf(node.children[0], pane)
  const b = removeLeaf(node.children[1], pane)
  if (a && b) return { ...node, children: [a, b] }
  return a ?? b
}

function replaceLeaf(node: PaneNode, pane: string, next: PaneNode): PaneNode {
  if (node.t === "leaf") return node.pane === pane ? next : node
  return {
    ...node,
    children: [
      replaceLeaf(node.children[0], pane, next),
      replaceLeaf(node.children[1], pane, next),
    ],
  }
}

export function firstLeaf(node: PaneNode): string {
  return node.t === "leaf" ? node.pane : firstLeaf(node.children[0])
}

function leafHasPane(node: PaneNode, pane: string): boolean {
  for (const p of leaves(node)) if (p === pane) return true
  return false
}

function* leaves(node: PaneNode): Generator<string> {
  if (node.t === "leaf") yield node.pane
  else {
    yield* leaves(node.children[0])
    yield* leaves(node.children[1])
  }
}

function hasTab(node: PaneNode, panes: Record<string, Pane>, tabId: string): string | null {
  for (const p of leaves(node)) if (panes[p]?.tabs.some((t) => t.id === tabId)) return p
  return null
}

/* Land a constructed tab at (area, pane, zone) — center merges, edges
 * split the target leaf; a tab with the same id already open in THIS
 * area just activates instead of duplicating. Shared by explorer file
 * drops (dropFile) and rail-item docks (dropDockItem). */
function landTab(
  s: PanesState,
  area: AreaId,
  targetPane: string,
  zone: DropZone,
  tab: PaneTab
): Pick<PanesState, "areas" | "panes" | "focused"> {
  const panes = { ...s.panes }
  const focused = { ...s.focused }
  const roots: Record<AreaId, PaneNode | null> = { ...s.areas }

  const root = roots[area]
  const existing = root ? hasTab(root, panes, tab.id) : null
  if (existing) {
    panes[existing] = { ...panes[existing], active: tab.id }
    focused[area] = existing
    return { panes, areas: roots, focused }
  }

  if (zone === "center" || !root) {
    const tp = panes[targetPane] ?? { id: targetPane, tabs: [], active: null }
    panes[targetPane] = { ...tp, tabs: [...tp.tabs, tab], active: tab.id }
    if (!root) roots[area] = leaf(targetPane)
    focused[area] = targetPane
  } else {
    const p = nid("p")
    panes[p] = { id: p, tabs: [tab], active: tab.id }
    const newLeaf = leaf(p)
    const oldLeaf: PaneNode = { t: "leaf", id: nid("n"), pane: targetPane }
    const dir = zone === "left" || zone === "right" ? "row" : "col"
    const before = zone === "left" || zone === "up"
    roots[area] = replaceLeaf(root, targetPane, {
      t: "split",
      id: nid("n"),
      dir,
      children: before ? [newLeaf, oldLeaf] : [oldLeaf, newLeaf],
    })
    focused[area] = p
  }
  return { panes, areas: roots, focused }
}

/** Which tab a dock drag becomes — chat is the one surface that makes
 *  sense living next to files/terminals. Dragging a session chip out
 *  of the chat strip carries that session and docks a tab bound to
 *  just that conversation; the rail icon docks the whole surface. */
export function dockTabFor(
  id: string,
  session?: { id: string; title?: string }
): PaneTab | null {
  if (id !== "chat") return null
  if (session?.id)
    return {
      id: `chat:${session.id}`,
      kind: "chat",
      title: session.title?.trim() || "Chat",
      sessionId: session.id,
    }
  return { id: "chat", kind: "chat", title: "Chat" }
}

export type PersistedPanes = {
  areas?: unknown
  panes?: unknown
  focused?: unknown
} | null

type PanesState = {
  hydrated: boolean
  areas: Record<AreaId, PaneNode | null>
  panes: Record<string, Pane>
  focused: Record<AreaId, string | null>
  drag: Drag | null

  hydrate: (data: PersistedPanes) => void
  openTab: (area: AreaId, tab: PaneTab, paneId?: string) => void
  /** patch tab fields in whichever pane holds it (dirty/preview/…) */
  patchTab: (tabId: string, patch: Partial<PaneTab>) => void
  /** renames an open file tab — remaps the tab's id/title/path AND the
   *  pane.active reference (patchTab can't touch pane-level fields) */
  retargetTab: (
    oldId: string,
    patch: { id: string; title?: string; path?: string }
  ) => void
  /** where a tab lives — {area, paneId} or null */
  findTab: (tabId: string) => { area: AreaId; paneId: string } | null
  openDiff: () => void
  newTab: (area: AreaId, termType?: "tmux" | "bash") => void
  activate: (area: AreaId, paneId: string, tabId: string) => void
  closeTab: (area: AreaId, paneId: string, tabId: string) => void
  focusPane: (area: AreaId, paneId: string) => void
  beginDrag: (area: AreaId, paneId: string, tab: PaneTab) => void
  endDrag: () => void
  dropTab: (area: AreaId, targetPane: string, zone: DropZone) => void
  /** a file dragged from the explorer — open (or split-open) it here */
  dropFile: (
    area: AreaId,
    targetPane: string,
    zone: DropZone,
    file: { ws: string; path: string; title: string }
  ) => void
  /** a dockable item (chat icon or a chat session chip) dropped onto a
   *  pane — same landing geometry as a file drop; the source keeps its
   *  home (rail item stays, session stays in the chat strip) */
  dropDockItem: (
    area: AreaId,
    targetPane: string,
    zone: DropZone,
    itemId: string,
    session?: { id: string; title?: string }
  ) => void
  dropOnEmpty: (area: AreaId) => void
}

function seedEmpty(): Pick<PanesState, "areas" | "panes" | "focused"> {
  const p = nid("p")
  return {
    areas: { editor: leaf(p), bottom: null },
    panes: { [p]: { id: p, tabs: [], active: null } },
    focused: { editor: p, bottom: null },
  }
}

export const usePanes = create<PanesState>((set, get) => ({
  hydrated: false,
  areas: { editor: null, bottom: null },
  panes: {},
  focused: { editor: null, bottom: null },
  drag: null,

  hydrate: (data) => {
    if (get().hydrated) return
    const areas = data?.areas as PanesState["areas"] | undefined
    const panes = data?.panes as PanesState["panes"] | undefined
    const focused = data?.focused as PanesState["focused"] | undefined
    if (areas && panes && Object.keys(panes).length > 0) {
      set({
        hydrated: true,
        areas,
        panes,
        focused: focused ?? { editor: null, bottom: null },
      })
    } else {
      set({ hydrated: true, ...seedEmpty() })
    }
  },

  openTab: (area, tab, paneId) => {
    if (tab.kind === "file") {
      const ext = tab.path?.includes(".")
        ? tab.path.slice(tab.path.lastIndexOf(".") + 1).toLowerCase()
        : "(none)"
      track("file_opened", { ext })
    } else if (tab.kind === "terminal") {
      track("terminal_opened")
    } else {
      track("tab_opened", { kind: tab.kind })
    }
    set((s) => {
      const root = s.areas[area]
      // Already open somewhere in this area -> just activate it.
      const existing = root ? hasTab(root, s.panes, tab.id) : null
      if (existing) {
        return {
          panes: {
            ...s.panes,
            [existing]: { ...s.panes[existing], active: tab.id },
          },
          focused: { ...s.focused, [area]: existing },
        }
      }
      // paneId only counts if it lives in THIS area — a caller handing
      // us a bottom pane while opening into "editor" must not dock the
      // tab into the terminal panel
      const wanted = paneId && root && leafHasPane(root, paneId) ? paneId : null
      const target = wanted ?? s.focused[area] ?? (root ? firstLeaf(root) : null)
      if (target && s.panes[target]) {
        const pane = s.panes[target]
        return {
          panes: {
            ...s.panes,
            [target]: { ...pane, tabs: [...pane.tabs, tab], active: tab.id },
          },
          focused: { ...s.focused, [area]: target },
        }
      }
      // Area empty -> first pane.
      const p = nid("p")
      return {
        areas: { ...s.areas, [area]: leaf(p) },
        panes: { ...s.panes, [p]: { id: p, tabs: [tab], active: tab.id } },
        focused: { ...s.focused, [area]: p },
      }
    })
  },

  patchTab: (tabId, patch) =>
    set((s) => {
      for (const [area, root] of Object.entries(s.areas) as [AreaId, PaneNode | null][]) {
        void area
        if (!root) continue
        for (const p of leaves(root)) {
          const pane = s.panes[p]
          const tab = pane?.tabs.find((t) => t.id === tabId)
          if (!tab) continue
          // identical patch → no-op: keeps sync/receiver paths from
          // churning fresh pane objects (and re-renders) when nothing
          // actually changed
          if (Object.keys(patch).every((k) => tab[k as keyof PaneTab] === patch[k as keyof PaneTab]))
            return s
          return {
            panes: {
              ...s.panes,
              [p]: {
                ...pane,
                tabs: pane.tabs.map((t) => (t.id === tabId ? { ...t, ...patch } : t)),
              },
            },
          }
        }
      }
      return s
    }),

  retargetTab: (oldId, patch) =>
    set((s) => {
      for (const [area, root] of Object.entries(s.areas) as [AreaId, PaneNode | null][]) {
        void area
        if (!root) continue
        for (const p of leaves(root)) {
          const pane = s.panes[p]
          const tab = pane?.tabs.find((t) => t.id === oldId)
          if (!tab) continue
          return {
            panes: {
              ...s.panes,
              [p]: {
                ...pane,
                active: pane.active === oldId ? patch.id : pane.active,
                tabs: pane.tabs.map((t) => (t.id === oldId ? { ...t, ...patch } : t)),
              },
            },
          }
        }
      }
      return s
    }),

  findTab: (tabId) => {
    const s = get()
    for (const [area, root] of Object.entries(s.areas) as [AreaId, PaneNode | null][]) {
      if (!root) continue
      for (const p of leaves(root)) {
        if (s.panes[p]?.tabs.some((t) => t.id === tabId)) return { area, paneId: p }
      }
    }
    return null
  },

  openDiff: () =>
    get().openTab("editor", {
      id: "diff:working-changes",
      kind: "diff",
      title: "Working changes",
    }),

  newTab: (area, termType) => {
    const kind: TabKind = area === "bottom" ? "terminal" : "file"
    const n =
      Object.values(get().panes).reduce(
        (acc, p) => acc + p.tabs.filter((t) => t.kind === kind).length,
        0
      ) + 1
    get().openTab(area, {
      id: `${kind === "terminal" ? (termType === "tmux" ? "tmux" : "term") : "file"}:${nid("")}`,
      kind,
      title:
        kind === "terminal"
          ? termType === "tmux"
            ? `tmux-${n}`
            : `bash-${n}`
          : `untitled-${n}`,
    })
  },

  activate: (area, paneId, tabId) =>
    set((s) => ({
      panes: { ...s.panes, [paneId]: { ...s.panes[paneId], active: tabId } },
      focused: { ...s.focused, [area]: paneId },
    })),

  closeTab: (area, paneId, tabId) =>
    set((s) => {
      const pane = s.panes[paneId]
      if (!pane) return s
      const idx = pane.tabs.findIndex((t) => t.id === tabId)
      const tabs = pane.tabs.filter((t) => t.id !== tabId)
      const panes = { ...s.panes }
      let root = s.areas[area]
      const focused = { ...s.focused }
      if (tabs.length === 0) {
        delete panes[paneId]
        if (root) root = removeLeaf(root, paneId)
        if (focused[area] === paneId) focused[area] = root ? firstLeaf(root) : null
      } else {
        panes[paneId] = {
          ...pane,
          tabs,
          active:
            pane.active === tabId
              ? (tabs[Math.min(idx, tabs.length - 1)]?.id ?? null)
              : pane.active,
        }
      }
      return { panes, areas: { ...s.areas, [area]: root }, focused }
    }),

  focusPane: (area, paneId) =>
    set((s) => ({ focused: { ...s.focused, [area]: paneId } })),

  beginDrag: (area, paneId, tab) =>
    set({ drag: { tab, fromPane: paneId, fromArea: area } }),

  endDrag: () => set({ drag: null }),

  dropTab: (area, targetPane, zone) =>
    set((s) => {
      const d = s.drag
      if (!d || !s.panes[targetPane]) return { drag: null }
      const src = s.panes[d.fromPane]

      // Moving a pane's only tab onto its own center/edge is a no-op.
      if (d.fromPane === targetPane && d.fromArea === area) {
        if (zone === "center" || src.tabs.length === 1) return { drag: null }
      }

      const panes = { ...s.panes }
      const focused = { ...s.focused }

      // 1. Take the tab out of its source pane; prune the leaf if emptied.
      let roots: Record<AreaId, PaneNode | null> = { ...s.areas }
      const srcTabs = src.tabs.filter((t) => t.id !== d.tab.id)
      if (srcTabs.length === 0) {
        delete panes[d.fromPane]
        const srcRoot = roots[d.fromArea]
        if (srcRoot) roots[d.fromArea] = removeLeaf(srcRoot, d.fromPane)
        if (focused[d.fromArea] === d.fromPane)
          focused[d.fromArea] = roots[d.fromArea] ? firstLeaf(roots[d.fromArea]!) : null
      } else {
        panes[d.fromPane] = {
          ...src,
          tabs: srcTabs,
          active: src.active === d.tab.id ? srcTabs[0].id : src.active,
        }
      }

      // 2. Land it: merge into the target, or split the target's leaf.
      let root = roots[area]
      if (zone === "center" || !root) {
        const tp = panes[targetPane] ?? { id: targetPane, tabs: [], active: null }
        const tabs = tp.tabs.some((t) => t.id === d.tab.id)
          ? tp.tabs
          : [...tp.tabs, d.tab]
        panes[targetPane] = { ...tp, tabs, active: d.tab.id }
        if (!root) roots[area] = leaf(targetPane)
      } else {
        const p = nid("p")
        panes[p] = { id: p, tabs: [d.tab], active: d.tab.id }
        const newLeaf = leaf(p)
        const oldLeaf: PaneNode = { t: "leaf", id: nid("n"), pane: targetPane }
        const dir = zone === "left" || zone === "right" ? "row" : "col"
        const before = zone === "left" || zone === "up"
        const split: PaneNode = {
          t: "split",
          id: nid("n"),
          dir,
          children: before ? [newLeaf, oldLeaf] : [oldLeaf, newLeaf],
        }
        roots[area] = replaceLeaf(root, targetPane, split)
        focused[area] = p
      }
      if (zone === "center") focused[area] = targetPane

      return { panes, areas: roots, focused, drag: null }
    }),

  dropFile: (area, targetPane, zone, file) =>
    set((s) =>
      landTab(s, area, targetPane, zone, {
        id: `file:${file.ws}:${file.path}`,
        kind: "file",
        title: file.title,
        ws: file.ws,
        path: file.path,
      })
    ),

  dropDockItem: (area, targetPane, zone, itemId, session) =>
    set((s) => {
      const tab = dockTabFor(itemId, session)
      if (!tab) return s
      return landTab(s, area, targetPane, zone, tab)
    }),

  dropOnEmpty: (area) =>
    set((s) => {
      const d = s.drag
      if (!d) return { drag: null }
      const panes = { ...s.panes }
      const focused = { ...s.focused }
      const roots: Record<AreaId, PaneNode | null> = { ...s.areas }

      const src = panes[d.fromPane]
      if (src) {
        const srcTabs = src.tabs.filter((t) => t.id !== d.tab.id)
        if (srcTabs.length === 0) {
          delete panes[d.fromPane]
          const srcRoot = roots[d.fromArea]
          if (srcRoot) roots[d.fromArea] = removeLeaf(srcRoot, d.fromPane)
          if (focused[d.fromArea] === d.fromPane)
            focused[d.fromArea] = roots[d.fromArea] ? firstLeaf(roots[d.fromArea]!) : null
        } else {
          panes[d.fromPane] = {
            ...src,
            tabs: srcTabs,
            active: src.active === d.tab.id ? srcTabs[0].id : src.active,
          }
        }
      }

      const p = nid("p")
      panes[p] = { id: p, tabs: [d.tab], active: d.tab.id }
      roots[area] = leaf(p)
      focused[area] = p
      return { panes, areas: roots, focused, drag: null }
    }),
}))

// Pane arrangement is backend-owned reopen-state, same contract as the
// panel layout — debounced write-through to the workspace setting.
const PANES_KEY = "ui.panes"
let saveT: ReturnType<typeof setTimeout> | undefined
usePanes.subscribe((s, prev) => {
  // standalone Move-to-New-Window views own a pane entry in memory but
  // must never write layout state — the main window's layout is truth
  if (!s.hydrated || standaloneWindow) return
  if (s.areas === prev.areas && s.panes === prev.panes && s.focused === prev.focused)
    return
  clearTimeout(saveT)
  saveT = setTimeout(
    () =>
      api
        .setSetting(
          PANES_KEY,
          { areas: s.areas, panes: s.panes, focused: s.focused },
          "workspace"
        )
        .catch(() => {}),
    500
  )
})
