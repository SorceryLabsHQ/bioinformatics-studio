/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Chat store — the multi-tab foundation. Invariants under test:
   sessions are fully isolated, message ordering is by row id (not
   arrival order), send passes armed context (mode/model/mentions) to
   the backend verbatim, and ws broadcasts merge without dupes. */

import { beforeEach, describe, expect, it, vi } from "vitest"

let wsHandler: ((ev: { type: string; data: unknown }) => void) | null = null
vi.mock("@/lib/ws", () => ({
  subscribeWs: vi.fn((h: (ev: { type: string; data: unknown }) => void) => {
    wsHandler = h
    return () => {}
  }),
}))

const api = vi.hoisted(() => ({
  agentSessions: vi.fn(),
  agentFlags: vi.fn(),
  agentModels: vi.fn(),
  agentCreateSession: vi.fn(),
  agentSession: vi.fn(),
  agentPatchSession: vi.fn(),
  agentForkSession: vi.fn(),
  agentDeleteSession: vi.fn(),
  agentSend: vi.fn(),
  agentPatchFlags: vi.fn(),
  getSetting: vi.fn(),
  setSetting: vi.fn(),
}))
vi.mock("@/lib/api", () => ({ api }))

import { useChat } from "./chat"
import type { AgentMessage, AgentSession } from "@/lib/api"

let seq = 0
const mkSession = (over: Partial<AgentSession> = {}): AgentSession => ({
  id: `s${++seq}`,
  title: null,
  model: null,
  created_at: "2025-01-01",
  message_count: 0,
  ...over,
})
const mkMsg = (over: Partial<AgentMessage>): AgentMessage => ({
  id: over.id ?? ++seq * 100,
  session_id: "s?",
  role: "user",
  content: "",
  tool_calls: null,
  meta: null,
  created_at: "2025-01-01",
  ...over,
})

function reset() {
  useChat.setState({
    chats: {},
    order: [],
    active: null,
    flags: {
      permission_mode: "adept",
      db_queries_enabled: true,
      compaction_enabled: true,
      memory_enabled: true,
    },
    models: [],
    hosted: [],
    wsLive: false,
  })
  wsHandler = null
  vi.clearAllMocks()
  api.getSetting.mockResolvedValue({ key: "agent.model", scope: "user", value: null })
  api.setSetting.mockResolvedValue({})
}

beforeEach(reset)

