/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Live agent-turn state — the runtime layer over chat history.

stores/chat.ts owns persisted rows (sessions, messages); this store
owns the in-flight turn the backend loop is executing right now:
streaming deltas, thinking text, the tool trace, and the asks or
permissions blocking the turn until a human answers. Everything is
keyed by session_id so concurrent sessions never bleed together.

Backend events (backend/app/agent/loop.py):

  agent.delta      {session_id, text}     assistant tokens, streamed
  agent.thinking   {session_id, text}     reasoning chunks
  agent.tool_start {session_id, call_id, name, input}
                                          one call is actively running
  agent.tool       {session_id, name, call_id, ok, duration_ms,
                    message}              a tool row was persisted
  agent.tool_progress {session_id, call_id, name, note}
                                          interim note from a long call
  agent.retry      {session_id, attempt, wait_secs, reason}
                                          transient stream failure, backing off
  agent.ask        {session_id, request_id, question, options}
  agent.permission {session_id, request_id, tool, args, permission,
                    patterns, reason}
  agent.message    persisted row — an assistant row ends the turn
  agent.message_deleted {session_id, id}  a queued steer was cancelled

Asks also arrive via GET /api/agent/asks on init (catch-up after a
reconnect): the REST list keys each ask by `id` where events use
`request_id`, so toAsk() normalizes both shapes. */

import { create } from "zustand"
import {
  api,
  type AgentAsk,
  type AgentMessage,
  type AskAnswer,
} from "@/lib/api"
import { subscribeWs, type WsEvent } from "@/lib/ws"
import { track } from "@/lib/posthog"

/** What the loop is doing right now — drives the live indicator in
 *  TurnView. null = dead air between steps (pondering filler). */
export type TurnPhase = "thinking" | "streaming" | "tool" | "retry" | null

/** A tool call the loop dispatched but has not finished — keyed by
 *  call_id; the persisted call card joins it to render "Running…". */
export interface LiveTool {
  name: string
  input?: unknown
  since: number
  /** interim progress note from agent.tool_progress */
  note?: string
}

/** One session's in-flight turn — everything the UI needs between
 *  "send" and the final persisted assistant row. */
export interface TurnState {
  /** the loop is doing work — streamed a token, ran a tool, or is
   *  waiting on an ask */
  running: boolean
  /** assistant text accumulated from agent.delta — rendered live, then
   *  discarded when the persisted row lands */
  stream: string
  /** reasoning accumulated from agent.thinking */
  thinking: string
  /** questions/permissions awaiting a human answer */
  asks: AgentAsk[]
  /** what the loop is doing right now — drives the live indicator */
  phase: TurnPhase
  /** call_id -> running tool (cleared on agent.tool / turn_end) */
  tools: Record<string, LiveTool>
  /** set while the loop backs off on a transient stream failure */
  retry?: { attempt: number; wait_secs: number; reason: string } | null
  /** ids of queued user messages (steers not yet consumed) */
  queued: number[]
  /** ids that ever queued mid-turn this session — after the model
   *  consumes one the bubble re-pins to its read point, so the flag
   *  must outlive `queued` (cleared only with the turn state) */
  steered: number[]
  /** wall-clock the turn went live — stamps on the idle→running edge
   *  (whichever event woke it), drives the composer timer */
  since?: number
}

const emptyTurn = (): TurnState => ({
  running: false,
  stream: "",
  thinking: "",
  asks: [],
  phase: null,
  tools: {},
  retry: null,
  queued: [],
  steered: [],
})

/** Normalize a live event payload (request_id) and a REST row (id)
 *  into one shape. `kind` comes from the event type on ws and the row
 *  field on REST. */
function toAsk(kind: AgentAsk["kind"], raw: Record<string, unknown>): AgentAsk {
  const { request_id, id, kind: _k, ...rest } = raw as {
    request_id?: string
    id?: string
    kind?: string
  } & Record<string, unknown>
  return { id: String(request_id ?? id ?? ""), kind, ...rest } as AgentAsk
}

