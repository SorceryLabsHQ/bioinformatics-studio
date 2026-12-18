/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Deep-link import — the desktop shell navigates to /?import=<url>
 * when the OS hands it a sorcery://import?url=… link (hub's "Open in
 * Studio"). Fetch the runbook, write it under imports/ in the first
 * workspace folder, open it as a canvas tab, then strip the param. */

import { toast } from "sonner"
import { api } from "@/lib/api"
import { useWorkbench } from "@/lib/workbench"

export async function handleImportParam(): Promise<void> {
  const url = new URLSearchParams(window.location.search).get("import")
  if (!url || !/^https?:\/\//.test(url)) return
  try {
    const res = await fetch(url)
    if (!res.ok) throw new Error(`fetch failed: HTTP ${res.status}`)
    const doc = (await res.json()) as { name?: unknown }
    const base =
      (typeof doc.name === "string" && doc.name) ||
      url.split("/").pop()?.replace(/\.runbook$/i, "") ||
      "imported"
    const file = `imports/${base.replace(/[^\w.-]+/g, "_")}.runbook`
    const folders = (await api.workspaces()).filter((f) => !f.missing)
    if (!folders.length)
      throw new Error("no workspace folder — add one in the Explorer first")
    const ws = folders[0].id
    try {
      await api.mkdir(ws, "imports")
    } catch { /* exists already */ }
    await api.writeFile(ws, file, JSON.stringify(doc, null, 2))
    await useWorkbench.getState().openFile(ws, file, { pinned: true })
    toast.success(`Imported ${file.split("/").pop()}`)
  } catch (e) {
    toast.error(`Import failed: ${e instanceof Error ? e.message : e}`)
  } finally {
    const q = new URL(window.location.href)
    q.searchParams.delete("import")
    window.history.replaceState(null, "", q.toString())
  }
}
