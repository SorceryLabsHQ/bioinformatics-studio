/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { createElement, useState } from "react"
import { ChevronRight, Loader2 } from "lucide-react"
import { cn } from "@/lib/utils"
import type { AgentToolCall } from "@/lib/api"
import { summarizeArgs, toolIcon } from "./tool-info"

/** One tool call inside an assistant message — collapsible card with
 *  the call's input AND its joined result (agents-kit Tool pattern:
 *  header + Parameters + Result/Error, one card per call instead of a
 *  call chip plus a separate raw-JSON result row). Renders either
 *  shape: live {tool,input} or persisted wire {function:{name,args}}. */
export function ToolCallCard({ call }: { call: AgentToolCall }) {
  const [open, setOpen] = useState(false)
  const name = call.tool ?? call.function?.name ?? "tool"
  const input = call.input ?? call.function?.arguments
  const running = call.status === "running"
  // a live call's interim note trails the arg summary on the same line
  const argsSummary = summarizeArgs(name, input)
  const summary = call.liveNote
    ? argsSummary
      ? `${argsSummary} · ${call.liveNote}`
      : call.liveNote
    : argsSummary
  return (
    <div className="w-full rounded-md border border-border/60 bg-muted/30 text-micro">
      <button
        aria-expanded={open}
        className="flex w-full items-center gap-1.5 px-2 py-1 text-left hover:bg-muted/50"
        onClick={() => setOpen(!open)}
      >
        <ChevronRight
          className={cn("h-3 w-3 shrink-0 transition-transform", open && "rotate-90")}
        />
        {createElement(toolIcon(name), {
          className: "h-3 w-3 shrink-0 text-muted-foreground",
        })}
        <span className="shrink-0 font-mono">{name}</span>
        {summary && (
          <span className="truncate text-muted-foreground/80">{summary}</span>
        )}
        {running && (
          <span className="ml-auto flex shrink-0 items-center gap-1 text-muted-foreground">
            <Loader2 className="h-3 w-3 animate-spin text-blue-400" />
            Running…
          </span>
        )}
      </button>
      {open && (
        <div className="space-y-1.5 border-t border-border/60 px-2 py-1.5">
          {input !== undefined && (
            <Section label="Parameters">
              <Args input={input} />
            </Section>
          )}
          {call.output != null && (
            <Section label="Result">
              <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all">
                {fmt(call.output)}
              </pre>
            </Section>
          )}
          {call.errorText && (
            <div className="rounded border border-destructive/30 bg-destructive/10 px-1.5 py-1 text-destructive">
              {call.errorText}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function Section({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <div className="mb-0.5 text-[9px] uppercase tracking-wide text-muted-foreground/70">
        {label}
      </div>
      {children}
    </div>
  )
}

/** object input renders as key: value rows (prompt-kit style); a
 *  scalar falls back to raw text */
function Args({ input }: { input: unknown }) {
  if (input && typeof input === "object" && !Array.isArray(input)) {
    const entries = Object.entries(input as Record<string, unknown>)
    if (entries.length)
      return (
        <div className="rounded bg-background/50 px-1.5 py-1 font-mono">
          {entries.map(([k, v]) => (
            <div key={k} className="flex gap-1.5">
              <span className="shrink-0 text-muted-foreground">{k}:</span>
              <span className="whitespace-pre-wrap break-all">{fmt(v)}</span>
            </div>
          ))}
        </div>
      )
  }
  return (
    <pre className="max-h-32 overflow-auto whitespace-pre-wrap break-all text-muted-foreground">
      {fmt(input)}
    </pre>
  )
}

function fmt(v: unknown): string {
  if (typeof v === "string") return v
  try {
    return JSON.stringify(v, null, 2)
  } catch {
    return String(v)
  }
}