function putTurn(
  turns: Record<string, TurnState>,
  sid: string,
  fn: (t: TurnState) => TurnState
): Record<string, TurnState> {
  const prev = turns[sid] ?? emptyTurn()
  let next = fn(prev)
  // stamp the idle→running edge in ONE place — delta, thinking,
  // tool_start, ask, retry, and the reconnect-resume path all flip
  // running on; the composer timer reads `since` regardless of which
  // event woke the turn. turn_end clears it with the rest.
  if (next.running && !prev.running && next.since == null)
    next = { ...next, since: Date.now() }
  else if (!next.running)
    next = { ...next, since: undefined }
  return { ...turns, [sid]: next }
}

function mergeAsk(asks: AgentAsk[], ask: AgentAsk): AgentAsk[] {
  return [...asks.filter((a) => a.id !== ask.id), ask]
}

interface AgentStore {
  turns: Record<string, TurnState>
  wsLive: boolean
  asksSynced: boolean

  init: () => Promise<void>
  /** Answer a pending ask. Removes it locally only after the backend
   *  confirms — a 404 (already answered elsewhere) leaves the card and
   *  surfaces the error to the caller. */
  answer: (requestId: string, body: AskAnswer) => Promise<void>
  clearTurn: (sid: string) => void
  /** The send POST reported `queued` — mark the chip now; the turn's
   *  first event can be seconds out on a thinking model, and before
   *  this the row just looked accepted-but-ignored */
  markQueued: (sid: string, id: number) => void
}

export const useAgent = create<AgentStore>((set, get) => ({
  turns: {},
  wsLive: false,
  asksSynced: false,

  init: async () => {
    if (!get().wsLive) {
      subscribeWs((ev) => handleAgentEvent(ev, set))
      set({ wsLive: true })
    }
    // catch-up: asks opened while this client was offline never fired
    // a ws event here — fetch the server's pending list once
    if (get().asksSynced) return
    try {
      const [{ asks }, { running }] = await Promise.all([
        api.agentAsks(),
        // turns outlive their tabs — a refreshed window re-marks the
        // sessions still generating so history shows the spinner
        api.agentRunning(),
      ])
      set((s) => {
        let turns = s.turns
        for (const raw of asks) {
          const rec = raw as unknown as Record<string, unknown>
          const ask = toAsk(raw.kind ?? "question", rec)
          const sid = ask.session_id ?? ""
          if (!sid) continue
          turns = putTurn(turns, sid, (t) => ({
            ...t,
            running: true,
            asks: mergeAsk(t.asks, ask),
          }))
        }
        for (const sid of running) {
          if (sid)
            turns = putTurn(turns, sid, (t) => ({ ...t, running: true }))
        }
        return { turns, asksSynced: true }
      })
    } catch {
      /* asks sync is best-effort — live events still drive the UI */
    }
  },

  answer: async (requestId, body) => {
    await api.agentAnswerAsk(requestId, body)
    set((s) => {
      const turns = { ...s.turns }
      for (const sid of Object.keys(turns)) {
        const t = turns[sid]
        if (!t.asks.some((a) => a.id === requestId)) continue
        // a denial sweeps the session's other pending asks too —
        // AskRegistry.reject() resolves siblings server-side, so
        // leaving them here would render cards that can never answer
        turns[sid] = {
          ...t,
          asks:
            body.approved === false
              ? []
              : t.asks.filter((a) => a.id !== requestId),
        }
      }
      return { turns }
    })
  },

  clearTurn: (sid) => {
    pendingStream.delete(sid)
    pendingThinking.delete(sid)
    set((s) => {
      if (!(sid in s.turns)) return s
      const turns = { ...s.turns }
      delete turns[sid]
      return { turns }
    })
  },

  markQueued: (sid, id) =>
    set((s) => {
      const t = s.turns[sid]
      if (t?.queued.includes(id)) return s
      return {
        turns: putTurn(s.turns, sid, (x) => ({
          ...x,
          // `queued` from the send POST means a turn is live
          // backend-side — mark it so the timer starts on the ack,
          // not whenever the first ws event lands
          running: true,
          queued: [...x.queued, id],
          steered: x.steered.includes(id)
            ? x.steered
            : [...x.steered, id],
        })),
      }
    }),
}))