describe("init", () => {
  it("loads sessions, flags, models; creates a first chat when empty", async () => {
    api.agentSessions.mockResolvedValue({ sessions: [] })
    api.agentFlags.mockResolvedValue({ permission_mode: "scribe" })
    api.agentModels.mockResolvedValue({
      models: ["m1", { name: "m2", provider: "zai", context_length: 131072 }],
      hosted: [{ name: "glm-5.3-flash", provider: "sorcery" }],
    })
    api.agentCreateSession.mockResolvedValue(mkSession({ id: "fresh" }))
    api.agentSession.mockResolvedValue({ session: mkSession(), messages: [] })

    await useChat.getState().init()
    const s = useChat.getState()
    expect(api.agentCreateSession).toHaveBeenCalledOnce()
    expect(s.order).toEqual(["fresh"])
    expect(s.active).toBe("fresh")
    expect(s.flags.permission_mode).toBe("scribe")
    // mixed wire shapes normalize to AgentModelInfo rows
    expect(s.models).toEqual([
      { name: "m1" },
      { name: "m2", provider: "zai", context_length: 131072 },
    ])
    expect(s.hosted).toEqual([
      { name: "glm-5.3-flash", provider: "sorcery" },
    ])
    expect(s.wsLive).toBe(true)
  })

  it("restores existing sessions without creating one", async () => {
    const a = mkSession({ id: "a" })
    const b = mkSession({ id: "b" })
    api.agentSessions.mockResolvedValue({ sessions: [a, b] })
    api.agentFlags.mockResolvedValue({})
    api.agentModels.mockResolvedValue({ models: [] })
    api.agentSession.mockImplementation(async (id) => ({
      session: id === "a" ? a : b,
      messages: [],
    }))
    await useChat.getState().init()
    const s = useChat.getState()
    expect(s.order).toEqual(["a", "b"])
    expect(api.agentCreateSession).not.toHaveBeenCalled()
    // first chat auto-activated + its messages fetched
    expect(s.chats["a"].loaded).toBe(true)
    expect(s.chats["b"].loaded).toBe(false)
  })

  it("restores the session that was active before a refresh", async () => {
    const a = mkSession({ id: "a" })
    const b = mkSession({ id: "b" })
    api.agentSessions.mockResolvedValue({ sessions: [a, b] })
    api.agentFlags.mockResolvedValue({})
    api.agentModels.mockResolvedValue({ models: [] })
    api.getSetting.mockImplementation(async (key) =>
      key === "agent.active_chat"
        ? { key, scope: "user", value: "b" }
        : { key, scope: "user", value: null }
    )
    api.agentSession.mockImplementation(async (id) => ({
      session: { a, b }[id as "a" | "b"],
      messages: [],
    }))
    await useChat.getState().init()
    const s = useChat.getState()
    expect(s.active).toBe("b")
    expect(s.chats["b"].loaded).toBe(true)
    expect(s.chats["a"].loaded).toBe(false)
  })

  it("a stale remembered session falls back to the first tab", async () => {
    const a = mkSession({ id: "a" })
    const b = mkSession({ id: "b" })
    api.agentSessions.mockResolvedValue({ sessions: [a, b] })
    api.agentFlags.mockResolvedValue({})
    api.agentModels.mockResolvedValue({ models: [] })
    // archived/deleted since the last write — can't be restored
    api.getSetting.mockImplementation(async (key) =>
      key === "agent.active_chat"
        ? { key, scope: "user", value: "gone" }
        : { key, scope: "user", value: null }
    )
    api.agentSession.mockImplementation(async (id) => ({
      session: { a, b }[id as "a" | "b"],
      messages: [],
    }))
    await useChat.getState().init()
    expect(useChat.getState().active).toBe("a")
  })

  it("persists the focused session for the next refresh", async () => {
    vi.useFakeTimers()
    try {
      const a = mkSession({ id: "a" })
      const b = mkSession({ id: "b" })
      api.agentSessions.mockResolvedValue({ sessions: [a, b] })
      api.agentFlags.mockResolvedValue({})
      api.agentModels.mockResolvedValue({ models: [] })
      api.agentSession.mockImplementation(async (id) => ({
        session: { a, b }[id as "a" | "b"],
        messages: [],
      }))
      await useChat.getState().init()
      api.setSetting.mockClear()
      await useChat.getState().activate("b")
      await vi.advanceTimersByTimeAsync(600)
      expect(api.setSetting).toHaveBeenCalledWith(
        "agent.active_chat", "b", "user")
    } finally {
      vi.useRealTimers()
    }
  })
})

describe("newChat races", () => {
  it("concurrent newChat calls share one session — no duplicate tabs", async () => {
    // the Ctrl+L-in-notebook bug: each press saw active=null while the
    // first POST was still in flight → N sessions for N presses
    let resolveCreate: ((s: AgentSession) => void) | null = null
    api.agentCreateSession.mockImplementation(
      () =>
        new Promise<AgentSession>((res) => {
          resolveCreate = res
        })
    )
    const p1 = useChat.getState().newChat()
    const p2 = useChat.getState().newChat()
    const p3 = useChat.getState().newChat()
    resolveCreate!(mkSession({ id: "one" }))
    const ids = await Promise.all([p1, p2, p3])
    expect(ids).toEqual(["one", "one", "one"])
    expect(api.agentCreateSession).toHaveBeenCalledOnce()
    expect(useChat.getState().order).toEqual(["one"])
  })

  it("concurrent init on an empty store creates exactly one chat", async () => {
    api.agentSessions.mockResolvedValue({ sessions: [] })
    api.agentFlags.mockResolvedValue({})
    api.agentModels.mockResolvedValue({ models: [] })
    api.agentCreateSession.mockResolvedValue(mkSession({ id: "solo" }))
    await Promise.all([useChat.getState().init(), useChat.getState().init()])
    expect(api.agentCreateSession).toHaveBeenCalledOnce()
    expect(useChat.getState().order).toEqual(["solo"])
  })
})

