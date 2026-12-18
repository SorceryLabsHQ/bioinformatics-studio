/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Editor bridge — saves need the live document state, which only the
 * mounted editor (Monaco model / canvas doc) holds. Each editor kind
 * registers a saver here so dialogs ("Save & Close"), the palette
 * ("Save File") and Ctrl+S all funnel through the same path instead of
 * reaching into internals. Keyed by editor kind so a canvas and a code
 * editor can coexist across panes. */

import { toast } from "sonner"
import { editorKindFor, type EditorKind } from "./editor-kind"
import { usePanes } from "@/stores/panes"

interface Handlers {
  save: (tabId: string) => Promise<void>
  forceSave: (tabId: string) => Promise<void>
}

const handlers = new Map<EditorKind, Handlers>()

export function registerEditorActions(kind: EditorKind, h: Handlers) {
  handlers.set(kind, h)
  return () => {
    if (handlers.get(kind) === h) handlers.delete(kind)
  }
}

/** Register statically at module scope — works even when no editor of
 * this kind is currently mounted (inactive dirty tabs still save). */
export function registerEditorKind(kind: EditorKind, h: Handlers) {
  handlers.set(kind, h)
}

function kindOf(tabId: string): EditorKind {
  const s = usePanes.getState()
  for (const p of Object.values(s.panes)) {
    const t = p.tabs.find((x) => x.id === tabId)
    if (t) return editorKindFor(t.path)
  }
  return "code"
}

/** Save a tab's live model content. No-op if the editor isn't mounted. */
export async function saveTab(tabId: string): Promise<void> {
  try {
    await handlers.get(kindOf(tabId))?.save(tabId)
  } catch (e) {
    // `void saveTab(...)` callers drop the rejection — without this the
    // dirty icon just stays up with no explanation. Still rethrow so
    // "Save & Close" doesn't discard a buffer it couldn't write
    toast.error(e instanceof Error ? e.message : "Couldn't save")
    throw e
  }
}

/** Overwrite even when the file changed on disk (conflict banner). */
export async function forceSaveTab(tabId: string): Promise<void> {
  try {
    await handlers.get(kindOf(tabId))?.forceSave(tabId)
  } catch (e) {
    toast.error(e instanceof Error ? e.message : "Couldn't save")
    throw e
  }
}
