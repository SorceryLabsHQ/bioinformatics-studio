/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Tutorial catalog — the Settings → Tutorials tab lists these cards,
 * and each tutorial's mounted component registers a launcher so a
 * card's "Start tour" button can begin it without knowing the layout
 * refs its steps need (e.g. quickstart's terminal-dock expansion). */

import type { LucideIcon } from "lucide-react"
import { Sparkles, Workflow } from "lucide-react"
import { useSyncedValue } from "@/lib/setting-sync"
import { useAuth } from "@/stores/auth"
import { useUi } from "@/stores/ui"
import { track } from "@/lib/posthog"

export interface Tutorial {
  id: string
  title: string
  blurb: string
  icon: LucideIcon
  /** doodle scene for the card's header band (masked through ink) */
  art: string
}

export const TUTORIALS: Tutorial[] = [
  {
    id: "quickstart",
    title: "Quick tour",
    blurb:
      "Files, nodes, the canvas, terminal, chat and agents — the whole workbench in a minute.",
    icon: Sparkles,
    art: "/doodels/magic.svg",
  },
  {
    id: "runbook",
    title: "Your first runbook",
    blurb:
      "Create a .runbook file, drag a node onto the canvas, save, and press Run — a pipeline in four steps.",
    icon: Workflow,
    art: "/doodels/laboratory.svg",
  },
]

/* "Start tour" — a request on the ui store (closes settings too);
 * the tutorial's mounted component (QuickstartTour in AppLayout)
 * picks it up and runs its steps. Store-routed rather than a module
 * registry so the button can never land on a stale instance. */
export function startTutorial(id: string) {
  track("tour_started", { tour: id })
  useUi.getState().requestTour(id)
}

/* Per-user "has run" flag — the tour auto-offers while false and the
 * Tutorials tab shows a Completed chip once true. localStorage is
 * keyed by user id for the fast boot read; backend settings carry it
 * across machines. */
export function useTutorialDone(
  id: string,
): [boolean, (v: boolean | null) => void] {
  const uid = useAuth((s) => s.user?.id)
  return useSyncedValue<boolean>(
    `ui.tour.${id}`,
    `sorcery-tour-${id}.${uid ?? "anon"}`,
    false,
    {
      parse: (v) => (v === true || v === "true" ? true : null),
      serialize: (v) => v,
    },
  )
}
