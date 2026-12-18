/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { FileText, Paperclip } from "lucide-react"
import { BLogoIcon } from "@/components/b-logo-icon"
import { cn } from "@/lib/utils"
import { api, type AgentMessage, type MessageMeta } from "@/lib/api"
import { useAgent, type LiveTool } from "@/stores/agent"
import {
  AttachmentViewer,
  type AttachmentPreview,
} from "./attachment-viewer"
import { molExtFor } from "@/lib/mol"
import { summarizeTurns } from "@/lib/turn-stats"
import { orderMessages } from "@/lib/message-order"
import { MolGlyph } from "./mol-glyph"
import { ToolCallCard } from "./tool-call-card"
import { TodoPanel } from "./todo-panel"
import { isTodoCall, todoSnapshots } from "./todo"
import { pendingCalls } from "./tool-info"
import { ToolMessage } from "./tool-message"
import { ThinkingBlock } from "./thinking-block"
import { UserAvatar } from "@/components/user-avatar"
import { StarterPrompts } from "./starter-prompts"
import { VirtualRow } from "./virtual-row"
import { Markdown } from "./markdown"
import { MessageActions } from "./message-actions"
import { useAuth } from "@/stores/auth"
import { LABS_URL } from "@/lib/config"

/** Attachment tile — icon/thumbnail square with the filename under
 *  it, desktop-icon style; opens the viewer dialog on click. */
function AttTile({
  name,
  onClick,
  className,
  children,
}: {
  name: string
  onClick: () => void
  className?: string
  children: ReactNode
}) {
  return (
    <button
      type="button"
      title={name}
      onClick={onClick}
      className="flex cursor-zoom-in flex-col items-center"
    >
      <span
        className={cn(
          "flex h-10 w-10 flex-col items-center justify-center rounded border border-border/50",
          className
        )}
      >
        {children}
      </span>
      <span className="mt-0.5 max-w-14 truncate text-[8px] leading-tight text-muted-foreground">
        {name}
      </span>
    </button>
  )
}

/** Upgrade prompt shown under a [gateway_auth] model error — a free
 *  user arming a hosted model gets no gateway key, so the 401 IS the
 *  unpaid signal. Points at the labs pricing page. */
function GatewayAuthCta() {
  const labsUrl = useAuth((s) => s.labsUrl)
  return (
    <div className="mt-1.5 flex items-center gap-2 rounded-md border border-primary/30 bg-primary/5 px-2 py-1.5 text-micro">
      <span className="text-muted-foreground">
        Cloud models need a paid plan.
      </span>
      <a
        href={`${labsUrl ?? LABS_URL}/pricing`}
        target="_blank"
        rel="noreferrer"
        className="font-medium text-primary underline-offset-2 hover:underline"
      >
        Upgrade to Pro →
      </a>
    </div>
  )
}

