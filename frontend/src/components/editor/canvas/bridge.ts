/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Canvas save handlers — registered eagerly (this module is imported by
 * the pane view) so "Save & Close" works on inactive dirty canvas tabs
 * too. The store itself is UI-light (no xyflow), so a static import here
 * is cheap. */

import { api } from "@/lib/api"
import { registerEditorKind } from "@/lib/editor-bridge"
import { useCanvas } from "./store"
import { useWorkbench } from "@/lib/workbench"

/** Best-effort push of the saved runbook graph into RUNE (via Studio →
 * gateway). Carries nodes, port wiring (edges), and declared in/out
 * ports — training-ready. Never blocks or fails the local save. */
function pushRuneSnapshot(tabId: string, text: string) {
  try {
    const doc = useCanvas.getState().docs[tabId]
    const model = doc?.model
    if (!model?.id) return
    const runeCfg = (model.schema_hints?.rune ?? {}) as { enabled?: boolean }
    if (runeCfg.enabled === false) return
    const graph = JSON.parse(text) as Record<string, unknown>
    // Attach last-known runtime outputs when present so training sees
    // what each node produced, not just the static wiring.
    const outputs = doc?.run?.outputs
    if (outputs && Object.keys(outputs).length > 0) {
      graph.runtime_outputs = outputs
      graph.runtime_status = doc?.run?.status
    }
    void api
      .runeSnapshot({
        canvas_id: String(model.id),
        title: model.name || undefined,
        graph,
      })
      .catch(() => {})
  } catch {
    /* parse/transport — ignore; local save already won */
  }
}

export async function saveCanvas(tabId: string, force: boolean) {
  const s = useCanvas.getState()
  const doc = s.docs[tabId]
  // a broken doc can't serialize — the dirty icon would sit there while
  // the save silently no-ops. Throw so callers (and the user, via the
  // saveTab toast) learn the save didn't land
  if (doc?.broken)
    throw new Error(`Couldn't save — the runbook can't be parsed: ${doc.broken}`)
  // an unmounted doc (restored dirty tab whose canvas never mounted)
  // still carries its unsaved text in the hot-exit backup — write that
  // rather than silently dropping the save
  const text = s.serialize(tabId) ?? useWorkbench.getState().backups[tabId]
  if (text == null) return
  // mark doc.text BEFORE the write lands: the moment buffers/backup flip,
  // liveText becomes this text — a stale doc.text would make ingest treat
  // the save as an external change and rebuild (viewport jump, churn)
  useCanvas.getState().markSaved(tabId, text)
  const wb = useWorkbench.getState()
  try {
    await (force ? wb.forceSaveFile(tabId, text) : wb.saveFile(tabId, text))
    pushRuneSnapshot(tabId, text)
  } finally {
    // if the write didn't land (412, network error) the buffer text
    // differs from what we stamped — realign doc.text with liveText or
    // ingest reparses and silently wipes the undo stack + viewport
    const now = useWorkbench.getState()
    const live = now.backups[tabId] ?? now.buffers[tabId]?.content
    if (live !== undefined && live !== text) useCanvas.getState().markSaved(tabId, live)
  }
}

registerEditorKind("canvas", {
  save: (tabId) => saveCanvas(tabId, false),
  forceSave: (tabId) => saveCanvas(tabId, true),
})
