/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Live-turn store — the runtime layer over chat history. Invariants
   under test: ws events route strictly by session_id (sessions never
   bleed), deltas/thinking accumulate into live buffers, asks from both
   event kinds normalize to one shape, the persisted assistant row ends
   the turn and sweeps stale asks, and answers hit the REST endpoint
   before dropping the card locally. */

import { beforeEach, describe, expect, it, vi } from "vitest"

let wsHandler: ((ev: { type: string; data: unknown }) => void) | null = null
vi.mock("@/lib/ws", () => ({
  subscribeWs: vi.fn((h: (ev: { type: string; data: unknown }) => void) => {
    wsHandler = h
    return () => {}
  }),
}))

const api = vi.hoisted(() => ({
  agentAsks: vi.fn(),
  agentRunning: vi.fn(),
  agentAnswerAsk: vi.fn(),
  agentQueue: vi.fn(),
}))
vi.mock("@/lib/api", () => ({ api }))

import { useAgent } from "./agent"
import type { AgentAsk } from "@/lib/api"

const ev = (type: string, data: unknown) => wsHandler?.({ type, data })

function reset() {
  useAgent.setState({ turns: {}, wsLive: false, asksSynced: false })
  wsHandler = null
  api.agentAsks.mockReset().mockResolvedValue({ asks: [] })
  api.agentRunning.mockReset().mockResolvedValue({ running: [] })
  api.agentAnswerAsk.mockReset().mockResolvedValue({ ok: true })
  api.agentQueue.mockReset().mockResolvedValue({ queued: [] })
}

beforeEach(reset)

const turn = (sid: string) => useAgent.getState().turns[sid]