function MetaStrip({ meta }: { meta: MessageMeta }) {
  const bits: string[] = []
  // armed mode/model live in the composer, not the bubble. Mention
  // chips are skipped — the @type("id") token is already in the text,
  // so a second badge just repeats it. Only skills annotate here.
  for (const s of meta.skills ?? []) bits.push(`skill:${s}`)
  const atts = meta.attachments ?? []
  const [preview, setPreview] = useState<AttachmentPreview | null>(null)
  if (!bits.length && !atts.length) return null
  const open = (a: (typeof atts)[number]) => {
    const ext = molExtFor(a.name)
    if (a.kind === "image")
      return setPreview({
        src: api.agentUploadUrl(a.path), name: a.name, kind: "image",
      })
    if (a.kind === "pdf")
      return setPreview({
        src: api.agentUploadUrl(a.path), name: a.name, kind: "pdf",
      })
    if (ext)
      return setPreview({
        src: api.agentUploadUrl(a.path), name: a.name, kind: "mol",
        ext,
      })
    if (a.kind === "text")
      return setPreview({
        src: api.agentUploadUrl(a.path), name: a.name, kind: "text",
      })
    /* docx can't render raw — the preview reads its extract.txt
       (lives inside the same uploads slot, the raw url reaches it) */
    if (a.kind === "docx" && a.extract_path)
      return setPreview({
        src: api.agentUploadUrl(a.extract_path), name: a.name,
        kind: "text",
      })
  }
  return (
    <div className="mt-1 flex flex-wrap items-start gap-1">
      {atts.map((a, i) =>
        a.kind === "image" ? (
          /* image attachments render their actual pixels — the raw
             file is served via ?token= since <img> can't auth */
          <AttTile key={`a${i}`} name={a.name} onClick={() => open(a)}>
            <img
              src={api.agentUploadUrl(a.path)}
              alt={a.name}
              className="h-full w-full rounded object-cover"
            />
          </AttTile>
        ) : a.kind === "pdf" ? (
          <AttTile
            key={`a${i}`}
            name={a.name}
            onClick={() => open(a)}
            className="bg-red-500/10"
          >
            <FileText className="h-4 w-4 text-red-500" />
            <span className="text-[6px] font-bold leading-tight text-red-500">
              PDF
            </span>
          </AttTile>
        ) : molExtFor(a.name) ? (
          /* molecular structures extract as text but preview in 3D —
             the tile opens the NGL viewer on the raw upload */
          <AttTile
            key={`a${i}`}
            name={a.name}
            onClick={() => open(a)}
            className="bg-emerald-500/10"
          >
            <MolGlyph className="h-4 w-4 text-emerald-500" />
            <span className="text-[6px] font-bold uppercase leading-tight text-emerald-500">
              {a.name.split(".").pop()}
            </span>
          </AttTile>
        ) : a.kind === "text" ? (
          <AttTile
            key={`a${i}`}
            name={a.name}
            onClick={() => open(a)}
            className="bg-sky-500/10"
          >
            <FileText className="h-4 w-4 text-sky-500" />
            <span className="text-[6px] font-bold uppercase leading-tight text-sky-500">
              {a.name.split(".").pop()?.slice(0, 4)}
            </span>
          </AttTile>
        ) : a.kind === "docx" && a.extract_path ? (
          <AttTile
            key={`a${i}`}
            name={a.name}
            onClick={() => open(a)}
            className="bg-indigo-500/10"
          >
            <FileText className="h-4 w-4 text-indigo-500" />
            <span className="text-[6px] font-bold uppercase leading-tight text-indigo-500">
              DOC
            </span>
          </AttTile>
        ) : (
          <span
            key={`a${i}`}
            title={a.path}
            className="flex items-center gap-0.5 rounded bg-muted/60 px-1 py-px text-[9px] text-muted-foreground"
          >
            {a.kind === "binary" ? (
              <Paperclip className="h-2.5 w-2.5" />
            ) : (
              <FileText className="h-2.5 w-2.5" />
            )}
            {a.name}
          </span>
        )
      )}
      {bits.map((b, i) => (
        <span
          key={i}
          className="rounded bg-muted/60 px-1 py-px text-[9px] text-muted-foreground"
        >
          {b}
        </span>
      ))}
      <AttachmentViewer
        preview={preview}
        onClose={() => setPreview(null)}
      />
    </div>
  )
}

/* the stored user body carries the model-facing <attachments>… block
 * the backend composed — the UI shows chips from meta instead */
const ATTACH_BLOCK_RE = /\s*<attachments>[\s\S]*<\/attachments>\s*$/

type ParsedToolResult = {
  output?: unknown
  errorText?: string
  status: "done" | "error" | "denied"
}

/** tool rows store {"ok":bool,"result"?:…,"error"?:{code,message}} —
 *  extract the display pieces so the card shows the message, not the
 *  JSON blob; content truncated at 20k won't parse and shows raw */
