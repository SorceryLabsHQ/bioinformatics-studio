/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Persisted node view state — collapse + Output open/closed.
 *
 * These live in the model (`node.ui.collapsed` / `ui.output_open`) so
 * every path that turns the model into file text — ops, saves, hot-exit
 * backups, other windows — carries them. They are NOT ops (no undo step)
 * and never mark a clean file dirty:
 *
 *  - file clean  → the change is written to disk right away, silently,
 *                  through the normal etag-guarded save. Single-flight:
 *                  a burst of toggles is one write in flight plus one
 *                  trailing write, never a pile-up.
 *  - file dirty  → no implicit save of someone's unsaved work; the change
 *                  joins the unsaved text (store.patchNodeUi did that).
 *  - write fails → fall back to the dirty path so nothing is lost, and
 *                  say so.
 *
 * Immediate (not debounced) on purpose: the write starts inside the click,
 * so closing the tab a moment later can't race past a pending timer. */

import { toast } from "sonner"
import { useCanvas } from "./store"
import { saveCanvas } from "./bridge"
import { serializeRunbook } from "./model/types"
import { useWorkbench } from "@/lib/workbench"

type UiPatch = {
  collapsed?: boolean
  output_open?: boolean
  plugs_in?: string[]
  plugs_out?: string[]
  collapsed_groups?: string[]
}

const flights = new Map<string, Promise<void>>()
const again = new Set<string>()

const isDirty = (tabId: string) => {
  const wb = useWorkbench.getState()
  return wb.getTab(tabId)?.dirty === true || tabId in wb.backups
}

async function writeOnce(tabId: string): Promise<void> {
  const s = useCanvas.getState()
  const doc = s.docs[tabId]
  if (!doc?.uiPending) return // nothing quiet outstanding
  const rev = doc.uiRev
  const wb = useWorkbench.getState()
  // tab closed, or the user started editing: nothing to write silently
  // (edits carry the change in their own text)
  if (!wb.getTab(tabId) || isDirty(tabId)) {
    s.clearUiPending(tabId, rev)
    return
  }
  const etag0 = wb.buffers[tabId]?.etag
  try {
    await saveCanvas(tabId, false)
  } catch {
    /* judged by whether the etag moved, below */
  }
  const now = useWorkbench.getState()
  if (now.buffers[tabId]?.etag !== etag0) {
    const cur = useCanvas.getState()
    if (cur.docs[tabId]?.uiRev === rev) cur.clearUiPending(tabId, rev)
    else cur.shadowText(tabId, now.buffers[tabId]?.content ?? "") // more arrived — trailing write follows
    return
  }
  // the write did not land — keep the change as an ordinary unsaved edit
  const failedDoc = useCanvas.getState().docs[tabId]
  const m = failedDoc?.model
  // a broken doc's model is the emptyRunbook stub — noteEdit'ing it
  // would stash a phantom "unsaved" runbook that a later save/restore
  // could write over the real file. Drop the pending marker instead
  if (failedDoc?.broken) {
    useCanvas.getState().clearUiPending(tabId, failedDoc.uiRev)
    return
  }
  if (!m || !now.getTab(tabId)) return
  const text = serializeRunbook(m)
  useCanvas.getState().markSaved(tabId, text) // doc.text ↔ the text we're about to publish
  useWorkbench.getState().noteEdit(tabId, text)
  useCanvas.getState().clearUiPending(tabId, useCanvas.getState().docs[tabId].uiRev)
  toast.error("Couldn't save the layout — kept as an unsaved change")
}

function persist(tabId: string): void {
  if (flights.has(tabId)) {
    again.add(tabId)
    return
  }
  const p = (async () => {
    do {
      again.delete(tabId)
      await writeOnce(tabId)
    } while (again.has(tabId))
  })().finally(() => flights.delete(tabId))
  flights.set(tabId, p)
}

/** Resolves once every outstanding silent save for this tab has finished
 * (tests, and anything that must not race a pending write). */
export async function uiSaveSettled(tabId: string): Promise<void> {
  while (flights.has(tabId)) await flights.get(tabId)
}

/** Set a node's persisted view state. */
export function setNodeUi(tabId: string, nodeId: string, patch: UiPatch): void {
  if (useCanvas.getState().patchNodeUi(tabId, nodeId, patch) === "quiet") persist(tabId)
}

/** Fold / unfold a node's card. */
export function toggleCollapse(tabId: string, nodeId: string): void {
  const n = useCanvas.getState().docs[tabId]?.model.nodes.find((x) => x.id === nodeId)
  if (n) setNodeUi(tabId, nodeId, { collapsed: !n.ui.collapsed })
}