describe("refreshModels", () => {
  it("re-probes the catalog — a daemon started post-init appears", async () => {
    api.agentSessions.mockResolvedValue({ sessions: [] })
    api.agentFlags.mockResolvedValue({})
    api.agentModels.mockResolvedValue({ models: [] })
    api.agentCreateSession.mockResolvedValue(mkSession({ id: "c" }))
    api.agentSession.mockResolvedValue({ session: mkSession(), messages: [] })
    await useChat.getState().init()
    expect(useChat.getState().models).toEqual([])

    // ollama comes up after init — the picker's open-refetch picks it up
    api.agentModels.mockResolvedValue({
      models: [{ name: "qwen3.5:0.8b", provider: "ollama", free: true }],
      hosted: [],
    })
    await useChat.getState().refreshModels()
    expect(useChat.getState().models).toEqual([
      { name: "qwen3.5:0.8b", provider: "ollama", free: true },
    ])
  })

  it("a failed probe keeps the previous list", async () => {
    api.agentModels.mockResolvedValue({
      models: [{ name: "m1", provider: "ollama", free: true }],
    })
    await useChat.getState().refreshModels()
    api.agentModels.mockRejectedValue(new Error("down"))
    await useChat.getState().refreshModels()
    expect(useChat.getState().models[0].name).toBe("m1")
  })
})

describe("isolation", () => {
  async function twoChats() {
    const a = mkSession({ id: "a" })
    const b = mkSession({ id: "b" })
    api.agentSessions.mockResolvedValue({ sessions: [a, b] })
    api.agentFlags.mockResolvedValue({})
    api.agentModels.mockResolvedValue({ models: [] })
    api.agentSession.mockImplementation(async (id) => ({
      session: { a, b }[id as "a" | "b"],
      messages: [],
    }))
    await useChat.getState().init()
    return { a, b }
  }

  it("sending in one chat never touches the other", async () => {
    await twoChats()
    api.agentSend.mockResolvedValue({
      session_id: "a",
      user: mkMsg({ id: 1, session_id: "a", role: "user", content: "hi" }),
      accepted: true,
    })
    await useChat.getState().send("a", "hi")
    let s = useChat.getState()
    expect(s.chats["a"].messages).toHaveLength(1)
    expect(s.chats["b"].messages).toHaveLength(0)
    // the assistant row arrives over ws — still routes only to "a"
    wsHandler?.({
      type: "agent.message",
      data: mkMsg({ id: 2, session_id: "a", role: "assistant" }),
    })
    s = useChat.getState()
    expect(s.chats["a"].messages).toHaveLength(2)
    expect(s.chats["b"].messages).toHaveLength(0)
  })

  it("a queued:true send marks the bubble as a queued steer immediately", async () => {
    /* the turn's first event can be seconds out on a thinking model —
     * without this the bubble looked accepted-but-ignored (the
     * 'took two inputs' screenshot: user resent, two bubbles, two
     * near-identical replies) */
    const { useAgent } = await import("@/stores/agent")
    await twoChats()
    api.agentSend.mockResolvedValue({
      session_id: "a",
      user: mkMsg({ id: 5, session_id: "a", role: "user", content: "also" }),
      accepted: true,
      queued: true,
    })
    await useChat.getState().send("a", "also")
    expect(useAgent.getState().turns["a"].queued).toEqual([5])
  })

  it("a non-queued send leaves the queued list alone", async () => {
    const { useAgent } = await import("@/stores/agent")
    useAgent.getState().clearTurn("a")
    await twoChats()
    api.agentSend.mockResolvedValue({
      session_id: "a",
      user: mkMsg({ id: 5, session_id: "a", role: "user", content: "go" }),
      accepted: true,
    })
    await useChat.getState().send("a", "go")
    expect(useAgent.getState().turns["a"]?.queued ?? []).toEqual([])
  })

  it("ws rows route to their own session only", async () => {
    await twoChats()
    wsHandler?.({
      type: "agent.message",
      data: mkMsg({ id: 9, session_id: "a", content: "live" }),
    })
    expect(useChat.getState().chats["a"].messages).toHaveLength(1)
    expect(useChat.getState().chats["b"].messages).toHaveLength(0)
  })

  it("agent.tool rows merge live like agent.message", async () => {
    await twoChats()
    // _persist_tool publishes {session_id, message, name} — the row
    // inside is a normal message row and merges identically
    wsHandler?.({
      type: "agent.tool",
      data: {
        session_id: "a",
        name: "file_op",
        message: mkMsg({
          id: 9,
          session_id: "a",
          role: "tool",
          content: '{"ok":true}',
        }),
      },
    })
    expect(useChat.getState().chats["a"].messages.map((m) => m.role)).toEqual([
      "tool",
    ])
    expect(useChat.getState().chats["b"].messages).toHaveLength(0)
  })

  it("a reconnect (second ws.open) refetches loaded chats' rows", async () => {
    /* rows missed during a ws gap never re-broadcast — REST replay
     * is the only catch-up. First open is boot (nothing missed);
     * the second refetches every LOADED chat and merges by id */
    await twoChats()
    api.agentSession.mockImplementation(async (id) => ({
      session: { a: mkSession({ id: "a" }), b: mkSession({ id: "b" }) }[
        id as "a" | "b"
      ],
      messages:
        id === "a"
          ? [mkMsg({ id: 20, session_id: "a", role: "assistant",
                     content: "missed in the gap" })]
          : [],
    }))
    wsHandler?.({ type: "ws.open", data: null }) // boot
    expect(useChat.getState().chats["a"].messages).toHaveLength(0)
    wsHandler?.({ type: "ws.open", data: null }) // reconnect
    await vi.waitFor(() =>
      expect(useChat.getState().chats["a"].messages).toHaveLength(1))
    expect(useChat.getState().chats["a"].messages[0].content).toBe(
      "missed in the gap")
  })

  it("drafts are per-chat", async () => {
    await twoChats()
    useChat.getState().setDraft("a", "draft-a")
    useChat.getState().setDraft("b", "draft-b")
    const s = useChat.getState()
    expect(s.chats["a"].draft).toBe("draft-a")
    expect(s.chats["b"].draft).toBe("draft-b")
  })
})

