/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Slides save handlers — registered eagerly like the canvas bridge.
 * serialize() emits .pptx bytes as base64; the buffer's base64 encoding
 * routes it through writeFile as raw bytes, and binary saves skip the
 * text merge path (412 → refetch etag → overwrite, the documented
 * binary-conflict behavior). */

import { registerEditorKind } from "@/lib/editor-bridge"
import { useSlides } from "./store"
import { useWorkbench } from "@/lib/workbench"

export async function saveSlides(tabId: string, force: boolean) {
  const b64 = await useSlides.getState().serialize(tabId)
  if (b64 == null) return
  // markSaved BEFORE the write lands: a buffer/backup flip mid-save
  // would otherwise look like an external change and rebuild the doc
  useSlides.getState().markSaved(tabId)
  const wb = useWorkbench.getState()
  try {
    await (force ? wb.forceSaveFile(tabId, b64) : wb.saveFile(tabId, b64))
  } catch (e) {
    // write didn't land — realign: still dirty vs disk
    void e
  }
}

registerEditorKind("slides", {
  save: (tabId) => saveSlides(tabId, false),
  forceSave: (tabId) => saveSlides(tabId, true),
})
