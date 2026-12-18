/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useEffect, useState } from "react"
import { Loader2, WifiOff } from "lucide-react"
import { useAgent, type LiveTool } from "@/stores/agent"
import { useChat } from "@/stores/chat"
import { ThinkingBlock } from "./thinking-block"
import { StreamingText } from "./streaming-text"
import { AskCard } from "./ask-card"
import { PermissionCard } from "./permission-card"
import { PonderingIndicator } from "./pondering-indicator"
import { pendingCalls, summarizeArgs } from "./tool-info"

/** Ticking clock for the elapsed counter on live tool chips — a
 *  1s re-render is cheap enough to not need a finer cadence. */
function useNow(ms: number): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms)
    return () => clearInterval(t)
  }, [ms])
  return now
}

/** One actively-running tool call — spinner + name + arg summary +
 *  elapsed seconds + the tool's interim note. Replaces the pondering
 *  verb so a long command reads as work, not "thinking". */
function LiveToolRow({ tool }: { tool: LiveTool }) {
  const secs = Math.max(0, Math.floor((useNow(1000) - tool.since) / 1000))
  const summary = summarizeArgs(tool.name, tool.input)
  return (
    <div className="flex items-center gap-1.5 px-1 text-micro text-muted-foreground">
      <Loader2 className="h-3 w-3 shrink-0 animate-spin text-blue-400" />
      <span className="shrink-0 font-mono">{tool.name}</span>
      {summary && (
        <span className="truncate text-muted-foreground/80">{summary}</span>
      )}
      {tool.note && (
        <span className="truncate italic text-muted-foreground/80">
          {tool.note}
        </span>
      )}
      <span className="ml-auto shrink-0 tabular-nums">{secs}s</span>
    </div>
  )
}

/** The live turn rendered below the message history — pending asks
 *  first (they block the turn), then the collapsed reasoning stream
 *  and the in-flight reply. Renders nothing for an idle session. */
export function TurnView({ sessionId }: { sessionId: string }) {
  const turn = useAgent((s) => s.turns[sessionId])
  const answer = useAgent((s) => s.answer)
  const mode = useChat((s) => s.flags.permission_mode)
  const messages = useChat((s) => s.chats[sessionId]?.messages)
  if (!turn || (!turn.running && turn.asks.length === 0)) return null
  /* persisted unanswered calls count as in-flight too — on a reload
   * mid-turn the event map is empty but the transcript still proves
   * the tool is running; synthesizing rows keeps "Reasoning…" from
   * lying over a live dispatch */
  const liveTools = Object.entries(turn.tools)
  const extra: [string, LiveTool][] = (messages ? pendingCalls(messages) : [])
    .filter((p) => p.call.id && !turn.tools[p.call.id])
    .map((p) => [
      p.call.id!,
      {
        name: p.call.function?.name ?? "tool",
        input: p.call.function?.arguments,
        since: p.since,
      },
    ])
  const allLive = [...liveTools, ...extra]
  return (
    // rendered inside MessageList's px-3 — the negative margin pulls
    // the band edge-to-edge while content still lands on the same
    // left edge as the message rows above
    <div className="-mx-3 space-y-1.5 border-t border-border/60 px-3 py-2">
      {turn.asks.map((a) =>
        a.kind === "permission" ? (
          <PermissionCard
            key={a.id}
            ask={a}
            mode={mode}
            onAnswer={(b) => answer(a.id ?? "", b)}
          />
        ) : (
          <AskCard
            key={a.id}
            ask={a}
            onAnswer={(b) => answer(a.id ?? "", b)}
          />
        )
      )}
      {/* a backoff replaces the pondering filler — "retrying in 12s"
          tells the truth where a gerund would lie */}
      {turn.retry && (
        <div
          className="flex items-center gap-1.5 px-1 text-micro text-muted-foreground"
          title={turn.retry.reason || undefined}
        >
          <WifiOff className="h-3 w-3 shrink-0" />
          <span>
            {/429|rate.?limit|too many|overloaded/i.test(
              turn.retry.reason ?? "")
              ? "Rate limited"
              : "Upstream error"}
            {" — retrying in "}
            {Math.ceil(turn.retry.wait_secs)}s
            {" (attempt "}
            {turn.retry.attempt}
            {")"}
          </span>
        </div>
      )}
      {allLive.map(([callId, t]) => (
        <LiveToolRow key={callId} tool={t} />
      ))}
      {/* asks/tools/retries block or replace the model phase — the
          block is only live while the model is the thing we're
          waiting on (the segment's thinking already moved into the
          persisted row's meta when the tool-call landed) */}
      <ThinkingBlock
        text={turn.thinking}
        live={
          turn.running &&
          turn.asks.length === 0 &&
          !turn.stream &&
          !turn.retry &&
          allLive.length === 0
        }
      />
      {/* dead-air filler only — streaming text (reasoning or reply)
          is its own indicator, live tools and retries already say
          what's happening, and a pending ask means it's waiting on
          the user, not generating */}
      {turn.running &&
        turn.asks.length === 0 &&
        !turn.stream &&
        !turn.thinking &&
        !turn.retry &&
        allLive.length === 0 && <PonderingIndicator mode={mode} />}
      <StreamingText text={turn.stream} />
    </div>
  )
}