describe("send context — what the backend receives", () => {
  it("passes mode flag + chat model + mentions verbatim", async () => {
    const sess = mkSession({ id: "a", model: "qwen3.5:0.8b" })
    api.agentSessions.mockResolvedValue({ sessions: [sess] })
    api.agentFlags.mockResolvedValue({ permission_mode: "archmage" })
    api.agentModels.mockResolvedValue({ models: [] })
    api.agentSession.mockResolvedValue({ session: sess, messages: [] })
    await useChat.getState().init()

    api.agentSend.mockResolvedValue({
      session_id: "a",
      user: mkMsg({ id: 1, session_id: "a" }),
      assistant: mkMsg({ id: 2, session_id: "a" }),
    })
    const mentions = [
      { type: "file" as const, id: "reads.fastq", label: "reads.fastq" },
    ]
    await useChat
      .getState()
      .send("a", "run qc", { mentions, skills: ["qc"] })

    const [, text, meta] = api.agentSend.mock.calls[0]
    expect(text).toBe("run qc")
    expect(meta.mode).toBe("archmage")
    expect(meta.model).toBe("qwen3.5:0.8b")
    expect(meta.mentions).toEqual(mentions)
    expect(meta.skills).toEqual(["qc"])
  })

  it("appends response rows and clears draft", async () => {
    const sess = mkSession({ id: "a" })
    api.agentSessions.mockResolvedValue({ sessions: [sess] })
    api.agentFlags.mockResolvedValue({})
    api.agentModels.mockResolvedValue({ models: [] })
    api.agentSession.mockResolvedValue({ session: sess, messages: [] })
    await useChat.getState().init()
    useChat.getState().setDraft("a", "hello")
    api.agentSend.mockResolvedValue({
      session_id: "a",
      user: mkMsg({ id: 1, session_id: "a", content: "hello" }),
      accepted: true,
    })
    api.agentPatchSession.mockResolvedValue({ ...sess, title: "hello" })
    await useChat.getState().send("a", "hello")
    const c = useChat.getState().chats["a"]
    // async contract: the response carries the user row only; the
    // assistant row lands later via the ws broadcast
    expect(c.messages.map((m) => m.role)).toEqual(["user"])
    wsHandler?.({
      type: "agent.message",
      data: mkMsg({ id: 2, session_id: "a", role: "assistant" }),
    })
    expect(useChat.getState().chats["a"].messages.map((m) => m.role)).toEqual([
      "user",
      "assistant",
    ])
    expect(c.draft).toBe("")
    expect(c.sending).toBe(false)
    // untitled chat gets titled from the first message
    expect(api.agentPatchSession).toHaveBeenCalledWith("a", {
      title: "hello", title_auto: true,
    })
  })

  it("dedupes ws broadcast against the REST response", async () => {
    const sess = mkSession({ id: "a" })
    api.agentSessions.mockResolvedValue({ sessions: [sess] })
    api.agentFlags.mockResolvedValue({})
    api.agentModels.mockResolvedValue({ models: [] })
    api.agentSession.mockResolvedValue({ session: sess, messages: [] })
    await useChat.getState().init()
    const user = mkMsg({ id: 1, session_id: "a" })
    const reply = mkMsg({ id: 2, session_id: "a", role: "assistant" })
    // ws lands BEFORE the REST response resolves — order must not matter
    api.agentSend.mockImplementation(async () => {
      wsHandler?.({ type: "agent.message", data: user })
      wsHandler?.({ type: "agent.message", data: reply })
      return { session_id: "a", user, accepted: true }
    })
    api.agentPatchSession.mockResolvedValue(sess)
    await useChat.getState().send("a", "hi")
    expect(useChat.getState().chats["a"].messages.map((m) => m.id)).toEqual([1, 2])
  })

  it("send failure restores sending + sets error, keeps draft usable", async () => {
    const sess = mkSession({ id: "a" })
    api.agentSessions.mockResolvedValue({ sessions: [sess] })
    api.agentFlags.mockResolvedValue({})
    api.agentModels.mockResolvedValue({ models: [] })
    api.agentSession.mockResolvedValue({ session: sess, messages: [] })
    await useChat.getState().init()
    api.agentSend.mockRejectedValue(new Error("net down"))
    await useChat.getState().send("a", "hi")
    const c = useChat.getState().chats["a"]
    expect(c.sending).toBe(false)
    expect(c.error).toBe("net down")
  })
})

