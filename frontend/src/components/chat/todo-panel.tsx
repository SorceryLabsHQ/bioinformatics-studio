/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useState } from "react"
import {
  CheckCircle2,
  Circle,
  CircleDashed,
  ListChecks,
  Loader2,
  X,
} from "lucide-react"
import { cn } from "@/lib/utils"
import type { TodoSnapshot } from "./todo"

const OP_LABEL: Record<string, string> = {
  add: "added",
  start: "started",
  doing: "started",
  running: "started",
  done: "completed",
  reopen: "reopened",
  undo: "reopened",
  pending: "reopened",
  list: "listed",
  clear: "cleared",
}

/** One agent_op.todo call, rendered where the call happened: the list
 *  AS OF that call, the touched row highlighted. Only the newest call
 *  (`live`) animates its running row — older snapshots are history, so
 *  their running row shows a static dashed circle. X folds a panel to
 *  its progress pill. */
export function TodoPanel({
  snap,
  live,
}: {
  snap: TodoSnapshot
  live: boolean
}) {
  const [collapsed, setCollapsed] = useState(false)
  const { items, op, changedId, pending } = snap
  const done = items.filter((i) => i.status === "done").length
  const label = OP_LABEL[op] ?? op

  if (collapsed)
    return (
      <button
        onClick={() => setCollapsed(false)}
        className="flex w-fit items-center gap-1.5 rounded-full border border-border/60 bg-muted/40 px-2.5 py-1 text-micro text-muted-foreground hover:bg-muted"
      >
        <ListChecks className="h-3 w-3" />
        {done}/{items.length} done
      </button>
    )

  return (
    <div className="w-full rounded-md border border-border/60 bg-muted/30 text-xs">
      <div className="flex items-center gap-1.5 px-2 py-1.5">
        <ListChecks className="h-3.5 w-3.5 text-muted-foreground" />
        <span className="font-medium text-muted-foreground">
          {done}/{items.length} done
        </span>
        <span className="text-micro text-muted-foreground/60">
          · {label}
        </span>
        {pending && live && (
          <Loader2 className="h-3 w-3 animate-spin text-muted-foreground/60" />
        )}
        <button
          aria-label="Collapse todo list"
          onClick={() => setCollapsed(true)}
          className="ml-auto rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
        >
          <X className="h-3 w-3" />
        </button>
      </div>
      {items.length > 0 && (
        <div className="space-y-1 border-t border-border/40 px-2 py-1.5">
          {items.map((it) => (
            <div
              key={it.id}
              className={cn(
                "flex items-center gap-2 rounded px-1 -mx-1",
                it.id === changedId && "bg-accent/60"
              )}
            >
              {it.status === "done" ? (
                <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
              ) : it.status === "running" ? (
                live ? (
                  <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-primary" />
                ) : (
                  <CircleDashed className="h-3.5 w-3.5 shrink-0 text-primary" />
                )
              ) : (
                <Circle className="h-3.5 w-3.5 shrink-0 text-muted-foreground/50" />
              )}
              <span
                className={cn(
                  "truncate",
                  it.status === "done"
                    ? "text-muted-foreground line-through"
                    : "text-foreground"
                )}
              >
                {it.text}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
