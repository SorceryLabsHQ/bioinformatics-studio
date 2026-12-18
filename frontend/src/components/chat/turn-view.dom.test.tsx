/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
/* Live-turn UI — components render the turn state they read, answer
   calls carry the right wire shape, and denials expose the steering
   feedback the backend expects. */

import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { CacheActivityTimer, PricingTimer } from "./cache-activity"
import { watchModelCatalog } from "@/stores/chat"

const api = vi.hoisted(() => ({
  /* UserAvatar on user rows pulls the profile seed once per mount */
  profile: vi.fn().mockResolvedValue({}),
  agentAsks: vi.fn().mockResolvedValue({ asks: [] }),
  agentAnswerAsk: vi.fn().mockResolvedValue({ ok: true }),
  agentForkSession: vi.fn(),
  agentQueueCancel: vi.fn().mockResolvedValue({ ok: true }),
}))
vi.mock("@/lib/api", () => ({ api }))
vi.mock("@/lib/ws", () => ({ subscribeWs: vi.fn(() => () => {}) }))

import { useAgent, type TurnState } from "@/stores/agent"
import { useChat } from "@/stores/chat"
import { TurnView } from "./turn-view"
import { MessageList } from "./message-list"
import { QueuePanel } from "./queue-panel"

const turn = (over: Partial<TurnState> = {}): TurnState => ({
  running: true,
  stream: "",
  thinking: "",
  asks: [],
  phase: null,
  tools: {},
  retry: null,
  queued: [],
  steered: [],
  ...over,
})

function seed(t: TurnState | null) {
  useAgent.setState({
    turns: t ? { s1: t } : {},
    wsLive: true,
    asksSynced: true,
  })
  useChat.setState({
    flags: {
      permission_mode: "adept",
      db_queries_enabled: true,
      compaction_enabled: true,
      memory_enabled: true,
    },
  } as never)
}

beforeEach(() => {
  cleanup()
  seed(null)
  api.agentAnswerAsk.mockClear().mockResolvedValue({ ok: true })
})