describe("tabs", () => {
  it("close archives the session and activates a neighbor", async () => {
    const a = mkSession({ id: "a" })
    const b = mkSession({ id: "b" })
    const c = mkSession({ id: "c" })
    api.agentSessions.mockResolvedValue({ sessions: [a, b, c] })
    api.agentFlags.mockResolvedValue({})
    api.agentModels.mockResolvedValue({ models: [] })
    api.agentSession.mockImplementation(async (id) => ({
      session: { a, b, c }[id as "a" | "b" | "c"],
      messages: [],
    }))
    api.agentPatchSession.mockImplementation(async (id, patch) => ({
      ...{ a, b, c }[id as "a" | "b" | "c"],
      ...patch,
      archived: patch.archived ? 1 : 0,
    }))
    await useChat.getState().init()
    await useChat.getState().activate("c")

    await useChat.getState().closeChat("c")
    const s = useChat.getState()
    // archive — the chat survives, just not as a tab
    expect(api.agentPatchSession).toHaveBeenCalledWith("c", {
      archived: true,
    })
    expect(api.agentDeleteSession).not.toHaveBeenCalled()
    expect(s.order).toEqual(["a", "b"])
    expect(s.active).toBe("b") // neighbor left of the closed tab
    expect(s.chats["c"].session.archived).toBe(1)
  })

  it("close still drops the tab when the archive PATCH fails", async () => {
    // router:* sessions whose ids carry '/' 404'd on the PATCH route —
    // the thrown error ran before the local drop, so the tab could
    // never be closed. Archive is best-effort; the tab always dies.
    const a = mkSession({ id: "a" })
    const r = mkSession({ id: "router:abc123:n_x" })
    api.agentSessions.mockResolvedValue({ sessions: [a, r] })
    api.agentFlags.mockResolvedValue({})
    api.agentModels.mockResolvedValue({ models: [] })
    api.agentSession.mockResolvedValue({ session: a, messages: [] })
    api.agentPatchSession.mockRejectedValue(new Error("HTTP 404"))
    await useChat.getState().init()

    await useChat.getState().closeChat("router:abc123:n_x")
    const s = useChat.getState()
    expect(api.agentPatchSession).toHaveBeenCalledWith(
      "router:abc123:n_x",
      { archived: true }
    )
    expect(s.order).toEqual(["a"])
    expect(s.active).toBe("a")
  })

  it("delete drops the tab even when the session is already gone", async () => {
    const a = mkSession({ id: "a" })
    const b = mkSession({ id: "b" })
    api.agentSessions.mockResolvedValue({ sessions: [a, b] })
    api.agentFlags.mockResolvedValue({})
    api.agentModels.mockResolvedValue({ models: [] })
    api.agentSession.mockResolvedValue({ session: a, messages: [] })
    api.agentDeleteSession.mockRejectedValue(new Error("HTTP 404"))
    await useChat.getState().init()

    await expect(useChat.getState().deleteChat("b")).rejects.toThrow(
      "HTTP 404"
    )
    const s = useChat.getState()
    expect(s.order).toEqual(["a"])
    expect(s.chats["b"]).toBeUndefined()
  })

  it("delete destroys the session — the real destructive op", async () => {
    const a = mkSession({ id: "a" })
    const b = mkSession({ id: "b" })
    api.agentSessions.mockResolvedValue({ sessions: [a, b] })
    api.agentFlags.mockResolvedValue({})
    api.agentModels.mockResolvedValue({ models: [] })
    api.agentSession.mockResolvedValue({ session: a, messages: [] })
    api.agentDeleteSession.mockResolvedValue({ ok: true })
    await useChat.getState().init()

    await useChat.getState().deleteChat("a")
    const s = useChat.getState()
    expect(api.agentDeleteSession).toHaveBeenCalledWith("a")
    expect(s.order).toEqual(["b"])
    expect(s.chats["a"]).toBeUndefined()
  })

  it("openChat un-archives a history chat and focuses it", async () => {
    const a = mkSession({ id: "a" })
    const b = mkSession({ id: "b", archived: 1 })
    api.agentSessions.mockResolvedValue({ sessions: [a, b] })
    api.agentFlags.mockResolvedValue({})
    api.agentModels.mockResolvedValue({ models: [] })
    const bMsg = mkMsg({ id: 5, session_id: "b", content: "old" })
    api.agentSession.mockImplementation(async (id) => ({
      session: id === "a" ? a : b,
      messages: id === "b" ? [bMsg] : [],
    }))
    api.agentPatchSession.mockResolvedValue({ ...b, archived: 0 })
    await useChat.getState().init()

    // archived at init — in the store, not in the tab strip
    expect(useChat.getState().order).toEqual(["a"])
    expect(useChat.getState().chats["b"]).toBeDefined()

    await useChat.getState().openChat("b")
    const s = useChat.getState()
    expect(api.agentPatchSession).toHaveBeenCalledWith("b", {
      archived: false,
    })
    expect(s.order).toEqual(["a", "b"])
    expect(s.active).toBe("b")
    expect(s.chats["b"].messages).toHaveLength(1)
  })

  it("openChat on an already-open tab just focuses it", async () => {
    const a = mkSession({ id: "a" })
    const b = mkSession({ id: "b" })
    api.agentSessions.mockResolvedValue({ sessions: [a, b] })
    api.agentFlags.mockResolvedValue({})
    api.agentModels.mockResolvedValue({ models: [] })
    api.agentSession.mockImplementation(async (id) => ({
      session: id === "a" ? a : b,
      messages: [],
    }))
    await useChat.getState().init()
    await useChat.getState().openChat("b")
    expect(api.agentPatchSession).not.toHaveBeenCalled()
    expect(useChat.getState().active).toBe("b")
  })

  it("ws agent.session syncs tabs across windows", async () => {
    const a = mkSession({ id: "a" })
    api.agentSessions.mockResolvedValue({ sessions: [a] })
    api.agentFlags.mockResolvedValue({})
    api.agentModels.mockResolvedValue({ models: [] })
    api.agentSession.mockResolvedValue({ session: a, messages: [] })
    await useChat.getState().init()

    // created in another window → a tab appears here
    wsHandler?.({
      type: "agent.session",
      data: mkSession({ id: "w2", title: "from window 2" }),
    })
    expect(useChat.getState().order).toEqual(["a", "w2"])

    // archived elsewhere → the tab leaves here too
    wsHandler?.({
      type: "agent.session",
      data: { ...mkSession({ id: "w2" }), archived: 1 },
    })
    expect(useChat.getState().order).toEqual(["a"])
    expect(useChat.getState().chats["w2"].session.archived).toBe(1)

    // deleted elsewhere → gone entirely
    wsHandler?.({ type: "agent.session_deleted", data: { id: "a" } })
    expect(useChat.getState().order).toEqual([])
    expect(useChat.getState().chats["a"]).toBeUndefined()
    expect(useChat.getState().active).toBeNull()
  })

  it("activate lazily loads messages once", async () => {
    const a = mkSession({ id: "a" })
    const b = mkSession({ id: "b" })
    api.agentSessions.mockResolvedValue({ sessions: [a, b] })
    api.agentFlags.mockResolvedValue({})
    api.agentModels.mockResolvedValue({ models: [] })
    const bMsg = mkMsg({ id: 5, session_id: "b", content: "old" })
    api.agentSession.mockImplementation(async (id) => ({
      session: { a, b }[id as "a" | "b"],
      messages: id === "b" ? [bMsg] : [],
    }))
    await useChat.getState().init()
    expect(api.agentSession.mock.calls.filter(([id]) => id === "b")).toHaveLength(0)
    await useChat.getState().activate("b")
    expect(useChat.getState().chats["b"].messages).toHaveLength(1)
    await useChat.getState().activate("b")
    expect(api.agentSession.mock.calls.filter(([id]) => id === "b")).toHaveLength(1)
  })
})

