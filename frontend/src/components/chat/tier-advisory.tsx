/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* TierAdvisory — a one-line, dismissible note shown when a free-tier
 * model is about to interpret RESULTS (not builds — a pipeline either
 * compiles or it doesn't; a scientific verdict is where cheap models
 * lose most). Informational only — never blocks, never rewrites. */

import { useState } from "react"
import { Info, X } from "lucide-react"

/* interpretation intent — the ask is a judgement on results, not a
   build/fetch/edit instruction */
const INTERPRET_RE =
  /\b(did|does|is|are|was|were)\b[^.?!]{0,60}\b(pass|fail|work|good|viable|active|toxic|significant|safe|correct|valid|worth|meaningful)\b|\b(what|how)\b[^.?!]{0,40}\b(results?|output|data|findings?)\b[^.?!]{0,30}\b(mean|say|show|suggest|tell)|\b(interpret|conclude|verdict|recommend|should\s+i|candidate|good\s+candidate|drug-?like)\b/i

export function interpretationIntent(text: string): boolean {
  return INTERPRET_RE.test(text)
}

export function TierAdvisory({
  model,
  draft,
}: {
  /** the selected model's name when it is free-tier; null otherwise */
  model: string | null
  draft: string
}) {
  const [dismissed, setDismissed] = useState<string | null>(
    () =>
      (typeof sessionStorage !== "undefined" &&
        sessionStorage.getItem("sorcery-tier-dismissed")) ||
      null
  )
  if (!model || dismissed === model || !interpretationIntent(draft))
    return null
  const dismiss = () => {
    setDismissed(model)
    try {
      sessionStorage.setItem("sorcery-tier-dismissed", model)
    } catch {
      /* private mode — in-memory dismissal still works */
    }
  }
  return (
    <div
      role="note"
      aria-label="model tier advisory"
      className="flex items-start gap-1.5 border-b border-border/60 bg-amber-500/5 px-2.5 py-1.5 text-micro text-muted-foreground"
    >
      <Info className="mt-px h-3 w-3 shrink-0 text-amber-500/80" />
      <span className="flex-1">
        {model} is a free-tier model — fine for building flows, weaker at
        interpreting results. Double-check important conclusions.
      </span>
      <button
        aria-label="dismiss advisory"
        onClick={dismiss}
        className="shrink-0 rounded p-0.5 hover:bg-accent hover:text-foreground"
      >
        <X className="h-3 w-3" />
      </button>
    </div>
  )
}
