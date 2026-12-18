/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Notebook save bridge — Ctrl+S, the close guard and the command palette
 * all funnel through the editor bridge, but the live TipTap doc only
 * exists inside the mounted editor. Each notebook registers a serializer
 * keyed by tab id so a save can pull the envelope out of the live doc. */

import { registerEditorKind } from "@/lib/editor-bridge"
import { useWorkbench } from "@/lib/workbench"

const serializers = new Map<string, () => string>()

export function registerNotebookSerializer(tabId: string, fn: () => string) {
  serializers.set(tabId, fn)
  return () => {
    if (serializers.get(tabId) === fn) serializers.delete(tabId)
  }
}

async function saveNbk(tabId: string, force: boolean) {
  const wb = useWorkbench.getState()
  // inactive dirty tabs have no mounted editor — their last noteEdit'd
  // text lives in backups (buffers holds the clean last-saved bytes)
  const content =
    serializers.get(tabId)?.() ?? wb.backups[tabId] ?? wb.buffers[tabId]?.content
  if (content == null) return
  if (force) await wb.forceSaveFile(tabId, content)
  else await wb.saveFile(tabId, content)
}

registerEditorKind("notebook", {
  save: (tabId) => saveNbk(tabId, false),
  forceSave: (tabId) => saveNbk(tabId, true),
})