describe("flags", () => {
  it("patchFlags stores the server response", async () => {
    api.agentSessions.mockResolvedValue({ sessions: [] })
    api.agentFlags.mockResolvedValue({})
    api.agentModels.mockResolvedValue({ models: [] })
    api.agentCreateSession.mockResolvedValue(mkSession({ id: "x" }))
    await useChat.getState().init()
    api.agentPatchFlags.mockResolvedValue({
      permission_mode: "archmage",
      db_queries_enabled: true,
      compaction_enabled: true,
      memory_enabled: false,
    })
    await useChat.getState().patchFlags({ permission_mode: "archmage" })
    expect(api.agentPatchFlags).toHaveBeenCalledWith({ permission_mode: "archmage" })
    const f = useChat.getState().flags
    expect(f.permission_mode).toBe("archmage")
    expect(f.memory_enabled).toBe(false)
  })

  it("ws agent.flags event updates flags", async () => {
    api.agentSessions.mockResolvedValue({ sessions: [] })
    api.agentFlags.mockResolvedValue({})
    api.agentModels.mockResolvedValue({ models: [] })
    api.agentCreateSession.mockResolvedValue(mkSession({ id: "x" }))
    await useChat.getState().init()
    wsHandler?.({
      type: "agent.flags",
      data: { permission_mode: "scribe" },
    })
    expect(useChat.getState().flags.permission_mode).toBe("scribe")
  })
})

