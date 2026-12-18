/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useState } from "react"
import { ChevronDown, ChevronRight } from "lucide-react"
import { cn } from "@/lib/utils"
import { api, type Run, type RunEvent } from "@/lib/api"

/** Shared run list — one row per execution instance. A source (flow file)
 *  can appear N times because runs are instances, not the file itself.
 *  Click a row to expand its persisted event log. */

const STATUS_DOT: Record<string, string> = {
  queued: "bg-yellow-500",
  running: "bg-green-500 animate-pulse",
  done: "bg-muted-foreground/50",
  failed: "bg-destructive",
  cancelled: "bg-orange-500",
}

const LEVEL_COLOR: Record<string, string> = {
  ok: "text-green-500",
  warn: "text-yellow-500",
  err: "text-destructive",
}

function parseTs(ts?: string | null): number | null {
  if (!ts) return null
  // SQLite datetime('now') is UTC without a suffix
  return new Date(ts.replace(" ", "T") + "Z").getTime()
}

function fmtDur(a?: string | null, b?: string | null): string {
  const t0 = parseTs(a)
  if (t0 === null) return "—"
  const s = Math.max(0, ((b ? parseTs(b)! : Date.now()) - t0) / 1000)
  if (s < 60) return `${Math.round(s)}s`
  const m = s / 60
  if (m < 60) return `${Math.floor(m)}m ${Math.round(s % 60)}s`
  return `${Math.floor(m / 60)}h ${Math.round(m % 60)}m`
}

function fmtAge(ts?: string | null): string {
  const t = parseTs(ts)
  if (t === null) return ""
  const s = (Date.now() - t) / 1000
  if (s < 60) return `${Math.round(s)}s ago`
  const m = s / 60
  if (m < 60) return `${Math.floor(m)}m ago`
  return `${Math.floor(m / 60)}h ${Math.round(m % 60)}m ago`
}

function RunRow({ run, showOwner }: { run: Run; showOwner?: boolean }) {
  const [open, setOpen] = useState(false)
  const [events, setEvents] = useState<RunEvent[] | null>(null)

  const toggle = () => {
    const next = !open
    setOpen(next)
    if (next && events === null)
      api.run(run.id).then((r) => setEvents(r.events)).catch(() => setEvents([]))
  }

  return (
    <div className="border-b border-border/40 last:border-0">
      <button
        onClick={toggle}
        className="flex w-full items-center gap-3 px-3 py-2 text-left text-caption hover:bg-accent/50"
      >
        {open ? (
          <ChevronDown className="h-3 w-3 shrink-0 text-muted-foreground" />
        ) : (
          <ChevronRight className="h-3 w-3 shrink-0 text-muted-foreground" />
        )}
        <span className={cn("h-1.5 w-1.5 shrink-0 rounded-full", STATUS_DOT[run.status])} />
        <span className="w-24 shrink-0 truncate font-mono text-micro text-muted-foreground">
          {run.id}
        </span>
        <span className="min-w-0 flex-1 truncate">{run.title}</span>
        <span className="max-w-48 truncate font-mono text-micro text-muted-foreground">
          {run.source}
        </span>
        {showOwner && (
          <span className="w-20 shrink-0 truncate text-micro text-muted-foreground">
            {run.app_username}
          </span>
        )}
        <span className="shrink-0 text-micro text-muted-foreground" title={run.triggered_by}>
          {run.triggered_by}
        </span>
        <span
          className="w-16 shrink-0 text-right font-mono text-micro text-muted-foreground"
          title={`started ${run.started_at ?? "—"} · ended ${run.ended_at ?? "—"}`}
        >
          {run.started_at ? fmtDur(run.started_at, run.ended_at) : fmtAge(run.created_at)}
        </span>
      </button>
      {open && (
        <div className="border-t border-border/30 bg-muted/20 px-3 py-2 font-mono text-micro">
          {events === null && <div className="text-muted-foreground">loading…</div>}
          {events?.map((e) => (
            <div key={e.id} className="flex gap-2 py-0.5">
              <span className="shrink-0 text-muted-foreground">{e.ts.slice(5, 19)}</span>
              <span className={cn("min-w-0 whitespace-pre-wrap break-words", LEVEL_COLOR[e.level] ?? "")}>
                {e.text}
              </span>
            </div>
          ))}
          {run.workdir && (
            <div className="mt-1 truncate text-muted-foreground">workdir {run.workdir}</div>
          )}
        </div>
      )}
    </div>
  )
}

export function RunList({ runs, showOwner }: { runs: Run[]; showOwner?: boolean }) {
  if (runs.length === 0)
    return (
      <div className="px-3 py-8 text-center text-xs text-muted-foreground">
        No runs yet — cast a flow and its run instances land here.
      </div>
    )
  return (
    <div>
      {runs.map((r) => (
        <RunRow key={r.id} run={r} showOwner={showOwner} />
      ))}
    </div>
  )
}