describe("agent turn store", () => {
  it("init subscribes to ws once and syncs pending asks", async () => {
    api.agentAsks.mockResolvedValue({
      asks: [
        {
          id: "perm-1",
          kind: "permission",
          session_id: "s1",
          tool: "file_op",
          permission: "file.write",
        },
      ] satisfies (AgentAsk & { id: string })[],
    })
    await useAgent.getState().init()
    expect(wsHandler).not.toBeNull()
    expect(turn("s1").running).toBe(true)
    expect(turn("s1").asks).toEqual([
      expect.objectContaining({
        id: "perm-1",
        kind: "permission",
        tool: "file_op",
      }),
    ])
    await useAgent.getState().init()
    expect(api.agentAsks).toHaveBeenCalledTimes(1)
  })

  it("init marks server-running sessions so closed tabs keep their spinner", async () => {
    api.agentRunning.mockResolvedValue({ running: ["s9", ""] })
    await useAgent.getState().init()
    expect(turn("s9").running).toBe(true)
    expect(useAgent.getState().turns[""]).toBeUndefined()
    // and turn_end still settles a server-seeded turn
    ev("agent.turn_end", { session_id: "s9" })
    expect(turn("s9").running).toBe(false)
  })

  it("ask sync is best-effort — a failed fetch leaves the store alive", async () => {
    api.agentAsks.mockRejectedValue(new Error("down"))
    await useAgent.getState().init()
    expect(useAgent.getState().wsLive).toBe(true)
    expect(turn("s1")).toBeUndefined()
  })

  it("skips REST asks without a session — nothing to route them to", async () => {
    api.agentAsks.mockResolvedValue({
      asks: [{ id: "a1", kind: "question", question: "orphan?" }],
    })
    await useAgent.getState().init()
    expect(useAgent.getState().turns).toEqual({})
  })

  it("agent.delta accumulates the stream and marks the turn running", async () => {
    await useAgent.getState().init()
    ev("agent.delta", { session_id: "s1", text: "Hello" })
    ev("agent.delta", { session_id: "s1", text: " world" })
    await Promise.resolve() // deltas coalesce — one flush per microtask
    expect(turn("s1")).toEqual(
      expect.objectContaining({ running: true, stream: "Hello world" })
    )
  })

  it("agent.thinking accumulates reasoning separately from the stream", async () => {
    await useAgent.getState().init()
    ev("agent.delta", { session_id: "s1", text: "answer" })
    ev("agent.thinking", { session_id: "s1", text: "let me " })
    ev("agent.thinking", { session_id: "s1", text: "think" })
    await Promise.resolve()
    expect(turn("s1").thinking).toBe("let me think")
    expect(turn("s1").stream).toBe("answer")
  })

  it("agent.tool keeps the turn running", async () => {
    await useAgent.getState().init()
    ev("agent.tool", { session_id: "s1", name: "file_op", message: {} })
    ev("agent.tool", { session_id: "s1", name: "db_query", message: {} })
    expect(turn("s1").running).toBe(true)
  })

  it("agent.tool_start marks one call live and phases the turn 'tool'", async () => {
    await useAgent.getState().init()
    ev("agent.tool_start", {
      session_id: "s1",
      call_id: "c1",
      name: "terminal_op",
      input: { action: "run", payload: "ls" },
    })
    const t = turn("s1")
    expect(t.running).toBe(true)
    expect(t.phase).toBe("tool")
    expect(t.tools.c1).toEqual(
      expect.objectContaining({
        name: "terminal_op",
        input: { action: "run", payload: "ls" },
      })
    )
    expect(typeof t.tools.c1.since).toBe("number")
  })

  it("agent.tool clears the live call; phase drops once idle", async () => {
    await useAgent.getState().init()
    ev("agent.tool_start", { session_id: "s1", call_id: "c1", name: "a" })
    ev("agent.tool_start", { session_id: "s1", call_id: "c2", name: "b" })
    // the first of a parallel batch finishing keeps 'tool' phase
    ev("agent.tool", { session_id: "s1", call_id: "c1", message: {} })
    expect(turn("s1").tools.c1).toBeUndefined()
    expect(turn("s1").tools.c2).toBeTruthy()
    expect(turn("s1").phase).toBe("tool")
    // the last tool clearing with no live text returns to dead air
    ev("agent.tool", { session_id: "s1", call_id: "c2", message: {} })
    expect(turn("s1").tools).toEqual({})
    expect(turn("s1").phase).toBeNull()
    expect(turn("s1").running).toBe(true)
  })

  it("agent.tool falls back to the row's meta.call_id", async () => {
    await useAgent.getState().init()
    ev("agent.tool_start", { session_id: "s1", call_id: "c9", name: "a" })
    ev("agent.tool", {
      session_id: "s1",
      message: { meta: { call_id: "c9" } },
    })
    expect(turn("s1").tools).toEqual({})
  })

  it("agent.tool_progress attaches a note to the live call", async () => {
    await useAgent.getState().init()
    ev("agent.tool_start", { session_id: "s1", call_id: "c1", name: "a" })
    ev("agent.tool_progress", {
      session_id: "s1",
      call_id: "c1",
      name: "a",
      note: "downloading 40%",
    })
    expect(turn("s1").tools.c1.note).toBe("downloading 40%")
    // a progress event for an unknown call creates the entry
    ev("agent.tool_progress", {
      session_id: "s1",
      call_id: "cX",
      name: "b",
      note: "n",
    })
    expect(turn("s1").tools.cX).toEqual(
      expect.objectContaining({ name: "b", note: "n" })
    )
  })

  it("agent.retry phases the turn and later progress clears it", async () => {
    await useAgent.getState().init()
    ev("agent.retry", {
      session_id: "s1",
      attempt: 2,
      wait_secs: 12,
      reason: "429 rate limited",
    })
    expect(turn("s1").phase).toBe("retry")
    expect(turn("s1").retry).toEqual({
      attempt: 2,
      wait_secs: 12,
      reason: "429 rate limited",
    })
    // an ask arriving means the turn progressed past the backoff
    ev("agent.ask", { session_id: "s1", request_id: "q-1", question: "?" })
    expect(turn("s1").retry).toBeNull()
  })

  it("a user row mid-turn lands in queued; message_deleted drops it", async () => {
    await useAgent.getState().init()
    ev("agent.delta", { session_id: "s1", text: "x" })
    await Promise.resolve()
    ev("agent.message", {
      session_id: "s1",
      role: "user",
      id: 41,
      content: "steer",
    })
    expect(turn("s1").queued).toEqual([41])
    // deduped — the ws broadcast and REST merge can both deliver it
    ev("agent.message", {
      session_id: "s1",
      role: "user",
      id: 41,
      content: "steer",
    })
    expect(turn("s1").queued).toEqual([41])
    ev("agent.message_deleted", { session_id: "s1", id: 41 })
    expect(turn("s1").queued).toEqual([])
  })

  it("a user row on an idle session is not a queued steer", async () => {
    await useAgent.getState().init()
    ev("agent.message", {
      session_id: "s2",
      role: "user",
      id: 7,
      content: "hi",
    })
    expect(turn("s2")).toBeUndefined()
  })

  it("system-nudge user rows never land in queued", async () => {
    await useAgent.getState().init()
    ev("agent.delta", { session_id: "s1", text: "x" })
    await Promise.resolve()
    ev("agent.message", {
      session_id: "s1",
      role: "user",
      id: 9,
      content: "(system nudge) your last reply was empty",
      meta: { system_nudge: true },
    })
    expect(turn("s1").queued).toEqual([])
  })

  it("the read-stamp broadcast (started_at) is not a new steer", async () => {
    /* when a turn picks a queued row up the loop re-broadcasts it
     * with meta.started_at — while that turn runs it must NOT go back
     * into the queued mirror or the bubble hides again mid-chat */
    await useAgent.getState().init()
    ev("agent.delta", { session_id: "s1", text: "x" })
    await Promise.resolve()
    ev("agent.message", {
      session_id: "s1",
      role: "user",
      id: 12,
      content: "read now",
      meta: { queued: true, started_at: "2026-11-02 13:00:40" },
    })
    expect(turn("s1").queued).toEqual([])
  })

  it("a reconnect (second ws.open) replays server truth and settles stale turns", async () => {
    /* events dropped during a ws gap: a turn_end missed there would
     * spin the running indicator forever, and the queue mirror goes
     * stale. The FIRST open is boot (nothing missed) — the second
     * re-syncs from REST: running sessions, asks, and every queue */
    await useAgent.getState().init()
    ev("agent.delta", { session_id: "s1", text: "partial" })
    await Promise.resolve()
    expect(turn("s1").running).toBe(true)
    api.agentRunning.mockClear()
    api.agentQueue.mockClear()
    api.agentRunning.mockResolvedValue({ running: [] })
    api.agentQueue.mockResolvedValue({ queued: [] })
    ev("ws.open", null) // boot
    expect(api.agentRunning).not.toHaveBeenCalled()
    ev("ws.open", null) // reconnect
    await vi.waitFor(() =>
      expect(api.agentRunning).toHaveBeenCalled())
    await vi.waitFor(() => {
      expect(turn("s1").running).toBe(false)
      expect(turn("s1").stream).toBe("")
    })
    expect(api.agentQueue).toHaveBeenCalledWith("s1")
  })

  it("a reconnect re-marks sessions the server still reports running", async () => {
    await useAgent.getState().init()
    api.agentRunning.mockResolvedValue({ running: ["s9"] })
    ev("ws.open", null)
    ev("ws.open", null)
    await vi.waitFor(() => expect(turn("s9").running).toBe(true))
  })

  it("assistant rows refetch the queue to drop consumed steers", async () => {
    await useAgent.getState().init()
    ev("agent.delta", { session_id: "s1", text: "x" })
    await Promise.resolve()
    ev("agent.message", { session_id: "s1", role: "user", id: 5, content: "s" })
    expect(turn("s1").queued).toEqual([5])
    api.agentQueue.mockResolvedValue({ queued: [] })
    ev("agent.message", {
      session_id: "s1",
      role: "assistant",
      content: "next step",
    })
    await vi.waitFor(() => expect(turn("s1").queued).toEqual([]))
    expect(api.agentQueue).toHaveBeenCalledWith("s1")
  })

  it("agent.turn_end sweeps tools, retry, phase and queued", async () => {
    await useAgent.getState().init()
    ev("agent.tool_start", { session_id: "s1", call_id: "c1", name: "a" })
    ev("agent.retry", { session_id: "s1", attempt: 1, wait_secs: 2, reason: "x" })
    ev("agent.message", { session_id: "s1", role: "user", id: 3, content: "s" })
    ev("agent.turn_end", { session_id: "s1" })
    const t = turn("s1")
    expect(t.running).toBe(false)
    expect(t.phase).toBeNull()
    expect(t.tools).toEqual({})
    expect(t.retry).toBeNull()
    expect(t.queued).toEqual([])
  })

  it("agent.ask lands as a question ask", async () => {
    await useAgent.getState().init()
    ev("agent.ask", {
      session_id: "s1",
      request_id: "q-7",
      question: "which file?",
      options: ["a.py", "b.py"],
    })
    expect(turn("s1").asks).toEqual([
      {
        id: "q-7",
        kind: "question",
        session_id: "s1",
        question: "which file?",
        options: ["a.py", "b.py"],
      },
    ])
  })

  it("agent.permission lands as a permission ask", async () => {
    await useAgent.getState().init()
    ev("agent.permission", {
      session_id: "s1",
      request_id: "perm-9",
      tool: "terminal_op",
      args: { cmd: "rm x" },
      permission: "terminal.run",
      patterns: ["rm *"],
      reason: "destructive",
    })
    expect(turn("s1").asks).toEqual([
      expect.objectContaining({
        id: "perm-9",
        kind: "permission",
        tool: "terminal_op",
        reason: "destructive",
      }),
    ])
  })

  it("repeat ask events dedupe by request id", async () => {
    await useAgent.getState().init()
    const p = { session_id: "s1", request_id: "q-1", question: "?" }
    ev("agent.ask", p)
    ev("agent.ask", p)
    expect(turn("s1").asks).toHaveLength(1)
  })

  it("sessions stay isolated — deltas for s1 never touch s2", async () => {
    await useAgent.getState().init()
    ev("agent.delta", { session_id: "s1", text: "one" })
    ev("agent.delta", { session_id: "s2", text: "two" })
    await Promise.resolve()
    expect(turn("s1").stream).toBe("one")
    expect(turn("s2").stream).toBe("two")
  })

  it("an assistant row sweeps live buffers but mid-turn state survives", async () => {
    await useAgent.getState().init()
    ev("agent.delta", { session_id: "s1", text: "partial" })
    ev("agent.thinking", { session_id: "s1", text: "hmm" })
    ev("agent.ask", { session_id: "s1", request_id: "q-1", question: "?" })
    ev("agent.message", {
      session_id: "s1",
      role: "assistant",
      content: "partial done",
    })
    const t = turn("s1")
    // a tool-call segment row lands mid-turn — running/asks stay until
    // agent.turn_end; only the buffers the row now renders clear
    expect(t.running).toBe(true)
    expect(t.stream).toBe("")
    expect(t.thinking).toBe("")
    expect(t.asks).toHaveLength(1)
    // deltas buffered pre-finalize must not re-land after the row won
    await Promise.resolve()
    expect(turn("s1").stream).toBe("")
    expect(turn("s1").thinking).toBe("")
  })

  it("agent.ask_resolved sweeps cards answered elsewhere", async () => {
    await useAgent.getState().init()
    ev("agent.ask", { session_id: "s1", request_id: "q-1", question: "?" })
    ev("agent.ask", { session_id: "s1", request_id: "q-2", question: "?" })
    // approval removes only that card
    ev("agent.ask_resolved", { request_id: "q-1", approved: true })
    expect(turn("s1").asks.map((a) => a.id)).toEqual(["q-2"])
    // a denial sweeps the session's siblings (AskRegistry.reject)
    ev("agent.ask_resolved", { request_id: "q-2", approved: false })
    expect(turn("s1").asks).toEqual([])
  })

  it("agent.turn_end settles the turn and clears live buffers", async () => {
    await useAgent.getState().init()
    ev("agent.delta", { session_id: "s1", text: "partial" })
    ev("agent.tool", {
      session_id: "s1",
      name: "canvas_read",
      message: {},
    })
    ev("agent.turn_end", { session_id: "s1" })
    const t = turn("s1")
    expect(t.running).toBe(false)
    expect(t.stream).toBe("")
    expect(t.thinking).toBe("")
    expect(t.asks).toEqual([])
  })

  it("user and tool rows do not end the turn", async () => {
    await useAgent.getState().init()
    ev("agent.delta", { session_id: "s1", text: "x" })
    ev("agent.message", { session_id: "s1", role: "user", content: "hi" })
    ev("agent.message", { session_id: "s1", role: "tool", content: "{}" })
    await Promise.resolve()
    expect(turn("s1").running).toBe(true)
    expect(turn("s1").stream).toBe("x")
  })

  it("events without a session_id are ignored", async () => {
    await useAgent.getState().init()
    ev("agent.delta", { text: "floating" })
    ev("agent.ask", { request_id: "q-x" })
    expect(useAgent.getState().turns).toEqual({})
  })

  it("answer posts to the asks endpoint then drops the card", async () => {
    await useAgent.getState().init()
    ev("agent.permission", {
      session_id: "s1",
      request_id: "perm-1",
      tool: "file_op",
    })
    await useAgent
      .getState()
      .answer("perm-1", { approved: true, always: true })
    expect(api.agentAnswerAsk).toHaveBeenCalledWith("perm-1", {
      approved: true,
      always: true,
    })
    expect(turn("s1").asks).toEqual([])
  })

  it("a deny sweeps the session's sibling asks — mirrors backend reject()", async () => {
    await useAgent.getState().init()
    ev("agent.ask", { session_id: "s1", request_id: "q-1", question: "?" })
    ev("agent.ask", { session_id: "s1", request_id: "q-2", question: "?" })
    ev("agent.ask", { session_id: "s2", request_id: "q-3", question: "?" })
    await useAgent.getState().answer("q-1", { approved: false })
    expect(turn("s1").asks).toEqual([])
    expect(turn("s2").asks).toHaveLength(1)
  })

  it("answer failures leave the ask in place", async () => {
    await useAgent.getState().init()
    ev("agent.ask", { session_id: "s1", request_id: "q-1", question: "?" })
    api.agentAnswerAsk.mockRejectedValue(new Error("already answered"))
    await expect(
      useAgent.getState().answer("q-1", { answer: "a.py" })
    ).rejects.toThrow("already answered")
    expect(turn("s1").asks).toHaveLength(1)
  })

  it("clearTurn removes the session's runtime state", async () => {
    await useAgent.getState().init()
    ev("agent.delta", { session_id: "s1", text: "x" })
    useAgent.getState().clearTurn("s1")
    expect(turn("s1")).toBeUndefined()
  })
})