describe("cache clocks", () => {
  it("ticks the last-hit age and cleans up on unmount", () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date("2026-11-15T10:00:00Z"))
      const { unmount } = render(<CacheActivityTimer at={Date.now()} kind="hit" />)
      expect(screen.getByText("hit 0s ago")).toBeTruthy()
      act(() => vi.advanceTimersByTime(65000))
      expect(screen.getByText("hit 1m 5s ago")).toBeTruthy()
      expect(screen.getByLabelText(/provider-controlled expiry/)).toBeTruthy()
      unmount()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it("counts down price refresh, then marks hard expiry", () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(0)
      const { unmount } = render(<PricingTimer status={{ source: "cache",
        fetched_at: 0, refresh_at: 60, expires_at: 120 }} />)
      expect(screen.getByText("prices refresh in 1m 0s")).toBeTruthy()
      act(() => vi.advanceTimersByTime(60000))
      expect(screen.getByText("price refresh pending")).toBeTruthy()
      act(() => vi.advanceTimersByTime(60000))
      expect(screen.getByText("prices expired")).toBeTruthy()
      unmount()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it("shares one model-catalog refresh timer across chats", () => {
    vi.useFakeTimers()
    const previous = useChat.getState().refreshModels
    const refreshModels = vi.fn().mockResolvedValue(undefined)
    useChat.setState({ refreshModels })
    const stopA = watchModelCatalog()
    const stopB = watchModelCatalog()
    try {
      act(() => vi.advanceTimersByTime(60000))
      expect(refreshModels).toHaveBeenCalledTimes(1)
      stopA()
      act(() => vi.advanceTimersByTime(60000))
      expect(refreshModels).toHaveBeenCalledTimes(2)
      window.dispatchEvent(new Event("focus"))
      expect(refreshModels).toHaveBeenCalledTimes(3)
    } finally {
      stopB()
      useChat.setState({ refreshModels: previous })
      expect(vi.getTimerCount()).toBe(0)
      vi.useRealTimers()
    }
  })
})

describe("TurnView", () => {
  it("renders nothing for an idle session", () => {
    seed(turn({ running: false }))
    const { container } = render(<TurnView sessionId="s1" />)
    expect(container.firstChild).toBeNull()
  })

  it("renders nothing when the session has no turn", () => {
    const { container } = render(<TurnView sessionId="nope" />)
    expect(container.firstChild).toBeNull()
  })

  it("shows the streaming reply with a caret", () => {
    seed(turn({ stream: "partial ans" }))
    render(<TurnView sessionId="s1" />)
    expect(screen.getByText("partial ans")).toBeTruthy()
  })

  it("streams reasoning text expanded while live", () => {
    // live thinking is visible by default — the whole point of the
    // block; it folds to 'Thought for Ns' once the turn settles
    seed(turn({ thinking: "step one" }))
    render(<TurnView sessionId="s1" />)
    expect(screen.getByText("step one")).toBeTruthy()
  })

  it("shows a pondering verb only while the turn is dead air", () => {
    seed(turn())
    const { container } = render(<TurnView sessionId="s1" />)
    expect(container.querySelector("[aria-live=polite]")?.textContent).toMatch(
      /^\w+…$/
    )
  })

  it("hides the verb while text is streaming", () => {
    seed(turn({ stream: "working on it" }))
    const { container } = render(<TurnView sessionId="s1" />)
    expect(container.querySelector("[aria-live=polite]")).toBeNull()
  })

  it("shows a retry line instead of pondering while backing off", () => {
    seed(
      turn({
        phase: "retry",
        retry: { attempt: 2, wait_secs: 12, reason: "429 rate limited" },
      })
    )
    const { container } = render(<TurnView sessionId="s1" />)
    expect(
      screen.getByText(/retrying in 12s \(attempt 2\)/)
    ).toBeTruthy()
    expect(container.querySelector("[aria-live=polite]")).toBeNull()
  })

  it("shows a live-tool row instead of pondering while a call runs", () => {
    // the user complaint: a long command read as 'thinking' — the
    // running tool's own chip tells the truth
    seed(
      turn({
        phase: "tool",
        tools: {
          c1: {
            name: "terminal_op",
            input: { action: "run", payload: "pytest" },
            since: Date.now(),
          },
        },
      })
    )
    const { container } = render(<TurnView sessionId="s1" />)
    expect(screen.getByText("terminal_op")).toBeTruthy()
    expect(screen.getByText("run · pytest")).toBeTruthy()
    expect(container.querySelector("[aria-live=polite]")).toBeNull()
  })

  it("a live tool's progress note renders on its row", () => {
    seed(
      turn({
        tools: { c1: { name: "bio_fetch", since: Date.now(), note: "fetching page 2" } },
      })
    )
    render(<TurnView sessionId="s1" />)
    expect(screen.getByText("fetching page 2")).toBeTruthy()
  })

  it("hides the verb when the turn waits on an ask", () => {
    // still running server-side, but blocked on the user — "Scrying…"
    // would lie about what's happening
    seed(
      turn({
        running: true,
        asks: [
          { id: "p-1", kind: "permission", session_id: "s1",
            tool: "file_op", permission: "file_op:write",
            patterns: ["a.ts"], reason: "mutate" },
        ],
      })
    )
    const { container } = render(<TurnView sessionId="s1" />)
    expect(container.querySelector("[aria-live=polite]")).toBeNull()
  })

  it("question asks answer directly via option click", async () => {
    seed(
      turn({
        asks: [
          {
            id: "q-1",
            kind: "question",
            session_id: "s1",
            question: "which file?",
            options: ["a.py", "b.py"],
          },
        ],
      })
    )
    render(<TurnView sessionId="s1" />)
    expect(screen.getByText("which file?")).toBeTruthy()
    fireEvent.click(screen.getByText("a.py"))
    await vi.waitFor(() =>
      expect(api.agentAnswerAsk).toHaveBeenCalledWith("q-1", {
        answer: "a.py",
      })
    )
  })

  it("question asks answer via free text", async () => {
    seed(
      turn({
        asks: [{ id: "q-1", kind: "question", session_id: "s1", question: "?" }],
      })
    )
    render(<TurnView sessionId="s1" />)
    fireEvent.change(screen.getByPlaceholderText("answer…"), {
      target: { value: "the second one" },
    })
    fireEvent.click(screen.getByText("Reply"))
    await vi.waitFor(() =>
      expect(api.agentAnswerAsk).toHaveBeenCalledWith("q-1", {
        answer: "the second one",
      })
    )
  })

  it("permission asks show tool, mode, and approve paths", async () => {
    seed(
      turn({
        asks: [
          {
            id: "perm-1",
            kind: "permission",
            session_id: "s1",
            tool: "file_op",
            args: { action: "write", path: "x.py" },
            permission: "file.write",
            patterns: ["x.py"],
            reason: "mutate under adept",
          },
        ],
      })
    )
    render(<TurnView sessionId="s1" />)
    expect(screen.getByText("file_op")).toBeTruthy()
    expect(screen.getByText("adept")).toBeTruthy()
    expect(screen.getByText("mutate under adept")).toBeTruthy()
    fireEvent.click(screen.getByText("Allow once"))
    await vi.waitFor(() =>
      expect(api.agentAnswerAsk).toHaveBeenCalledWith("perm-1", {
        approved: true,
      })
    )
  })

  it("always grants with the always flag", async () => {
    seed(
      turn({
        asks: [
          { id: "perm-1", kind: "permission", session_id: "s1", tool: "t" },
        ],
      })
    )
    render(<TurnView sessionId="s1" />)
    fireEvent.click(screen.getByText("Always"))
    await vi.waitFor(() =>
      expect(api.agentAnswerAsk).toHaveBeenCalledWith("perm-1", {
        approved: true,
        always: true,
      })
    )
  })

  it("deny reveals steering feedback then posts approved:false", async () => {
    seed(
      turn({
        asks: [
          { id: "perm-1", kind: "permission", session_id: "s1", tool: "t" },
        ],
      })
    )
    render(<TurnView sessionId="s1" />)
    expect(
      screen.queryByPlaceholderText(/why not/i)
    ).toBeNull()
    fireEvent.click(screen.getByText("Deny…"))
    fireEvent.change(screen.getByPlaceholderText(/why not/i), {
      target: { value: "read it first" },
    })
    fireEvent.click(screen.getByText("Deny", { selector: "button[type=submit]" }))
    await vi.waitFor(() =>
      expect(api.agentAnswerAsk).toHaveBeenCalledWith("perm-1", {
        approved: false,
        message: "read it first",
      })
    )
  })

  it("answer failures surface instead of silently dismissing", async () => {
    api.agentAnswerAsk.mockRejectedValue(new Error("already answered"))
    seed(
      turn({
        asks: [
          { id: "perm-1", kind: "permission", session_id: "s1", tool: "t" },
        ],
      })
    )
    render(<TurnView sessionId="s1" />)
    fireEvent.click(screen.getByText("Allow once"))
    await vi.waitFor(() =>
      expect(screen.getByText("already answered")).toBeTruthy()
    )
  })
})

describe("MessageList — persisted reasoning", () => {
  const msg = (meta: object | null) => ({
    id: 1,
    session_id: "s1",
    role: "assistant" as const,
    content: "the answer",
    tool_calls: null,
    meta,
    created_at: "",
  })

  it("meta.thinking renders the block collapsed above the reply", () => {
    render(
      <MessageList messages={[msg({ thinking: "hmm let me think" })]} />
    )
    // collapsed by default — the trace sits behind the row, not on it
    expect(screen.getByText("Reasoning")).toBeTruthy()
    expect(screen.queryByText("hmm let me think")).toBeNull()
    fireEvent.click(screen.getByText("Reasoning"))
    expect(screen.getByText("hmm let me think")).toBeTruthy()
    expect(screen.getByText("the answer")).toBeTruthy()
    // a persisted block is done — no live spinner
    expect(document.querySelector(".animate-spin")).toBeNull()
  })

  it("rows without reasoning render no block", () => {
    render(<MessageList messages={[msg(null)]} />)
    expect(screen.queryByText("Reasoning")).toBeNull()
    expect(screen.getByText("the answer")).toBeTruthy()
  })

  it("persisted duration labels the block in seconds", () => {
    render(
      <MessageList
        messages={[msg({ thinking: "t", thinking_secs: 12 })]}
      />
    )
    expect(screen.getByText("Thought for 12s")).toBeTruthy()
  })

  it("durations past a minute render as minutes", () => {
    render(
      <MessageList
        messages={[msg({ thinking: "t", thinking_secs: 125 })]}
      />
    )
    expect(screen.getByText("Thought for 2m 5s")).toBeTruthy()
  })

  it("sub-second durations read '<1s', not '0s'", () => {
    render(
      <MessageList
        messages={[msg({ thinking: "t", thinking_secs: 0.3 })]}
      />
    )
    expect(screen.getByText("Thought for <1s")).toBeTruthy()
  })
})

describe("MessageList — persisted tool calls", () => {
  const callRow = {
    id: 1,
    session_id: "s1",
    role: "assistant" as const,
    content: "",
    tool_calls: [
      {
        id: "call_1",
        type: "function",
        function: { name: "file_op", arguments: { action: "list", path: "ws/" } },
      },
    ],
    meta: null,
    created_at: "",
  }
  const toolRow = (content: string, meta?: object) => ({
    id: 2,
    session_id: "s1",
    role: "tool" as const,
    content,
    tool_calls: null,
    meta: meta ?? { name: "file_op", call_id: "call_1" },
    created_at: "",
  })

  it("wire-shape calls replay as one card: name, args, joined result", () => {
    render(
      <MessageList
        messages={[
          callRow,
          toolRow(JSON.stringify({ ok: true, result: "x.txt" })),
        ]}
      />
    )
    // the row joined into the card — the name renders exactly once
    expect(screen.getAllByText("file_op")).toHaveLength(1)
    // arg summary in the header — "list · ws/", not a JSON blob
    expect(screen.getByText("list · ws/")).toBeTruthy()
    fireEvent.click(screen.getByText("file_op"))
    expect(screen.getByText(/action:/)).toBeTruthy()
    expect(screen.getByText(/^x\.txt$/)).toBeTruthy()
    expect(document.querySelector(".text-destructive")).toBeNull()
  })

  it("ok:false extracts the error message into the card body", () => {
    render(
      <MessageList
        messages={[
          callRow,
          toolRow(
            JSON.stringify({
              ok: false,
              error: {
                code: "denied_by_user",
                message: "the user declined this action",
              },
            })
          ),
        ]}
      />
    )
    // no status affordance on the row — status is a data field, not
    // chrome; the error itself still surfaces inside the card
    expect(screen.queryByText("denied")).toBeNull()
    fireEvent.click(screen.getByText("file_op"))
    // the message, not the JSON blob
    expect(screen.getByText("the user declined this action")).toBeTruthy()
  })

  it("tool-only rows don't render an empty content bubble", () => {
    // a call segment with no prose — just the card, no stray pill
    const { container } = render(<MessageList messages={[callRow]} />)
    expect(container.querySelector(".rounded-lg")).toBeNull()
    expect(screen.getByText("file_op")).toBeTruthy()
  })

  it("orphan tool rows still render standalone", () => {
    render(
      <MessageList
        messages={[
          toolRow('{"ok":false,"error":{"code":"loop_guard"}}', {
            name: "_guard",
            call_id: "",
          }),
        ]}
      />
    )
    expect(screen.getByText("_guard")).toBeTruthy()
  })
})

describe("MessageList — trailing actions", () => {
  const row = (id: number, role: "user" | "assistant", content: string) => ({
    id,
    session_id: "s1",
    role,
    content,
    tool_calls: null,
    meta: null,
    created_at: "",
  })

  it("renders copy + fork under every assistant reply", () => {
    render(
      <MessageList
        sessionId="s1"
        messages={[
          row(1, "user", "hi"),
          row(2, "assistant", "answer one"),
          row(3, "user", "and?"),
          row(4, "assistant", "final answer"),
        ]}
      />
    )
    // one action row per assistant message — each reply gets its own
    // copy/fork/stats, never on user rows
    expect(screen.getAllByLabelText("Copy reply")).toHaveLength(2)
    expect(screen.getAllByLabelText("Fork chat")).toHaveLength(2)
  })

  it("mid-turn segments get no actions — only each turn's final reply", () => {
    render(
      <MessageList
        sessionId="s1"
        messages={[
          row(1, "user", "task one"),
          row(2, "assistant", "let me check the file"),
          row(3, "assistant", "found it, running the analysis"),
          row(4, "assistant", "done — here is the result"),
          row(5, "user", "task two"),
          row(6, "assistant", "second answer"),
        ]}
      />
    )
    // 2 turns → exactly 2 action rows, not 4 assistant rows' worth
    expect(screen.getAllByLabelText("Copy reply")).toHaveLength(2)
  })

  it("shows the task's send→finish time, not the last model call's", () => {
    const at = (id: number, role: "user" | "assistant", text: string,
                created_at: string, meta: object | null = null) =>
      ({ ...row(id, role, text), created_at, meta }) as never
    render(
      <MessageList
        sessionId="s1"
        messages={[
          at(1, "user", "run it", "2026-11-02 10:00:00"),
          at(2, "assistant", "checking", "2026-11-02 10:00:20",
             { timing: { stream_ms: 4000 } }),
          at(3, "assistant", "done", "2026-11-02 10:01:05",
             { timing: { stream_ms: 19000 } }),
        ]}
      />
    )
    // 65s wall clock — the 19s single call must not be what's shown
    expect(screen.getByText("1m 5s")).toBeTruthy()
    expect(screen.queryByText("19s")).toBeNull()
  })

  it("hides only the in-flight reply's actions while running", () => {
    // mid-turn assistant segments persist rows — the LAST reply's
    // actions wait for turn_end; settled replies keep theirs
    render(
      <MessageList
        sessionId="s1"
        running
        messages={[
          row(1, "user", "hi"),
          row(2, "assistant", "settled"),
          row(3, "user", "more"),
          row(4, "assistant", "partial"),
        ]}
      />
    )
    expect(screen.getAllByLabelText("Copy reply")).toHaveLength(1)
    expect(screen.getAllByLabelText("Fork chat")).toHaveLength(1)
  })

  it("no action row without a sessionId (or with no assistant reply)", () => {
    const { unmount } = render(<MessageList messages={[row(1, "assistant", "a")]} />)
    expect(screen.queryByLabelText("Fork chat")).toBeNull()
    unmount()
    render(<MessageList sessionId="s1" messages={[row(1, "user", "u")]} />)
    expect(screen.queryByLabelText("Fork chat")).toBeNull()
  })

  it("copy writes the reply text to the clipboard", async () => {
    const written: string[] = []
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: (t: string) => { written.push(t); return Promise.resolve() } },
      configurable: true,
    })
    render(
      <MessageList
        sessionId="s1"
        messages={[row(1, "assistant", "copy me")]}
      />
    )
    fireEvent.click(screen.getByLabelText("Copy reply"))
    await vi.waitFor(() => expect(written).toEqual(["copy me"]))
  })

  it("fork calls the store action for this session", async () => {
    const forkSpy = vi.fn().mockResolvedValue(undefined)
    useChat.setState({ forkChat: forkSpy } as never)
    render(
      <MessageList
        sessionId="s1"
        messages={[row(1, "assistant", "dup me")]}
      />
    )
    fireEvent.click(screen.getByLabelText("Fork chat"))
    await vi.waitFor(() =>
      expect(forkSpy).toHaveBeenCalledWith("s1", 1))
  })
})

