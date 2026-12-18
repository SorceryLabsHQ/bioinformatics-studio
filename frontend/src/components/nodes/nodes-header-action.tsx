/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { Settings } from "lucide-react"
import { useUi } from "@/stores/ui"

/* title-row action for the Nodes item — opens the node-pack upload
 * dialog regardless of which rail the item lives on */
export function NodesHeaderAction() {
  return (
    <button
      title="Upload a node pack (.json) — every upload recompiles its handles"
      onClick={() => useUi.getState().setNodePackOpen(true)}
      className="rounded p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
    >
      <Settings className="h-3.5 w-3.5" />
    </button>
  )
}
