/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* The first-run tour. "New user" = this account hasn't completed or
 * dismissed the tour yet — the flag is user-scoped (localStorage keyed
 * by user id for the fast boot read, backend settings for cross-machine
 * truth) so it follows the account, and a second user on the same
 * browser still gets their own tour. */

import { useEffect, useRef, useState } from "react"
import {
  TourStepContent,
  useTour,
  type TourStep,
} from "@/components/tour/tour"
import { TourWelcome } from "@/components/tour/tour-welcome"
import { useTutorialDone } from "@/components/tour/tutorials"
import { initChat } from "@/lib/chat-init"
import { useChat } from "@/stores/chat"
import { useUi } from "@/stores/ui"
import { track } from "@/lib/posthog"
import type { PanelItemId } from "@/lib/rail-items"

const CODE = "font-mono text-xs"

export function quickstartSteps(opts: {
  expandTerminal?: () => void
}): TourStep[] {
  const open = (id: PanelItemId) => () => useUi.getState().openItem(id)
  return [
    {
      selector: '[data-tour="rail-files"]',
      position: "right",
      onEnter: open("files"),
      content: (
        <TourStepContent title="Your files">
          This rail is your navigation. The File Explorer is where
          workspaces live — open files, create folders, drag things in.
        </TourStepContent>
      ),
    },
    {
      selector: '[data-tour="rail-nodes"]',
      position: "right",
      onEnter: open("nodes"),
      content: (
        <TourStepContent title="The node palette">
          Every analysis is a pipeline of nodes. Browse the palette here
          and drag nodes onto a canvas to build a workflow.
        </TourStepContent>
      ),
    },
    {
      selector: '[data-tour="editor"]',
      position: "left",
      content: (
        <TourStepContent title="The canvas">
          Open tabs land here. <code className={CODE}>.runbook</code> files
          open as a visual canvas — connect nodes, press Run, and watch
          outputs stream in.
        </TourStepContent>
      ),
    },
    {
      selector: '[data-tour="rail-packages"]',
      position: "right",
      onEnter: open("packages"),
      content: (
        <TourStepContent title="Environments">
          The Package Manager creates conda/venv environments and
          installs the tools your pipelines run on.
        </TourStepContent>
      ),
    },
    {
      selector: '[data-tour="rail-hub"]',
      position: "left",
      content: (
        <TourStepContent title="Extension Hub">
          Install community node packs and extensions from the Hub — it
          opens in its own window.
        </TourStepContent>
      ),
    },
    {
      selector: '[data-tour="terminal"]',
      position: "top",
      onEnter: opts.expandTerminal,
      content: (
        <TourStepContent title="A real terminal">
          The bottom dock is a real shell in your environment — run
          anything, pin tabs, or pop it into its own window.
        </TourStepContent>
      ),
    },
    {
      selector: '[data-tour="rail-chat"]',
      position: "left",
      onEnter: open("chat"),
      content: (
        <TourStepContent title="The agent">
          Chat lives on the right rail. Ask it to build pipelines,
          explain results, or drive the studio for you.
        </TourStepContent>
      ),
    },
    {
      selector: '[data-tour="agents"]',
      position: "left",
      /* the agents trigger lives in the chat composer — a brand-new
       * user has no session, so mint one: leaves them on a ready
       * chat and mounts the button this step highlights */
      onEnter: () => {
        open("chat")()
        void initChat().then(() => {
          const c = useChat.getState()
          if (!c.active) void c.newChat()
        })
      },
      content: (
        <TourStepContent title="Agents — routines that run for you">
          The sparkle button in the composer opens Agents: scheduled and
          event-driven routines — watch a folder, digest papers daily,
          answer @-mentions. Describe the job in plain language and
          refine it later.
        </TourStepContent>
      ),
    },
    {
      selector: '[data-tour="settings"]',
      position: "right",
      showSkip: false,
      content: (
        <TourStepContent title="Make it yours">
          Settings and your account are down here — theme, agent model,
          keys, remotes. You're all set!
        </TourStepContent>
      ),
    },
  ]
}

export function QuickstartTour({
  expandTerminal,
}: {
  /** reveal the bottom dock — the terminal step's target lives there */
  expandTerminal?: () => void
}) {
  const { start, active } = useTour()
  const [done, setDone] = useTutorialDone("quickstart")
  const [welcome, setWelcome] = useState(false)
  const steps = quickstartSteps({ expandTerminal })

  // Settings → Tutorials' "Start tour" lands here as a store request —
  // seq bumps on every click so repeat runs re-fire even mid-tour
  const expandRef = useRef(expandTerminal)
  useEffect(() => {
    expandRef.current = expandTerminal
  })
  const request = useUi((s) => s.tourRequest)
  // init'd to the current seq — a request pending at mount is stale
  // (this mount didn't miss it); seq itself never resets since the
  // request object is never cleared
  const seen = useRef(request?.seq ?? 0)
  useEffect(() => {
    if (!request || request.id !== "quickstart" || request.seq <= seen.current)
      return
    seen.current = request.seq
    start(quickstartSteps({ expandTerminal: expandRef.current }))
  }, [request, start])

  // first run — offer the tour once the workbench has settled
  useEffect(() => {
    if (done || active || welcome) return
    const t = window.setTimeout(() => setWelcome(true), 600)
    return () => window.clearTimeout(t)
  }, [done, active, welcome])

  // tour went active → inactive: finished, skipped or escaped — either
  // way it ran, so don't nag again
  const wasActive = useRef(false)
  useEffect(() => {
    if (wasActive.current && !active) setDone(true)
    wasActive.current = active
  }, [active, setDone])

  return (
    <TourWelcome
      open={welcome && !done && !active}
      onStart={() => {
        track("tour_started", { tour: "quickstart" })
        setWelcome(false)
        start(steps)
      }}
      onSkip={() => {
        track("tour_declined", { tour: "quickstart" })
        setWelcome(false)
        setDone(true)
      }}
    />
  )
}
