/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useEffect } from "react"
import { PaneArea } from "@/components/panes/pane-area"
import { CloseTabDialog } from "@/components/editor/code/close-tab-dialog"
import { subscribeFileSync } from "@/lib/workbench"
import { subscribeRunSync } from "@/components/editor/canvas/run"

export function EditorPanel() {
  // filesystem events → workbench (external edit reload / delete
  // handling) + reconnect reconciliation — shared with standalone
  // file windows so saves in ANY window propagate
  useEffect(() => subscribeFileSync(), [])

  // backend-initiated run lifecycle (agent cast/reset, other windows)
  // → adopt new runs into open canvases, bury deleted ones
  useEffect(() => subscribeRunSync(), [])

  return (
    <div data-tour="editor" className="flex h-full flex-col bg-background">
      <PaneArea area="editor" />
      <CloseTabDialog />
    </div>
  )
}
