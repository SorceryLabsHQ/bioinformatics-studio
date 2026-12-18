/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Dirty-close guard — VS Code's Save / Don't Save / Cancel.
 * The pending tab id lives in the ui store; the dialog resolves it
 * through the workbench (save goes via the editor bridge so the
 * live model text is what lands on disk). */

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { useUi } from "@/stores/ui"
import { usePanes } from "@/stores/panes"
import { useWorkbench } from "@/lib/workbench"
import { saveTab } from "@/lib/editor-bridge"

export function CloseTabDialog() {
  const closingId = useUi((s) => s.closingTabId)
  const setClosing = useUi((s) => s.setClosingTab)
  // tab lives in the panes tree — find it wherever it's docked
  const tab = usePanes((s) =>
    closingId
      ? Object.values(s.panes)
          .flatMap((p) => p.tabs)
          .find((t) => t.id === closingId)
      : undefined
  )

  if (!closingId || !tab) return null
  const done = () => setClosing(null)
  const discard = () => {
    useWorkbench.getState().closeFile(closingId)
    done()
  }

  return (
    <Dialog open onOpenChange={(v) => !v && done()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Unsaved changes</DialogTitle>
          <DialogDescription>
            {tab.title} has unsaved changes. Closing will discard them.
          </DialogDescription>
        </DialogHeader>
        <DialogFooter className="gap-2 sm:gap-0">
          <Button variant="outline" onClick={done}>
            Cancel
          </Button>
          <Button variant="outline" onClick={discard}>
            Don&rsquo;t Save
          </Button>
          <Button
            onClick={() => {
              void saveTab(closingId).then(discard)
            }}
          >
            Save &amp; Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
