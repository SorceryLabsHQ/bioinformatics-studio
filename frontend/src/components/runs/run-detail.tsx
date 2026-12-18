/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useEffect, useMemo, useState } from "react"
import { cn } from "@/lib/utils"
import { api, type Run, type RunEvent } from "@/lib/api"
import { Button } from "@/components/ui/button"

const STATUS_DOT: Record<string, string> = {
  queued: "bg-yellow-500",
  running: "bg-green-500 animate-pulse",
  done: "bg-muted-foreground/50",
  completed: "bg-muted-foreground/50",
  failed: "bg-destructive",
  cancelled: "bg-orange-500",
  skipped: "bg-muted-foreground/30",
}

function formatBytes(n: number) {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

export function RunDetail({
  run,
  events,
  onChanged,
}: {
  run: Run
  events: RunEvent[]
  onChanged?: (run: Run) => void
}) {
  const nodes = useMemo(
    () =>
      (run.meta?.nodes ?? {}) as Record<
        string,
        {
          name?: string
          status?: string
          duration_s?: number
          stderr_tail?: string
          artifacts?: {
            name: string
            kind: string
            role?: string
            bytes?: number
            path?: string
            mime?: string
          }[]
        }
      >,
    [run],
  )
  const [nodeLogs, setNodeLogs] = useState<Record<string, string[]>>({})
  const [expanded, setExpanded] = useState<string | null>(null)
  const [stopping, setStopping] = useState(false)
  const log = useMemo(() => events.map((e) => e.text).join("\n"), [events])

  useEffect(() => {
    setNodeLogs({})
    setExpanded(null)
    setStopping(false)
  }, [run.id])

  /* node stdout lives in the per-user artifact store, keyed by node id —
   * fetched lazily on expand rather than opening editor tabs for files
   * outside the workspace roots */
  const toggleLogs = async (id: string) => {
    if (expanded === id) {
      setExpanded(null)
      return
    }
    setExpanded(id)
    if (!nodeLogs[id]) {
      try {
        const res = await api.orchNodeLogs(run.id, id, { tail: true, limit: 500 })
        setNodeLogs((m) => ({ ...m, [id]: res.lines }))
      } catch {
        setNodeLogs((m) => ({ ...m, [id]: ["(failed to load log)"] }))
      }
    }
  }

  const downloadLog = () => {
    const blob = new Blob([log], { type: "text/plain" })
    const url = URL.createObjectURL(blob)
    const a = document.createElement("a")
    a.href = url
    a.download = `${run.title.replace(/[^\w.-]+/g, "_")}-${run.id.slice(0, 8)}.log`
    a.click()
    URL.revokeObjectURL(url)
  }

  const stop = async () => {
    setStopping(true)
    try {
      /* the supervisor runs detached — Cancel hits the API directly, not
       * this view's runbook, so it works even after the canvas tab that
       * spawned the run is gone */
      await api.stopOrchRun(run.id)
      const next = (await api.orchRun(run.id)).run
      onChanged?.({ ...run, status: next.status as Run["status"] })
    } catch {
      /* run may already be terminal — the caller's poll settles it */
    } finally {
      setStopping(false)
    }
  }

  const cancellable = run.status === "running" || run.status === "queued"

  return (
    <div className="flex flex-col gap-3 text-caption">
      <div className="flex items-center gap-2">
        <span className={cn("h-1.5 w-1.5 shrink-0 rounded-full", STATUS_DOT[run.status])} />
        <span className="text-foreground">{run.title}</span>
        <span className="ml-auto font-mono text-micro text-muted-foreground">
          {run.id.slice(0, 8)}
        </span>
      </div>
      <div className="text-muted-foreground">
        {run.source} · triggered by {run.triggered_by}
      </div>

      <div className="border-t border-border/40" />
      <div className="text-micro uppercase tracking-wider text-muted-foreground">
        Node runs
      </div>
      <div className="flex flex-col">
        {Object.entries(nodes).length === 0 && (
          <div className="text-muted-foreground">no node metadata</div>
        )}
        {Object.entries(nodes).map(([id, n]) => (
          <div key={id} className="flex flex-col">
            <button
              type="button"
              onClick={() => void toggleLogs(id)}
              className="flex items-center gap-2 rounded px-1 py-1 text-left hover:bg-accent/50"
            >
              <span
                className={cn(
                  "h-1.5 w-1.5 shrink-0 rounded-full",
                  STATUS_DOT[n.status ?? "queued"],
                )}
              />
              <span className="min-w-0 flex-1 truncate">{n.name ?? id}</span>
              {typeof n.duration_s === "number" && (
                <span className="shrink-0 font-mono text-micro text-muted-foreground">
                  {n.duration_s.toFixed(1)}s
                </span>
              )}
            </button>
            {expanded === id && (
              <div className="mb-1 rounded border border-border/40 bg-muted/20 p-2">
                {nodeLogs[id] ? (
                  <pre className="max-h-56 overflow-auto whitespace-pre-wrap font-mono text-micro text-muted-foreground">
                    {nodeLogs[id].join("\n") || "(empty log)"}
                  </pre>
                ) : (
                  <div className="text-muted-foreground">loading…</div>
                )}
                {n.stderr_tail && (
                  <pre className="mt-1 border-t border-border/30 pt-1 font-mono text-micro text-destructive">
                    {n.stderr_tail}
                  </pre>
                )}
                {n.artifacts && n.artifacts.length > 0 && (
                  <div className="mt-1 flex flex-col gap-0.5 border-t border-border/30 pt-1">
                    {n.artifacts.map((a, i) => (
                      <div key={i} className="flex items-center gap-2 text-muted-foreground">
                        <span className="truncate">{a.name}</span>
                        <span className="text-micro">{a.mime ?? a.kind}</span>
                        {a.bytes != null && (
                          <span className="text-micro">{formatBytes(a.bytes)}</span>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        ))}
      </div>

      <div className="border-t border-border/40" />
      <div className="text-micro uppercase tracking-wider text-muted-foreground">
        Event log
      </div>
      <pre className="max-h-60 overflow-auto whitespace-pre-wrap rounded border border-border/40 bg-muted/20 p-2 font-mono text-micro text-muted-foreground">
        {log || "(no events)"}
      </pre>

      <div className="flex gap-2">
        {cancellable && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={stopping}
            onClick={() => void stop()}
          >
            {stopping ? "Stopping…" : "Cancel"}
          </Button>
        )}
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={downloadLog}
          disabled={!log}
        >
          Raw log
        </Button>
      </div>
    </div>
  )
}
