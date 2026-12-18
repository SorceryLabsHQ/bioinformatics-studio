/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Docs store — one HTML document per tab. The workbench backup carries
 * the edited HTML; buffers carry real .docx bytes (base64). Same
 * noteEdit contract as slides: dirty flag, hot-exit, cross-window
 * mirror all come free. */

import { create } from "zustand"
import { useWorkbench } from "@/lib/workbench"
import { htmlToDocxBlob } from "./html-to-docx"

export interface DocsDoc {
  html: string
  savedHtml: string
}

interface DocsState {
  docs: Record<string, DocsDoc>
  ingest: (tabId: string, html: string) => void
  setHtml: (tabId: string, html: string) => void
  markSaved: (tabId: string) => void
  drop: (tabId: string) => void
  /** doc HTML → .docx bytes → base64 for wb.saveFile */
  serialize: (tabId: string) => Promise<string | null>
}

export const useDocs = create<DocsState>((set, get) => ({
  docs: {},

  ingest: (tabId, html) =>
    set((s) =>
      s.docs[tabId]?.savedHtml === html
        ? s
        : { docs: { ...s.docs, [tabId]: { html, savedHtml: html } } }
    ),

  setHtml: (tabId, html) => {
    const cur = get().docs[tabId]
    if (cur && cur.html === html) return
    set((s) => ({
      docs: {
        ...s.docs,
        [tabId]: { html, savedHtml: s.docs[tabId]?.savedHtml ?? html },
      },
    }))
    useWorkbench.getState().noteEdit(tabId, html)
  },

  markSaved: (tabId) =>
    set((s) => {
      const d = s.docs[tabId]
      if (!d) return s
      return { docs: { ...s.docs, [tabId]: { ...d, savedHtml: d.html } } }
    }),

  drop: (tabId) =>
    set((s) => {
      const { [tabId]: _gone, ...docs } = s.docs
      return { docs }
    }),

  serialize: async (tabId) => {
    const d = get().docs[tabId]
    if (!d) return null
    /* `docx` package is browser-safe (html-to-docx is Node-only and
     * white-screens the bundle; html-docx-js's `with` templates break
     * Rolldown's optimizer) — real Word output, not MHT */
    const blob = await htmlToDocxBlob(d.html)
    const bytes = new Uint8Array(await blob.arrayBuffer())
    let bin = ""
    for (let i = 0; i < bytes.length; i += 0x8000)
      bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
    return btoa(bin)
  },
}))
