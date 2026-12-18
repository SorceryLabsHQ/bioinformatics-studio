/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Upload/download transfer state — real byte-level progress surfaced by
 * the rail indicator. Uploads run sequentially per drop (a 10GB file
 * doesn't need disk thrash from parallel streams); the backend streams
 * to .part files so partial uploads never appear in the tree. */

import { create } from "zustand"
import { api } from "@/lib/api"
import type { DroppedFile } from "@/lib/fs-drop"
import { joinRel, useExplorer } from "@/stores/explorer"

export interface Transfer {
  id: string
  label: string
  ws: string
  targetDir: string
  loaded: number
  total: number
  status: "active" | "done" | "error"
  error?: string
}

interface TransfersState {
  items: Transfer[]
  uploadDropped: (ws: string, dir: string, dropped: DroppedFile[]) => Promise<void>
  clearFinished: () => void
}

let seq = 0

export const useTransfers = create<TransfersState>((set) => {
  const patch = (id: string, p: Partial<Transfer>) =>
    set((s) => ({ items: s.items.map((t) => (t.id === id ? { ...t, ...p } : t)) }))

  return {
    items: [],

    uploadDropped: async (ws, dir, dropped) => {
      if (!dropped.length) return
      const id = `up${++seq}`
      const total = dropped.reduce((n, d) => n + d.file.size, 0)
      const label =
        dropped.length === 1 ? dropped[0].rel : `${dropped.length} items`
      set((s) => ({
        items: [...s.items, { id, label, ws, targetDir: dir, loaded: 0, total, status: "active" }],
      }))
      let base = 0
      try {
        for (const d of dropped) {
          const path = joinRel(dir, d.rel)
          await api.uploadFile(ws, path, d.file, (loaded) =>
            patch(id, { loaded: base + loaded })
          )
          base += d.file.size
        }
        patch(id, { loaded: total, status: "done" })
      } catch (e) {
        patch(id, { status: "error", error: e instanceof Error ? e.message : String(e) })
      }
      /* refresh the drop target — the fs watcher normally covers this,
       * but watch=false workspaces only learn about new files on an
       * explicit refetch */
      await useExplorer.getState().refresh(ws, dir).catch(() => {})
    },

    clearFinished: () =>
      set((s) => ({ items: s.items.filter((t) => t.status === "active") })),
  }
})