function toolResult(content: string): ParsedToolResult {
  try {
    const r = JSON.parse(content) as {
      ok?: boolean
      result?: unknown
      error?: { code?: string; message?: string } | string
    }
    if (r && typeof r === "object") {
      if (r.ok === false) {
        const e = r.error
        const denied =
          typeof e === "object" &&
          (e?.code === "denied_by_user" || e?.code === "gated")
        return {
          errorText:
            (typeof e === "object" ? e?.message : e) ?? "tool call failed",
          status: denied ? "denied" : "error",
        }
      }
      return { output: "result" in r ? r.result : r, status: "done" }
    }
  } catch {
    /* truncated or non-JSON — the raw content is the output */
  }
  return { output: content, status: "done" }
}

export function MessageList({
  messages,
  sessionId,
  running = false,
  onPrompt,
  children,
}: {
  messages: AgentMessage[]
  /** which conversation this is — the fork action needs it */
  sessionId?: string
  /** a turn is in flight — mid-turn assistant segments persist rows,
   *  so the trailing copy/fork actions must wait for turn_end */
  running?: boolean
  /** suggestion-card picks send this text verbatim */
  onPrompt?: (text: string) => void
  /** live-turn content rendered after the rows so it scrolls with the
   *  history (the TurnView slot) */
  children?: ReactNode
}) {
  const endRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  /* live-turn joins — call cards render "Running…" while their call
   * is in flight, and queued steers stay out of the transcript (the
   * QueuePanel above the composer owns them); both fall back to empty
   * when there's no session (or no turn) so persisted rows render
   * unchanged */
  const liveTools = useAgent((s) =>
    sessionId ? s.turns[sessionId]?.tools : undefined
  )
  const queuedIds = useAgent((s) =>
    sessionId ? s.turns[sessionId]?.queued : undefined
  )
  const steeredIds = useAgent((s) =>
    sessionId ? s.turns[sessionId]?.steered : undefined
  )
  /* stick-to-bottom: streaming keeps the tail in view ONLY while the
   * user is already at the bottom — scrolling up to read must stop
   * the follow, not fight it (children re-renders every token, so an
   * unconditional scrollIntoView drags the view down constantly) */
  const stick = useRef(true)
  const onScroll = () => {
    const el = listRef.current
    if (el) stick.current =
      el.scrollHeight - el.scrollTop - el.clientHeight < 48
  }

  useEffect(() => {
    if (stick.current) endRef.current?.scrollIntoView({ block: "end" })
  }, [messages.length, children])

  /* display order — a message sent mid-turn persists at SEND position,
   * but the model reads it later (meta.started_at). Re-pin its bubble
   * to the read point: it lands right after the previous turn's last
   * row — i.e. under that turn's stats — instead of splitting the
   * running turn mid-transcript. The sort is stable; other rows move
   * only when a bubble needs pinning. */
  const display = useMemo(
    () => orderMessages(messages, steeredIds ?? []),
    [messages, steeredIds]
  )

  // call_id → tool row, so a persisted call card replays its result
  // inside itself; a joined row then doesn't render a second bubble
  const toolOuts = new Map<string, AgentMessage>()
  const joinedCalls = new Set<string>()
  for (const m of messages) {
    if (m.role === "tool") {
      const cid = m.meta?.call_id
      if (cid) toolOuts.set(cid, m)
    }
    for (const c of m.tool_calls ?? []) if (c.id) joinedCalls.add(c.id)
  }
  /* calls in the last segment with no result row are in flight —
   * the transcript proves it even when tool_start was missed
   * (reload mid-turn), so the card's "Running…" doesn't depend on
   * the live event map alone */
  const pendingIds = useMemo(
    () => new Set(pendingCalls(messages).map((p) => p.call.id)),
    [messages]
  )
  /* every agent_op.todo call renders INLINE at its own position as a
   * TodoPanel showing the list AS OF that call (Claude-Code style) —
   * in-flight calls apply their input optimistically, so the panel
   * lands the moment the call streams in. Only the newest animates. */
  const snaps = useMemo(() => todoSnapshots(messages), [messages])
  let lastTodoCallId: string | null = null
  for (const m of messages)
    for (const c of m.tool_calls ?? [])
      if (isTodoCall(c) && c.id) lastTodoCallId = c.id
  /* rows still waiting in the queue are invisible in the transcript —
   * one shared set drives both the bubble hide and the stats skip, so
   * they can never disagree about what "waiting" means */
  const waitingUserIds = useMemo(() => {
    const s = new Set<number>()
    for (const m of messages)
      if (m.role === "user" && !m.meta?.started_at &&
          (queuedIds?.includes(m.id) || m.meta?.queued ||
           steeredIds?.includes(m.id)))
        s.add(m.id)
    return s
  }, [messages, queuedIds, steeredIds])
  // the copy/fork row hangs under each TURN's final reply — a turn runs
  // from a real user message to the next one, and its mid-turn
  // segments (text before tool calls) never get actions. The newest
  // turn's final reply waits for turn_end while running.
  // per-turn totals (tokens/steps summed across the task's model
  // calls, send time for the wall clock) keyed by the final reply id
  const {
    finalIds: finalReplyIds,
    info: turnInfo,
    lastFinal: lastAssistant,
  } = useMemo(
    () => summarizeTurns(display, waitingUserIds),
    [display, waitingUserIds]
  )

  if (messages.length === 0)
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-muted-foreground">
        <BLogoIcon className="h-5 w-5" />
        <span className="text-xs">Ask about your pipeline, files, or data</span>
        {onPrompt && (
          <div className="w-full max-w-56">
            <StarterPrompts onPick={onPrompt} />
          </div>
        )}
      </div>
    )

  return (
    <div
      ref={listRef}
      onScroll={onScroll}
      className="flex-1 space-y-2.5 overflow-y-auto overflow-x-hidden px-3 py-3"
    >
      {display.map((m) => {
        // loop-internal steering persists as user rows so the model
        // replays it — it must never render as a user bubble
        if (m.role === "user" && m.meta?.system_nudge) return null
        // a steer sent mid-turn waits in the QueuePanel above the
        // composer until the model READS it (meta.started_at, stamped
        // by the loop and broadcast) — then it lands here, pinned
        // under the finished turn's stats. A stale queue mirror must
        // never override the stamp: syncQueue responses race the read
        // and can resurrect an already-read id after turn_end cleared
        // it — the stamp is authoritative, the mirror only covers
        // rows persisted before meta.queued existed. steeredIds is
        // the same set minus the turn_end clear — a row whose
        // meta.queued never persisted still stays out of the
        // transcript while it waits (it would otherwise pop back at
        // send position in the gap between turns)
        if (m.role === "user" && waitingUserIds.has(m.id)) return null
        if (m.role === "tool") {
          // the card shows input+output already — only orphan tool
          // rows (guard notes, unmatched ids) render standalone
          if (m.meta?.call_id && joinedCalls.has(m.meta.call_id))
            return null
          return (
            <VirtualRow key={m.id} rootRef={listRef}>
              <ToolMessage message={m} />
            </VirtualRow>
          )
        }
        return (
          <VirtualRow key={m.id} rootRef={listRef}>
          <div
            className={cn(
              "flex flex-col gap-1.5",
              m.role === "user" ? "items-end" : "items-start"
            )}
          >
            {/* persisted reasoning — the loop attaches it to the row's
                meta so the block survives reload (same component the
                live turn shows, `live` off) */}
            {m.role === "assistant" && m.meta?.thinking && (
              <div className="w-full">
                <ThinkingBlock
                  text={m.meta.thinking}
                  live={false}
                  secs={m.meta.thinking_secs ?? null}
                />
              </div>
            )}
            {/* tool-call segments often carry no prose — an empty
                bubble would render as a stray pill; a user row that is
                only the <attachments> block still renders so its
                chips show */}
            {(() => {
              const shown =
                m.role === "user" && m.meta?.attachments?.length
                  ? m.content.replace(ATTACH_BLOCK_RE, "")
                  : m.content
              return (
                (shown.trim() !== "" ||
                  (m.role === "user" && m.meta?.attachments?.length)) && (
                  <div
                    className={cn(
                      "flex max-w-full items-end gap-1.5",
                      m.role === "user" && "justify-end"
                    )}
                  >
                  <div
                    className={cn(
                      "min-w-0 max-w-full rounded-lg px-2.5 py-1.5 text-xs leading-relaxed",
                      m.role === "user"
                        ? "bg-primary text-primary-foreground"
                        : "text-foreground"
                    )}
                  >
                    {m.role === "assistant" ? (
                      <>
                        <Markdown text={m.content} />
                        {/* a Stop mid-stream persists the truncated
                            reply — the marker stays a whisper, not a
                            status pill */}
                        {m.meta?.interrupted && shown.trim() !== "" && (
                          <span className="italic text-muted-foreground/70">
                            {" "}
                            (stopped)
                          </span>
                        )}
                        {/* gateway auth failures (no key / unpaid /
                            revoked) carry [gateway_auth] — the fix is a
                            paid plan, so the CTA beats the raw error */}
                        {typeof m.meta?.error === "string" &&
                          m.meta.error.includes("[gateway_auth]") && (
                          <GatewayAuthCta />
                        )}
                      </>
                    ) : (
                      <div className="whitespace-pre-wrap break-words">
                        {shown}
                      </div>
                    )}
                    {m.role === "user" && m.meta && (
                      <MetaStrip meta={m.meta} />
                    )}
                  </div>
                  {m.role === "user" && (
                    <UserAvatar className="h-6 w-6 shrink-0" />
                  )}
                  </div>
                )
              )
            })()}
            {m.tool_calls?.map((c, i) => {
              const out = c.id ? toolOuts.get(c.id) : undefined
              const res = out ? toolResult(out.content) : null
              /* the call is still dispatching when the turn's live
                 map holds its id — or when the row itself is still
                 unanswered and the turn is running (tool_start missed
                 on a reload). The card shows "Running…" either way */
              const live: LiveTool | undefined =
                c.id && !out
                  ? (liveTools?.[c.id] ??
                    (running && pendingIds.has(c.id)
                      ? {
                          name: c.function?.name ?? "tool",
                          input: c.function?.arguments,
                          since: Date.parse(m.created_at) || Date.now(),
                        }
                      : undefined))
                  : undefined
              /* todo calls render as a snapshot panel in place —
               * failed/denied calls still surface as normal cards */
              if (isTodoCall(c)) {
                const snap = c.id ? snaps.get(c.id) : undefined
                /* nothing to show (list/clear on an empty list) — a
                 * 0/0 panel is noise */
                if (
                  snap && snap.items.length === 0 &&
                  res?.status !== "error" && res?.status !== "denied"
                )
                  return null
                if (
                  res?.status === "error" ||
                  res?.status === "denied" ||
                  !snap
                )
                  return (
                    <ToolCallCard
                      key={c.id ?? i}
                      call={{
                        ...c,
                        errorText: res?.errorText,
                        status: res?.status,
                      }}
                    />
                  )
                return (
                  <TodoPanel
                    key={c.id ?? i}
                    snap={snap}
                    live={c.id === lastTodoCallId}
                  />
                )
              }
              return (
                <ToolCallCard
                  key={c.id ?? i}
                  call={{
                    ...c,
                    output: c.output ?? res?.output,
                    errorText: c.errorText ?? res?.errorText,
                    status: live ? "running" : (c.status ?? res?.status),
                    liveNote: live?.note,
                  }}
                />
              )
            })}
            {sessionId && finalReplyIds.has(m.id) &&
              !(running && m.id === lastAssistant?.id) && (
                <MessageActions
                  sessionId={sessionId}
                  text={m.content}
                  message={m}
                  turn={turnInfo.get(m.id)}
                />
              )}
          </div>
          </VirtualRow>
        )
      })}
      {children}
      <div ref={endRef} />
    </div>
  )
}
