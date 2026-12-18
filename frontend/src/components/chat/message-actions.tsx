/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useState } from "react"
import { BarChart3, Check, Copy, GitFork } from "lucide-react"
import { toast } from "sonner"
import { useChat } from "@/stores/chat"
import type { AgentMessage } from "@/lib/api"
import type { TurnInfo } from "@/lib/turn-stats"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import { fmtSecs, parseDbTime } from "@/lib/relative-time"

/* local wall-clock "14:03:07" for a DB timestamp */
function clock(ms: number | null): string {
  return ms == null
    ? ""
    : new Date(ms).toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      })
}

/** one stat row — label left, value right */
function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <span className="text-muted-foreground">{label}</span>
      <span className="truncate text-right">{value}</span>
    </div>
  )
}

/** Trailing actions under a turn's final reply — the task's total
 *  time + a stats popover (sent/finished clock, model, tokens, cache),
 *  then copy (reply text to clipboard) and fork (clone the chat up to
 *  this reply into a new tab). Time and tokens are the TASK's — summed
 *  across every model call in the turn (`turn`); only the two "last
 *  call" rows come from the final reply's own meta.timing. */
export function MessageActions({
  sessionId,
  text,
  message,
  turn,
}: {
  sessionId: string
  text: string
  message: AgentMessage
  turn?: TurnInfo
}) {
  const [copied, setCopied] = useState(false)
  const [forking, setForking] = useState(false)
  const meta = message.meta
  const timing = meta?.timing
  /* task wall clock — user send → final reply persisted. Row
   * timestamps are second-resolution, ample at task scale; when
   * they're missing, fall back to the last model call's own timing */
  const sentMs = parseDbTime(turn?.startedAt)
  const doneMs = parseDbTime(message.created_at)
  /* a queued steer's task clock starts at pickup (started_at = sentMs)
   * — the send time itself stays visible as "Queued at" */
  const queuedMs = parseDbTime(turn?.queuedAt)
  const taskMs =
    sentMs != null && doneMs != null ? Math.max(0, doneMs - sentMs) : null
  const shownMs = taskMs ?? timing?.stream_ms ?? null

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      toast.error("Couldn't copy to clipboard")
    }
  }

  const fork = async () => {
    if (forking) return
    setForking(true)
    try {
      // branch at THIS message — the clone keeps everything up to and
      // including it, so forking an early reply doesn't drag the rest
      await useChat.getState().forkChat(sessionId, message.id)
    } catch (e) {
      toast.error(
        `Couldn't fork this chat: ${e instanceof Error ? e.message : String(e)}`,
      )
    } finally {
      setForking(false)
    }
  }

  return (
    <div className="flex w-full items-center gap-0.5 text-muted-foreground">
      <button
        aria-label="Copy reply"
        title="Copy reply"
        onClick={() => void copy()}
        className="rounded p-1 transition-colors hover:bg-muted/60 hover:text-foreground"
      >
        {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
      </button>
      <button
        aria-label="Fork chat"
        title="Fork into a new chat"
        disabled={forking}
        onClick={() => void fork()}
        className="rounded p-1 transition-colors hover:bg-muted/60 hover:text-foreground disabled:opacity-50"
      >
        <GitFork className="h-3 w-3" />
      </button>
      {/* time + stats pinned right — the actions stay on the left */}
      <div className="ml-auto flex items-center gap-0.5">
        {shownMs != null && (
          <span
            className="mr-0.5 font-mono text-micro tabular-nums"
            title={
              taskMs != null
                ? `task took ${fmtSecs(taskMs)} — sent ${clock(sentMs)}, finished ${clock(doneMs)}`
                : `the last model call took ${fmtSecs(shownMs)}`
            }
          >
            {fmtSecs(shownMs)}
          </span>
        )}
        <Popover>
          <PopoverTrigger asChild>
            <button
              aria-label="Response statistics"
              title="Response statistics"
              className="rounded p-1 transition-colors hover:bg-muted/60 hover:text-foreground"
            >
              <BarChart3 className="h-3 w-3" />
            </button>
          </PopoverTrigger>
          <PopoverContent
            side="top"
            align="end"
            className="w-64 space-y-1.5 p-3 font-mono text-micro"
          >
            <div className="font-sans text-xs font-medium">
              Response statistics
            </div>
            {turn && <Stat label="Agent messages" value={`${turn.steps}`} />}
            {queuedMs != null && queuedMs !== sentMs && (
              <Stat label="Queued at" value={clock(queuedMs)} />
            )}
            {sentMs != null && (
              <Stat
                label={queuedMs != null ? "Started" : "Sent"}
                value={clock(sentMs)}
              />
            )}
            {doneMs != null && <Stat label="Finished" value={clock(doneMs)} />}
            {taskMs != null && (
              <Stat label="Total time" value={fmtSecs(taskMs)} />
            )}
            {meta?.model && <Stat label="Model" value={meta.model} />}
            {turn && turn.input > 0 && (
              <Stat label="Input tokens" value={turn.input.toLocaleString()} />
            )}
            {turn && turn.output > 0 && (
              <Stat
                label="Output tokens"
                value={turn.output.toLocaleString()}
              />
            )}
            {turn?.cached != null && (
              <Stat
                label="Cached input"
                value={turn.cached.toLocaleString()}
              />
            )}
            {turn?.chargedMc != null && (
              <Stat
                label="Credits"
                value={(turn.chargedMc / 1000).toLocaleString(undefined, {
                  maximumFractionDigits: 2,
                })}
              />
            )}
            {timing?.ttft_ms != null && (
              <Stat
                label="Last call · 1st token"
                value={fmtSecs(timing.ttft_ms)}
              />
            )}
            {timing?.stream_ms != null && (
              <Stat
                label="Last call · total"
                value={fmtSecs(timing.stream_ms)}
              />
            )}
          </PopoverContent>
        </Popover>
      </div>
    </div>
  )
}
