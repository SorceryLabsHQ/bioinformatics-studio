/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useEffect, useState } from "react"
import type { PermissionMode } from "@/lib/api"

/* PONDERING_VERBS — AGENT_PERSONALITY.md. The muted word under the
 * live reasoning block while a turn is mid-flight (streaming gaps
 * included). Three registers: sorcery-forward primary, bio+arcane
 * dual, quiet generic fillers. Mode subsets whisper the armed mode. */

const SORCERY = [
  "Channeling", "Conjuring", "Divining", "Enchanting", "Evoking",
  "Hexing", "Incanting", "Inscribing", "Invoking", "Ritualizing",
  "Scribing", "Scrying", "Sigiling", "Summoning", "Transmuting",
  "Unbinding", "Weaving", "Whisking", "Bewitching", "Casting",
  "Auguring", "Charming", "Enthralling", "Spellbinding", "Concocting",
  "Imbuing", "Manifesting", "Warding",
]

const DUAL = [
  "Annealing", "Brewing", "Distilling", "Incubating", "Fermenting",
  "Percolating", "Simmering", "Alchemizing", "Catalyzing",
  "Crystallizing", "Deciphering", "Illuminating",
]

const GENERIC = [
  "Pondering", "Reasoning", "Deliberating", "Contemplating",
  "Composing", "Resolving", "Weighing", "Deciding",
]

const ALL = [...SORCERY, ...DUAL, ...GENERIC]

const BY_MODE: Record<PermissionMode, string[]> = {
  apprentice: [...GENERIC, "Asking", "Confirming"],
  adept: ALL,
  scribe: ["Scribing", "Inscribing", "Charting", "Drafting", "Outlining", "Plotting"],
  archmage: ["Conjuring", "Unbinding", "Transmuting", "Manifesting", "Summoning", "Hexing"],
}

const ROTATE_MS = 5000

function shuffle<T>(items: T[]): T[] {
  const out = [...items]
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[out[i], out[j]] = [out[j], out[i]]
  }
  return out
}

/** Rotating gerund for the gap moments of a live turn — mounted only
 *  while the turn is running, so "ended" never shows a stale verb. */
export function PonderingIndicator({ mode }: { mode?: string }) {
  // shuffled once per turn — sequential rotation reads as variety,
  // random-pick risks drawing the same verb twice in a row
  const [order] = useState(() =>
    shuffle(BY_MODE[mode as PermissionMode] ?? ALL)
  )
  const [i, setI] = useState(0)
  useEffect(() => {
    const t = setInterval(() => setI((v) => (v + 1) % order.length), ROTATE_MS)
    return () => clearInterval(t)
  }, [order.length])
  return (
    <div
      aria-live="polite"
      className="px-1 text-micro italic text-muted-foreground/80"
    >
      {order[i % order.length]}…
    </div>
  )
}
