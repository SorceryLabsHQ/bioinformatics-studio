/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Docs save bridge — serializes the editor HTML → real .docx bytes
 * (html-to-docx) → base64 through wb.saveFile, like slides. */

import { registerEditorKind } from "@/lib/editor-bridge"
import { useWorkbench } from "@/lib/workbench"
import { useDocs } from "./store"

async function save(tabId: string, force: boolean): Promise<void> {
  const b64 = await useDocs.getState().serialize(tabId)
  if (b64 === null) return
  // markSaved BEFORE the write lands: a buffer/backup flip mid-save
  // would otherwise look like an external change and rebuild the doc
  useDocs.getState().markSaved(tabId)
  const wb = useWorkbench.getState()
  try {
    await (force ? wb.forceSaveFile(tabId, b64) : wb.saveFile(tabId, b64))
  } catch {
    // write didn't land — realign: still dirty vs disk
  }
}

registerEditorKind("docx", {
  save: (tabId) => save(tabId, false),
  forceSave: (tabId) => save(tabId, true),
})
