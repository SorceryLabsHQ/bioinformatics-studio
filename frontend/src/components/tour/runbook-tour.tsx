/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* "Your first runbook" — the hands-on tour: create a .runbook file,
 * drag a node tile onto the canvas, watch the amber dirty frame, and
 * press Run. Secondary tour — no welcome modal or auto-offer; it only
 * runs from Settings → Tutorials (or wherever startTutorial("runbook")
 * is called). */

import { useEffect, useRef } from "react"
import {
  TourStepContent,
  useTour,
  type TourStep,
} from "@/components/tour/tour"
import { useTutorialDone } from "@/components/tour/tutorials"
import { useUi } from "@/stores/ui"
import type { PanelItemId } from "@/lib/rail-items"

const CODE = "font-mono text-xs"

export function runbookSteps(): TourStep[] {
  const open = (id: PanelItemId) => () => useUi.getState().openItem(id)
  return [
    {
      selector: '[data-tour="files-new-file"]',
      position: "right",
      /* the New File button only shows while a workspace folder row is
       * hovered — the spotlight lands on it when visible, the card
       * centers when it isn't */
      onEnter: open("files"),
      content: (
        <TourStepContent title="1 · Create a runbook">
          In the File Explorer, hover your workspace folder and click{" "}
          <b>New File</b> — name it something like{" "}
          <code className={CODE}>demo.runbook</code>. The{" "}
          <code className={CODE}>.runbook</code> extension is what opens
          the visual canvas.
        </TourStepContent>
      ),
    },
    {
      selector: '[data-tour="nodes-tile"]',
      position: "right",
      onEnter: open("nodes"),
      content: (
        <TourStepContent title="2 · Drag a node in">
          Open the node palette and drag a tile — try the{" "}
          <b>String</b> node under <code className={CODE}>sys:data</code>,
          or any node you like — onto the canvas in your runbook tab.
        </TourStepContent>
      ),
    },
    {
      /* this div IS the element that wears the amber frame — the
       * spotlight lands on the very border the step explains */
      selector: '[data-tour="canvas-frame"]',
      position: "top",
      content: (
        <TourStepContent title="3 · Save it">
          Once the node lands, the canvas wears an{" "}
          <span className="text-amber-500">amber border</span> — that
          means unsaved changes. Hit{" "}
          <code className={CODE}>Ctrl/⌘+S</code> to save; the frame
          clears when the save lands.
        </TourStepContent>
      ),
    },
    {
      selector: '[data-tour="flow-run"]',
      position: "bottom",
      showSkip: false,
      content: (
        <TourStepContent title="4 · Press Run">
          The <b>▶ Run</b> button in the toolbar runs the whole graph —
          nodes light up as they execute and outputs stream into the
          run log below. That's a pipeline!
        </TourStepContent>
      ),
    },
  ]
}

export function RunbookTour() {
  const { start, active } = useTour()
  const [, setDone] = useTutorialDone("runbook")

  // Settings → Tutorials "Start tour" → ui.tourRequest; seq bumps on
  // every click so repeat runs re-fire even mid-tour
  const request = useUi((s) => s.tourRequest)
  const seen = useRef(request?.seq ?? 0)
  useEffect(() => {
    if (!request || request.id !== "runbook" || request.seq <= seen.current)
      return
    seen.current = request.seq
    start(runbookSteps())
  }, [request, start])

  // ran (finished, skipped or escaped) → mark complete on the
  // Tutorials card
  const wasActive = useRef(false)
  useEffect(() => {
    if (wasActive.current && !active) setDone(true)
    wasActive.current = active
  }, [active, setDone])

  return null
}