describe("forkChat", () => {
  it("clones server-side, lands as the last tab, and switches to it", async () => {
    const a = mkSession({ id: "a" })
    api.agentSessions.mockResolvedValue({ sessions: [a] })
    api.agentFlags.mockResolvedValue({})
    api.agentModels.mockResolvedValue({ models: [] })
    api.agentSession.mockResolvedValue({ session: a, messages: [] })
    await useChat.getState().init()

    const fork = mkSession({ id: "fork1", title: "a" })
    api.agentForkSession.mockResolvedValue(fork)
    api.agentSession.mockResolvedValue({
      session: fork,
      messages: [mkMsg({ id: 7, session_id: "fork1", content: "hi" })],
    })

    await useChat.getState().forkChat("a")
    const s = useChat.getState()
    // no cutoff → whole-chat clone (until undefined)
    expect(api.agentForkSession).toHaveBeenCalledWith("a", undefined)
    expect(s.order).toEqual(["a", "fork1"])
    expect(s.active).toBe("fork1")
    // cloned history fetched on activate — not a stale empty copy
    expect(s.chats["fork1"].loaded).toBe(true)
    expect(s.chats["fork1"].messages.map((m) => m.content)).toEqual(["hi"])
  })

  it("forwards the message id so a mid-chat fork branches there", async () => {
    const a = mkSession({ id: "a" })
    api.agentSessions.mockResolvedValue({ sessions: [a] })
    api.agentFlags.mockResolvedValue({})
    api.agentModels.mockResolvedValue({ models: [] })
    api.agentSession.mockResolvedValue({ session: a, messages: [] })
    await useChat.getState().init()
    const fork = mkSession({ id: "fork2", title: "a" })
    api.agentForkSession.mockResolvedValue(fork)
    api.agentSession.mockResolvedValue({ session: fork, messages: [] })

    await useChat.getState().forkChat("a", 42)
    expect(api.agentForkSession).toHaveBeenCalledWith("a", 42)
  })
})

