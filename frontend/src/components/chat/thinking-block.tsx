/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useEffect, useRef, useState } from "react"
import { Brain, ChevronRight, Loader2 } from "lucide-react"
import { cn } from "@/lib/utils"
import { Markdown } from "./markdown"

/** "42s" under a minute, "2m 5s" past it — the "Thought for 12s ▸"
 *  label from the design doc. Sub-second reasoning (a single chunk)
 *  reads "<1s", not a meaningless "0s". */
function formatThinkingSecs(secs: number): string {
  const s = Math.round(secs)
  if (s < 1) return "<1s"
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  const rem = s % 60
  return rem ? `${m}m ${rem}s` : `${m}m`
}

/** Live reasoning stream — collapsed to one row by default so long
 *  chains of thought don't push the conversation off-screen (the
 *  context-bloat lesson applied to rendering, not just tokens). */
export function ThinkingBlock({
  text,
  live,
  secs,
}: {
  text: string
  live: boolean
  /** persisted duration — rows replayed from history show
   *  "Thought for 12s"; the live block stays "Reasoning…" */
  secs?: number | null
}) {
  const [open, setOpen] = useState(false)
  const bodyRef = useRef<HTMLDivElement>(null)
  // while reasoning streams the body is open — watching tokens land is
  // the point of a live block; once the turn ends it folds back to the
  // collapsed "Thought for Ns" row (unless the user expanded it)
  const showBody = open || (live && !!text)
  useEffect(() => {
    const el = bodyRef.current
    if (el && live) el.scrollTop = el.scrollHeight
  }, [text, live])
  // empty text renders nothing — claiming "Reasoning…" over dead air
  // lies about what's happening (tools running, provider stalling,
  // a retry backoff); the pondering indicator owns that state
  if (!text) return null
  return (
    /* no box — the rail IS the chrome: one continuous line from the
       "Thought for Ns" row down through the streamed body */
    <div className="border-l-2 border-muted-foreground/30 pl-2 text-micro">
      <button
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex w-full items-center gap-1.5 py-1 text-left hover:opacity-70"
      >
        <ChevronRight
          className={cn(
            "h-3 w-3 shrink-0 transition-transform",
            open && "rotate-90"
          )}
        />
        <Brain className="h-3 w-3 shrink-0 text-muted-foreground" />
        <span className="truncate text-muted-foreground">
          {live
            ? "Reasoning…"
            : secs != null
              ? `Thought for ${formatThinkingSecs(secs)}`
              : "Reasoning"}
        </span>
        {live && (
          <Loader2 className="ml-auto h-3 w-3 shrink-0 animate-spin text-blue-400" />
        )}
      </button>
      {showBody && (
        <div
          ref={bodyRef}
          className="max-h-48 overflow-y-auto py-1 leading-relaxed text-muted-foreground"
        >
          {text ? <Markdown text={text} /> : "…"}
        </div>
      )}
    </div>
  )
}