/* -- ws routing ------------------------------------------------------------- */

type SetFn = (fn: (s: AgentStore) => Partial<AgentStore>) => void

/* Token coalescing: deltas/thinking arrive per-token; applying each
 * directly would re-render the markdown once per token (quadratic
 * parse cost on long replies). Per-session buffers flush in ONE
 * microtask per burst — same-tick batching, no visible lag. */
const pendingStream = new Map<string, string>()
const pendingThinking = new Map<string, string>()
let flushQueued = false

function bump(map: Map<string, string>, sid: string, text: string) {
  map.set(sid, (map.get(sid) ?? "") + text)
}

function queueFlush(set: SetFn) {
  if (flushQueued) return
  flushQueued = true
  queueMicrotask(() => flushBuffers(set))
}

/* The backend owns the queued-steer list (a steer is consumed at the
 * next step boundary, which only the loop sees) — after events that
 * mark a boundary we refetch and mirror the ids the server still
 * reports. Guarded: older servers/test mocks may lack the endpoint. */
function syncQueue(sid: string, set: SetFn) {
  const p = api.agentQueue?.(sid)
  if (!p) return
  void p
    .then((r) =>
      set((s) => ({
        turns: putTurn(s.turns, sid, (t) => ({
          ...t,
          queued: r.queued.map((m) => m.id),
          steered: [...new Set([
            ...t.steered, ...r.queued.map((m) => m.id)])],
        })),
      }))
    )
    .catch(() => {})
}

function flushBuffers(set: SetFn) {
  flushQueued = false
  const stream = [...pendingStream]
  const thinking = [...pendingThinking]
  pendingStream.clear()
  pendingThinking.clear()
  if (!stream.length && !thinking.length) return
  set((s) => {
    const turns = { ...s.turns }
    for (const [sid, text] of stream) {
      const t = turns[sid] ?? emptyTurn()
      turns[sid] = {
        ...t,
        running: true,
        stream: t.stream + text,
        phase: "streaming",
      }
    }
    for (const [sid, text] of thinking) {
      const t = turns[sid] ?? emptyTurn()
      turns[sid] = {
        ...t,
        running: true,
        thinking: t.thinking + text,
        phase: "thinking",
      }
    }
    return { turns }
  })
}

/* A reconnect gap silently dropped rows, read stamps and turn_ends —
 * replay the server's truth: pending asks, still-running sessions,
 * every live queue, and a settle for turns the server no longer
 * reports running (a missed turn_end would spin the indicator
 * forever). */
let socketSeen = false
function resync(set: SetFn) {
  void (async () => {
    try {
      const [{ asks }, { running }] = await Promise.all([
        api.agentAsks(),
        api.agentRunning(),
      ])
      set((s) => {
        let turns = s.turns
        for (const raw of asks) {
          const ask = toAsk(
            raw.kind ?? "question",
            raw as unknown as Record<string, unknown>)
          const sid = ask.session_id ?? ""
          if (!sid) continue
          turns = putTurn(turns, sid, (t) => ({
            ...t,
            running: true,
            asks: mergeAsk(t.asks, ask),
          }))
        }
        for (const sid of running)
          if (sid)
            turns = putTurn(turns, sid, (t) => ({ ...t, running: true }))
        const live = new Set(running)
        for (const sid of Object.keys(turns)) {
          if (live.has(sid)) continue
          turns = { ...turns, [sid]: emptyTurn() }
        }
        return { turns }
      })
    } catch {
      /* best-effort — live events still drive the UI */
    }
    for (const sid of Object.keys(useAgent.getState().turns))
      syncQueue(sid, set)
  })()
}