describe("model persistence — agent.model user setting", () => {
  it("setModel persists the pick as the user default", async () => {
    const a = mkSession({ id: "a" })
    api.agentSessions.mockResolvedValue({ sessions: [a] })
    api.agentFlags.mockResolvedValue({})
    api.agentModels.mockResolvedValue({ models: [] })
    api.agentSession.mockResolvedValue({ session: a, messages: [] })
    api.agentPatchSession.mockResolvedValue({ ...a, model: "zai:glm-4.5" })
    await useChat.getState().init()

    await useChat.getState().setModel("a", "zai:glm-4.5")
    const s = useChat.getState()
    expect(s.chats["a"].session.model).toBe("zai:glm-4.5")
    expect(s.defaultModel).toBe("zai:glm-4.5")
    expect(api.setSetting).toHaveBeenCalledWith("agent.model", "zai:glm-4.5", "user")
  })

  it("init restores the remembered default and newChat arms it", async () => {
    api.agentSessions.mockResolvedValue({ sessions: [] })
    api.agentFlags.mockResolvedValue({})
    api.agentModels.mockResolvedValue({ models: [{ name: "m1" }, { name: "m2" }] })
    api.getSetting.mockResolvedValue({
      key: "agent.model", scope: "user", value: "m2",
    })
    api.agentCreateSession.mockResolvedValue(mkSession({ id: "n1" }))

    await useChat.getState().init()
    expect(useChat.getState().defaultModel).toBe("m2")
    // the auto-created first chat arms the remembered pick, not m1
    expect(api.agentCreateSession).toHaveBeenCalledWith({ model: "m2" })
  })

  it("a settings.changed push from another window updates the default", async () => {
    api.agentSessions.mockResolvedValue({ sessions: [] })
    api.agentFlags.mockResolvedValue({})
    api.agentModels.mockResolvedValue({ models: [] })
    api.agentCreateSession.mockResolvedValue(mkSession({ id: "x" }))
    await useChat.getState().init()

    wsHandler?.({
      type: "settings.changed",
      data: { key: "agent.model", scope: "user", value: "ollama:qwen3" },
    })
    expect(useChat.getState().defaultModel).toBe("ollama:qwen3")
    // unrelated scopes/keys are ignored
    wsHandler?.({
      type: "settings.changed",
      data: { key: "agent.model", scope: "workspace", value: "other" },
    })
    expect(useChat.getState().defaultModel).toBe("ollama:qwen3")
  })
})
