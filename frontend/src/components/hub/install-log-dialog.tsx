/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useEffect, useRef, useState } from "react"
import {
  CheckCircle2, ChevronDown, ChevronRight, Loader2, Square, XCircle,
} from "lucide-react"
import { api } from "@/lib/api"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible"
import {
  jobLabel,
  taskPhase,
  useInstalls,
  type InstallJob,
  type InstallTask,
} from "@/stores/installs"

function JobStatusIcon({ status }: { status: InstallJob["status"] }) {
  switch (status) {
    case "done":
      return <CheckCircle2 className="h-3.5 w-3.5 text-emerald-500" />
    case "failed":
      return <XCircle className="h-3.5 w-3.5 text-destructive" />
    case "cancelled":
      return <XCircle className="h-3.5 w-3.5 text-muted-foreground" />
    default:
      return <Loader2 className="h-3.5 w-3.5 animate-spin text-primary" />
  }
}

/* One provisioning job — collapsible header + auto-scrolling log tail.
 * Auto-scroll pins only while the view is already at the bottom, so
 * scrolling up to read doesn't fight new lines. */
function JobSection({ job, defaultOpen }: { job: InstallJob; defaultOpen: boolean }) {
  const tail = useRef<HTMLDivElement>(null)
  const pinned = useRef(true)
  useEffect(() => {
    const el = tail.current
    if (el && pinned.current) el.scrollTop = el.scrollHeight
  }, [job.log.length])
  return (
    <Collapsible defaultOpen={defaultOpen}>
      <div className="flex items-center">
        <CollapsibleTrigger className="group flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs hover:bg-muted/60">
          <ChevronRight className="h-3 w-3 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:hidden" />
          <ChevronDown className="hidden h-3 w-3 shrink-0 text-muted-foreground group-data-[state=open]:block" />
          <JobStatusIcon status={job.status} />
          <span className="min-w-0 flex-1 truncate font-medium">
            {jobLabel(job.action, job.env_id)}
          </span>
          <span className="shrink-0 text-[10px] text-muted-foreground">
            {job.log.length} lines
          </span>
        </CollapsibleTrigger>
        {(job.status === "running" || job.status === "queued") && (
          <button
            className="mr-1 shrink-0 rounded p-1 text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
            title="Stop this job"
            onClick={() => void api.pkgCancelJob(job.id)}
          >
            <Square className="h-3 w-3" />
          </button>
        )}
      </div>
      <CollapsibleContent>
        <div
          ref={tail}
          onScroll={(e) => {
            const el = e.currentTarget
            pinned.current =
              el.scrollHeight - el.scrollTop - el.clientHeight < 24
          }}
          className="mx-2 mb-2 max-h-[62vh] overflow-y-auto rounded-md border border-border bg-muted/30 px-2.5 py-1.5"
        >
          {job.log.length === 0 ? (
            <div className="py-2 text-[11px] text-muted-foreground">
              waiting for output…
            </div>
          ) : (
            <pre className="whitespace-pre-wrap break-all font-mono text-[11px] leading-relaxed text-foreground/90">
              {job.log.join("\n")}
            </pre>
          )}
        </div>
      </CollapsibleContent>
    </Collapsible>
  )
}

/** Live install progress — one task's provisioning jobs + streamed
 *  output. Mounted globally, so closing/reopening never loses state. */
export function InstallLogDialog({ task }: { task: InstallTask }) {
  const setOpen = useInstalls((s) => s.setOpen)
  const backfill = useInstalls((s) => s.backfill)
  const cancel = useInstalls((s) => s.cancel)
  const [stopping, setStopping] = useState(false)

  useEffect(() => {
    if (task.open) void backfill(task.key)
  }, [task.open, task.key, backfill])

  const running = task.status === "running"
  const noJobs = task.jobOrder.length === 0
  return (
    <Dialog
      open={task.open}
      onOpenChange={(v) => setOpen(task.key, v)}
    >
      <DialogContent className="flex h-[80vh] flex-col sm:max-w-[80vw]">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            {running ? (
              <Loader2 className="h-4 w-4 animate-spin text-primary" />
            ) : task.status === "done" ? (
              <CheckCircle2 className="h-4 w-4 text-emerald-500" />
            ) : (
              <XCircle className="h-4 w-4 text-destructive" />
            )}
            {running ? "Installing" : task.status === "done" ? "Installed" : "Install failed"}{" "}
            {task.label}
          </DialogTitle>
          <DialogDescription>
            {running
              ? taskPhase(task)
              : task.status === "done"
                ? `${task.result?.installed ?? 0} node${task.result?.installed === 1 ? "" : "s"} installed into the palette`
                : task.error}
          </DialogDescription>
        </DialogHeader>

        <div className="min-h-0 flex-1 overflow-y-auto">
          {noJobs ? (
            <div className="flex items-center gap-2 rounded-md border border-border bg-muted/30 px-3 py-4 text-xs text-muted-foreground">
              {running ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  Fetching the package — provisioning starts in a moment…
                </>
              ) : (
                "No provisioning steps — the pack needed no environment."
              )}
            </div>
          ) : (
            <div className="space-y-1">
              {task.jobOrder.map((id, i) => (
                <JobSection
                  key={id}
                  job={task.jobs[id]}
                  defaultOpen={
                    task.jobs[id].status === "running" ||
                    task.jobs[id].status === "failed" ||
                    i === task.jobOrder.length - 1
                  }
                />
              ))}
            </div>
          )}
        </div>

        {task.status === "done" && !!task.result?.skipped?.length && (
          <div className="rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-600 dark:text-amber-400">
            {task.result.skipped.length} node
            {task.result.skipped.length === 1 ? "" : "s"} skipped —
            failed validation
          </div>
        )}

        <div className="flex items-center justify-between gap-2">
          {task.result?.environment && (
            <Badge variant="secondary" className="font-mono text-[10px]">
              {task.result.environment.id ?? "env ok"}
            </Badge>
          )}
          {running && (
            <Button
              variant="outline"
              size="sm"
              disabled={stopping}
              className="ml-auto gap-1 text-destructive hover:text-destructive"
              onClick={async () => {
                setStopping(true)
                await cancel(task.key)
                setStopping(false)
              }}
            >
              {stopping ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Square className="h-3 w-3" />
              )}
              Stop
            </Button>
          )}
          <Button
            variant="outline"
            size="sm"
            className={running ? "" : "ml-auto"}
            onClick={() => setOpen(task.key, false)}
          >
            {running ? "Run in background" : "Close"}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