function handleAgentEvent(ev: WsEvent, set: SetFn) {
  const data = (ev.data ?? {}) as Record<string, unknown>
  const sid = typeof data.session_id === "string" ? data.session_id : ""

  if (ev.type === "ws.open") {
    // the first open is boot, not a reconnect — nothing was missed
    const reconnect = socketSeen
    socketSeen = true
    if (reconnect) resync(set)
  } else if (ev.type === "agent.delta" && sid) {
    const text = typeof data.text === "string" ? data.text : ""
    if (text) {
      bump(pendingStream, sid, text)
      queueFlush(set)
    }
  } else if (ev.type === "agent.thinking" && sid) {
    const text = typeof data.text === "string" ? data.text : ""
    if (text) {
      bump(pendingThinking, sid, text)
      queueFlush(set)
    }
  } else if (ev.type === "agent.tool_start" && sid) {
    // fired just before a call dispatches — the persisted assistant
    // row carrying tool_calls already landed, so this only marks the
    // ONE call as actively running (parallel batches fire one each)
    const callId = typeof data.call_id === "string" ? data.call_id : ""
    if (!callId) return
    set((s) => ({
      turns: putTurn(s.turns, sid, (t) => ({
        ...t,
        running: true,
        phase: "tool",
        tools: {
          ...t.tools,
          [callId]: {
            name: typeof data.name === "string" ? data.name : "tool",
            input: data.input,
            since: Date.now(),
          },
        },
      })),
    }))
  } else if (ev.type === "agent.tool" && sid) {
    // a finished tool mid-turn — clears its live entry; the row itself
    // renders in the transcript, no separate trace to feed
    const msg = data.message as AgentMessage | undefined
    const callId =
      typeof data.call_id === "string" && data.call_id
        ? data.call_id
        : (msg?.meta?.call_id ?? "")
    set((s) => ({
      turns: putTurn(s.turns, sid, (t) => {
        const tools = { ...t.tools }
        if (callId) delete tools[callId]
        return {
          ...t,
          running: true,
          tools,
          // back to dead air only when nothing else is visibly doing
          // work — leftover tools or live text keep their phase
          phase:
            Object.keys(tools).length === 0 && !t.stream && !t.thinking
              ? null
              : t.phase,
        }
      }),
    }))
    // a step boundary passed — queued steers may have been consumed
    syncQueue(sid, set)
  } else if (ev.type === "agent.tool_progress" && sid) {
    const callId = typeof data.call_id === "string" ? data.call_id : ""
    if (!callId) return
    set((s) => ({
      turns: putTurn(s.turns, sid, (t) => {
        const cur = t.tools[callId] ?? {
          name: typeof data.name === "string" ? data.name : "tool",
          since: Date.now(),
        }
        return {
          ...t,
          tools: {
            ...t.tools,
            [callId]: {
              ...cur,
              note: typeof data.note === "string" ? data.note : "",
            },
          },
        }
      }),
    }))
  } else if (ev.type === "agent.retry" && sid) {
    // transient stream failure (429/5xx/timeout) — the loop backs off
    // then retries the same pass. Every attempt starts clean
    // server-side (buf/think_buf reset), so drop the streamed
    // partials here too or the retried text concatenates onto the
    // dead tail and the reply doubles.
    set((s) => ({
      turns: putTurn(s.turns, sid, (t) => ({
        ...t,
        running: true,
        phase: "retry",
        stream: "",
        thinking: "",
        retry: {
          attempt: Number(data.attempt ?? 0),
          wait_secs: Number(data.wait_secs ?? 0),
          reason: String(data.reason ?? ""),
        },
      })),
    }))
  } else if (
    (ev.type === "agent.ask" || ev.type === "agent.permission") &&
    sid
  ) {
    const kind = ev.type === "agent.ask" ? "question" : "permission"
    const ask = toAsk(kind, data)
    set((s) => ({
      turns: putTurn(s.turns, sid, (t) => ({
        ...t,
        running: true,
        // the turn progressed past a backoff — the backoff is over
        retry: null,
        asks: mergeAsk(t.asks, ask),
      })),
    }))
  } else if (ev.type === "agent.message") {
    const row = data as unknown as AgentMessage
    // assistant rows also persist MID-turn (tool-call segments), so a
    // row can only sweep the live buffers it now renders — running,
    // tools, and asks belong to agent.turn_end, the loop's real
    // settle signal
    if (row.session_id && row.role === "assistant") {
      // buffered tokens must not land after the row won — the
      // persisted row already carries the full text
      pendingStream.delete(row.session_id)
      pendingThinking.delete(row.session_id)
      set((s) => ({
        turns: putTurn(s.turns, row.session_id, (t) => ({
          ...t,
          stream: "",
          thinking: "",
          // a persisted row means the loop is streaming again —
          // whatever backoff was showing is over
          retry: null,
        })),
      }))
      // a step boundary passed — queued steers may have been consumed
      syncQueue(row.session_id, set)
    } else if (
      row.session_id &&
      row.role === "user" &&
      typeof row.id === "number" &&
      !row.meta?.system_nudge &&
      !row.meta?.started_at
    ) {
      // a user row landing mid-turn is a queued steer the model has
      // not consumed — the chip renders until the queue refetch (or
      // turn_end) drops it. System nudges persist as user rows too
      // but are loop-internal, never queued steers; a row carrying
      // started_at is the read-stamp broadcast (the model just picked
      // it up), not a new steer
      set((s) => {
        const t = s.turns[row.session_id]
        if (!t?.running || t.queued.includes(row.id)) return s
        return {
          turns: putTurn(s.turns, row.session_id, (x) => ({
            ...x,
            queued: [...x.queued, row.id],
            steered: x.steered.includes(row.id)
              ? x.steered
              : [...x.steered, row.id],
          })),
        }
      })
    }
  } else if (ev.type === "agent.message_deleted" && sid) {
    // a queued steer was cancelled — the chat store removes the row,
    // here we just drop it from the pending-steer list
    const mid = Number((data as { id?: unknown }).id)
    if (!Number.isNaN(mid))
      set((s) => {
        const t = s.turns[sid]
        if (!t?.queued.includes(mid)) return s
        return {
          turns: putTurn(s.turns, sid, (x) => ({
            ...x,
            queued: x.queued.filter((q) => q !== mid),
          })),
        }
      })
  } else if (ev.type === "agent.ask_resolved") {
    // answered from another window, or auto-resolved by an 'always'
    // grant — sweep the card; a denial clears the session's siblings
    const d = data as { request_id?: string; approved?: boolean }
    const rid = String(d.request_id ?? "")
    set((s) => {
      const turns = { ...s.turns }
      for (const [k, t] of Object.entries(turns)) {
        if (!t.asks.some((a) => a.id === rid)) continue
        // sibling sweep semantics mirror AskRegistry.reject
        turns[k] = {
          ...t,
          asks: d.approved === false
            ? []
            : t.asks.filter((a) => a.id !== rid),
        }
      }
      return { turns }
    })
  } else if (ev.type === "agent.turn_end" && sid) {
    const prev = useAgent.getState().turns[sid]
    track("chat_turn_end", {
      duration_s: prev?.since
        ? Math.round((Date.now() - prev.since) / 1000)
        : undefined,
      tools: prev ? Object.keys(prev.tools).length : 0,
    })
    pendingStream.delete(sid)
    pendingThinking.delete(sid)
    set((s) => ({
      turns: putTurn(s.turns, sid, (t) => ({
        ...t,
        running: false,
        stream: "",
        thinking: "",
        asks: [],
        phase: null,
        tools: {},
        retry: null,
        queued: [],
      })),
    }))
  }
}