describe("MessageList — loop-internal rows and live calls", () => {
  const row = (id: number, over: object = {}) => ({
    id,
    session_id: "s1",
    role: "user" as const,
    content: "",
    tool_calls: null,
    meta: null,
    created_at: "",
    ...over,
  })

  it("system-nudge user rows never render", () => {
    render(
      <MessageList
        messages={[
          row(1, { content: "real question" }),
          row(2, {
            content: "(system nudge) your last reply was empty",
            meta: { system_nudge: true },
          }),
        ]}
      />
    )
    expect(screen.getByText("real question")).toBeTruthy()
    expect(screen.queryByText(/system nudge/)).toBeNull()
  })

  it("interrupted assistant rows get a subtle stopped marker", () => {
    render(
      <MessageList
        messages={[
          row(3, {
            role: "assistant",
            content: "partial reply",
            meta: { interrupted: true },
          }),
        ]}
      />
    )
    expect(screen.getByText("partial reply")).toBeTruthy()
    expect(screen.getByText("(stopped)")).toBeTruthy()
  })

  it("queued steers stay out of the transcript until the model reads them", () => {
    seed(turn({ queued: [7] }))
    render(
      <MessageList
        sessionId="s1"
        running
        messages={[
          row(6, { content: "first ask" }),
          row(7, { content: "also do this" }),
        ]}
      />
    )
    expect(screen.getByText("first ask")).toBeTruthy()
    // the QueuePanel owns it while queued — never duplicated inline
    expect(screen.queryByText("also do this")).toBeNull()
  })

  it("a stale queue mirror never hides a row the model already read", () => {
    /* syncQueue responses race the read: the mirror can still hold an
     * id whose row carries started_at (read-stamp broadcast already
     * landed). The stamp is authoritative — the bubble must render,
     * not stay stuck out of the chat until the next step boundary */
    seed(turn({ queued: [7] }))
    render(
      <MessageList
        sessionId="s1"
        messages={[
          row(6, { content: "first ask" }),
          row(7, { content: "read already",
                   meta: { queued: true, started_at: "t" } }),
        ]}
      />
    )
    expect(screen.getByText("read already")).toBeTruthy()
  })

  it("a waiting queue row stays out of the transcript even with no live turn", () => {
    /* turn_end clears the store's queued mirror before the NEXT turn
     * reads the row — in that window the row is persisted
     * mid-transcript at SEND position. meta.queued + no started_at
     * must keep owning the hide, or the bubble pops into the middle
     * of the finished chat (the live mirror alone can't) */
    seed(null)
    render(
      <MessageList
        sessionId="s1"
        messages={[
          row(1, { content: "run the task",
                  created_at: "2026-11-02 13:00:00",
                  meta: { started_at: "2026-11-02 13:00:00" } }),
          row(2, { role: "assistant", content: "all done",
                   created_at: "2026-11-02 13:00:30" }),
          row(3, { content: "and then this",
                   created_at: "2026-11-02 13:00:05",
                   meta: { queued: true } }),
        ]}
      />
    )
    expect(screen.getByText("all done")).toBeTruthy()
    expect(screen.queryByText("and then this")).toBeNull()
  })

  it("the read stamp brings the bubble back pinned under the finished turn's stats", () => {
    /* same transcript one broadcast later: meta.started_at landed
     * (agent.message carries the patched row) — the bubble enters at
     * its read point, after the previous turn's final reply, and its
     * own reply closes with stats of its own */
    seed(null)
    const { container } = render(
      <MessageList
        sessionId="s1"
        messages={[
          row(1, { content: "run the task",
                  created_at: "2026-11-02 13:00:00",
                  meta: { started_at: "2026-11-02 13:00:00" } }),
          row(2, { role: "assistant", content: "all done",
                   created_at: "2026-11-02 13:00:30" }),
          row(3, { content: "and then this",
                   created_at: "2026-11-02 13:00:05",
                   meta: { queued: true,
                           started_at: "2026-11-02 13:00:36" } }),
          row(4, { role: "assistant", content: "done with that too",
                   created_at: "2026-11-02 13:01:10" }),
        ]}
      />
    )
    const text = container.textContent ?? ""
    expect(text.indexOf("all done")).toBeLessThan(
      text.indexOf("and then this"))
    expect(text.indexOf("and then this")).toBeLessThan(
      text.indexOf("done with that too"))
    expect(screen.getByText("and then this")).toBeTruthy()
    expect(screen.getAllByLabelText("Copy reply")).toHaveLength(2)
  })

  it("a consumed steer re-pins to its read point and never splits the turn", () => {
    /* the row persists at SEND position (id order); meta.steered +
     * started_at mark where the model actually picked it up — the
     * bubble renders there, and turn stats stay at the real end
     * instead of closing mid-transcript */
    const t = (s: string) => `2026-11-02 13:00:${s}`
    const { container } = render(
      <MessageList
        sessionId="s1"
        messages={[
          row(1, { content: "run the task", created_at: t("00") }),
          row(2, { role: "assistant", content: "working on it",
                   created_at: t("10") }),
          row(4, { content: "also focus on the first site",
                   created_at: t("20"),
                   meta: { steered: true, started_at: t("40") } }),
          row(5, { role: "assistant", content: "still working",
                   created_at: t("30") }),
          row(6, { role: "assistant", content: "all done",
                   created_at: t("50") }),
        ]}
      />
    )
    const text = container.textContent ?? ""
    /* work the turn produced before the model read the steer stays
     * ahead of the bubble; the post-read reply lands under it */
    expect(text.indexOf("still working")).toBeLessThan(
      text.indexOf("also focus on the first site"))
    expect(text.indexOf("also focus on the first site")).toBeLessThan(
      text.indexOf("all done"))
    /* one turn — the stats/actions row never renders mid-transcript */
    expect(screen.getAllByLabelText("Copy reply")).toHaveLength(1)
  })

  it("unflagged steers are detected structurally — started_at after a later row", () => {
    /* rows persisted before the meta.steered flag existed still
     * re-pin: a row APPENDED after the message but CREATED before
     * started_at proves it waited mid-turn */
    const t = (s: string) => `2026-11-02 13:00:${s}`
    const { container } = render(
      <MessageList
        sessionId="s1"
        messages={[
          row(1, { content: "run the task", created_at: t("00") }),
          row(2, { role: "assistant", content: "working on it",
                   created_at: t("10") }),
          row(4, { content: "steer sent mid-turn",
                   created_at: t("20"),
                   meta: { started_at: t("40") } }),
          row(5, { role: "assistant", content: "still working",
                   created_at: t("30") }),
          row(6, { role: "assistant", content: "all done",
                   created_at: t("50") }),
        ]}
      />
    )
    const text = container.textContent ?? ""
    expect(text.indexOf("still working")).toBeLessThan(
      text.indexOf("steer sent mid-turn"))
    expect(screen.getAllByLabelText("Copy reply")).toHaveLength(1)
  })

  it("a strict-queue message lands after the previous turn's stats and keeps its own", () => {
    /* meta.queued = deferred opener: the bubble re-pins to its read
     * point (right after the turn it waited behind) but still splits
     * the turn — the previous turn's stats sit above it and its own
     * answer closes with stats of its own */
    const t = (s: string) => `2026-11-02 13:00:${s}`
    const { container } = render(
      <MessageList
        sessionId="s1"
        messages={[
          row(1, { content: "run the task", created_at: t("00") }),
          row(2, { role: "assistant", content: "working on it",
                   created_at: t("10") }),
          row(4, { content: "queued for next turn",
                   created_at: t("20"),
                   meta: { queued: true, started_at: t("40") } }),
          row(5, { role: "assistant", content: "still working",
                   created_at: t("30") }),
          row(6, { role: "assistant", content: "all done",
                   created_at: t("50") }),
        ]}
      />
    )
    const text = container.textContent ?? ""
    /* the bubble lands where the model read it — after the whole
     * previous turn, right before its own answer */
    expect(text.indexOf("still working")).toBeLessThan(
      text.indexOf("queued for next turn"))
    expect(text.indexOf("queued for next turn")).toBeLessThan(
      text.indexOf("all done"))
    /* two turns — the previous turn's stats close above the bubble,
     * the deferred turn's stats close at the end */
    expect(screen.getAllByLabelText("Copy reply")).toHaveLength(2)
  })

  it("QueuePanel lists every queued message in send order and cancels via the api", async () => {
    seed(turn({ queued: [9, 7, 8] }))
    render(
      <QueuePanel
        sessionId="s1"
        messages={[
          row(5, { content: "running ask" }),
          row(7, { content: "second" }),
          row(8, { content: "third" }),
          row(9, { content: "fourth" }),
        ]}
      />
    )
    // in-flight ask (id 5) is not queued; the rest read in id order
    expect(screen.getByText(/Queued · 3/)).toBeTruthy()
    expect(screen.queryByText("running ask")).toBeNull()
    const items = screen.getAllByRole("listitem").map((li) => li.textContent)
    expect(items).toEqual(["1second", "2third", "3fourth"])
    fireEvent.click(screen.getAllByLabelText("cancel queued message")[1])
    await vi.waitFor(() =>
      expect(api.agentQueueCancel).toHaveBeenCalledWith("s1", 8)
    )
  })

  it("QueuePanel renders nothing when nothing is queued", () => {
    seed(turn({ queued: [] }))
    const { container } = render(
      <QueuePanel sessionId="s1" messages={[row(1, { content: "hi" })]} />
    )
    expect(container.firstChild).toBeNull()
  })

  it("a waiting row outlives turn_end in the panel and leaves once read", () => {
    /* after turn_end the store mirror is empty but the row is still
     * waiting for its OWN turn — meta.queued with no started_at keeps
     * it listed; the read stamp (started_at) drops it */
    seed(turn({ running: false, queued: [] }))
    const { rerender } = render(
      <QueuePanel
        sessionId="s1"
        messages={[
          row(1, { role: "assistant", content: "first done" }),
          row(2, { content: "still waiting", meta: { queued: true } }),
        ]}
      />
    )
    expect(screen.getByText(/Queued · 1/)).toBeTruthy()
    expect(screen.getByText("still waiting")).toBeTruthy()
    // the agent.message broadcast lands: meta.started_at on the row
    rerender(
      <QueuePanel
        sessionId="s1"
        messages={[
          row(1, { role: "assistant", content: "first done" }),
          row(2, { content: "picked up now",
                   meta: { queued: true, started_at: "t" } }),
        ]}
      />
    )
    expect(screen.queryByText(/Queued ·/)).toBeNull()
    expect(screen.queryByText("picked up now")).toBeNull()
  })

  it("a stale mirror id whose row was already read is not listed", () => {
    /* the mirror races the read-stamp broadcast — a queued id whose
     * row carries started_at is NOT waiting, whatever the mirror says */
    seed(turn({ queued: [4] }))
    const { container } = render(
      <QueuePanel
        sessionId="s1"
        messages={[
          row(4, { content: "read already",
                   meta: { queued: true, started_at: "t" } }),
        ]}
      />
    )
    expect(container.firstChild).toBeNull()
  })

  it("a persisted call card shows Running… while the tool is live", () => {
    seed(
      turn({
        tools: {
          call_1: { name: "file_op", since: Date.now(), note: "reading" },
        },
      })
    )
    render(
      <MessageList
        sessionId="s1"
        running
        messages={[
          row(1, {
            role: "assistant",
            tool_calls: [
              {
                id: "call_1",
                type: "function",
                function: { name: "file_op", arguments: { action: "read" } },
              },
            ],
          }),
        ]}
      />
    )
    expect(screen.getByText("Running…")).toBeTruthy()
    // the interim note trails the arg summary
    expect(screen.getByText("read · reading")).toBeTruthy()
  })

  it("a joined result drops the Running… state", () => {
    seed(
      turn({ tools: { call_1: { name: "file_op", since: Date.now() } } })
    )
    render(
      <MessageList
        sessionId="s1"
        running
        messages={[
          row(1, {
            role: "assistant",
            tool_calls: [
              {
                id: "call_1",
                type: "function",
                function: { name: "file_op", arguments: {} },
              },
            ],
          }),
          row(2, {
            role: "tool",
            content: JSON.stringify({ ok: true, result: "done" }),
            meta: { name: "file_op", call_id: "call_1" },
          }),
        ]}
      />
    )
    expect(screen.queryByText("Running…")).toBeNull()
  })
})
