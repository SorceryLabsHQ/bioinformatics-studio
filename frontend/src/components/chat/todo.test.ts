/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { describe, expect, it } from "vitest"
import { foldTodos, isTodoCall, todoSnapshots } from "./todo"
import type { AgentMessage, AgentToolCall } from "@/lib/api"

let mid = 0
const msg = (
  role: AgentMessage["role"],
  content: string,
  tool_calls: AgentToolCall[] | null = null,
  meta: AgentMessage["meta"] = null
): AgentMessage => ({
  id: ++mid,
  session_id: "s1",
  role,
  content,
  tool_calls,
  meta,
  created_at: "",
})

const todoCall = (
  callId: string,
  sub: string,
  extra: Record<string, unknown> = {},
  wireShape = false
): AgentToolCall =>
  wireShape
    ? {
        id: callId,
        type: "function",
        function: {
          name: "agent_op",
          arguments: JSON.stringify({
            action: "todo",
            payload: { action: sub, ...extra },
          }),
        },
      }
    : {
        id: callId,
        tool: "agent_op",
        input: { action: "todo", payload: { action: sub, ...extra } },
      }

const turn = (
  call: AgentToolCall,
  result: unknown
): AgentMessage[] => [
  msg("assistant", "", [call]),
  msg("tool", JSON.stringify({ ok: true, result: result }), null, {
    call_id: call.id,
  }),
]

describe("isTodoCall", () => {
  it("recognizes both call shapes, rejects other tools/ops", () => {
    expect(isTodoCall(todoCall("c1", "add"))).toBe(true)
    expect(isTodoCall(todoCall("c1", "add", {}, true))).toBe(true)
    expect(
      isTodoCall({ id: "c", tool: "file_op", input: { action: "read" } })
    ).toBe(false)
    expect(
      isTodoCall({ id: "c", tool: "agent_op", input: { action: "notify" } })
    ).toBe(false)
  })
})

describe("foldTodos — replays calls in order to the current list", () => {
  it("adds items as pending", () => {
    const m = turn(todoCall("c1", "add", { text: "Find genome" }), {
      id: "a1",
      text: "Find genome",
      done: false,
      status: "pending",
    })
    expect(foldTodos(m)).toEqual([
      { id: "a1", text: "Find genome", status: "pending" },
    ])
  })

  it("list replaces the whole list", () => {
    const m = turn(todoCall("c1", "list"), [
      { id: "a", text: "x", status: "done" },
      { id: "b", text: "y", done: false },
    ])
    expect(foldTodos(m)).toEqual([
      { id: "a", text: "x", status: "done" },
      { id: "b", text: "y", status: "pending" },
    ])
  })

  it("done marks the item; start marks running and demotes others", () => {
    const m = [
      ...turn(todoCall("c1", "add", { text: "one" }), { id: "a", text: "one" }),
      ...turn(todoCall("c2", "add", { text: "two" }), { id: "b", text: "two" }),
      ...turn(todoCall("c3", "start", { id: "a" }), { id: "a" }),
      ...turn(todoCall("c4", "done", { id: "a" }), { id: "a" }),
      ...turn(todoCall("c5", "start", { id: "b" }), { id: "b" }),
    ]
    expect(foldTodos(m)).toEqual([
      { id: "a", text: "one", status: "done" },
      { id: "b", text: "two", status: "running" },
    ])
  })

  it("clear empties the list; reopen sends an item back to pending", () => {
    const m = [
      ...turn(todoCall("c1", "add", { text: "one" }), { id: "a", text: "one" }),
      ...turn(todoCall("c2", "done", { id: "a" }), { id: "a" }),
      ...turn(todoCall("c3", "reopen", { id: "a" }), { id: "a" }),
    ]
    expect(foldTodos(m)).toEqual([
      { id: "a", text: "one", status: "pending" },
    ])
    expect(
      foldTodos([...m, ...turn(todoCall("c4", "clear"), { cleared: 1 })])
    ).toEqual([])
  })

  it("ignores non-todo calls and missing results", () => {
    const m = [
      msg("assistant", "", [
        { id: "c1", tool: "file_op", input: { action: "ls" } },
      ]),
      msg("tool", JSON.stringify({ ok: true, result: [] }), null, {
        call_id: "c1",
      }),
      // an add whose result row hasn't landed yet contributes nothing
      msg("assistant", "", [todoCall("c9", "add", { text: "later" })]),
    ]
    expect(foldTodos(m)).toEqual([])
  })

  it("parses the persisted wire shape (function.arguments string)", () => {
    const m = turn(
      todoCall("c1", "done", { id: "a" }, true),
      { id: "a" }
    )
    const seeded = turn(todoCall("c2", "add", { text: "x" }), {
      id: "a",
      text: "x",
    })
    expect(foldTodos([...seeded, ...m])[0].status).toBe("done")
  })
})

describe("todoSnapshots — one snapshot per call, at its position", () => {
  it("each call sees the list as of that call", () => {
    const m = [
      ...turn(todoCall("c1", "add", { text: "one" }), { id: "a", text: "one" }),
      ...turn(todoCall("c2", "add", { text: "two" }), { id: "b", text: "two" }),
      ...turn(todoCall("c3", "start", { id: "a" }), { id: "a" }),
      ...turn(todoCall("c4", "done", { id: "a" }), { id: "a" }),
    ]
    const s = todoSnapshots(m)
    expect(s.get("c1")!.items.map((i) => i.status)).toEqual(["pending"])
    expect(s.get("c2")!.items).toHaveLength(2)
    expect(s.get("c3")!.items.map((i) => i.status)).toEqual([
      "running",
      "pending",
    ])
    expect(s.get("c3")!.changedId).toBe("a")
    expect(s.get("c4")!.items.map((i) => i.status)).toEqual([
      "done",
      "pending",
    ])
    expect(s.get("c4")!.op).toBe("done")
  })

  it("an in-flight call applies its input optimistically", () => {
    const m = [
      ...turn(todoCall("c1", "add", { text: "one" }), { id: "a", text: "one" }),
      // result row for c2 hasn't landed yet
      msg("assistant", "", [todoCall("c2", "start", { id: "a" })]),
      msg("assistant", "", [todoCall("c3", "add", { text: "two" })]),
    ]
    const s = todoSnapshots(m)
    expect(s.get("c2")!.pending).toBe(true)
    expect(s.get("c2")!.items[0].status).toBe("running")
    expect(s.get("c3")!.items.map((i) => i.text)).toEqual(["one", "two"])
    // confirmed-only fold ignores in-flight calls
    expect(foldTodos(m)).toHaveLength(1)
  })
})

describe("todoSnapshots — verb aliases and empty lists", () => {
  it("op/operation/type and a bare {text} resolve like action", () => {
    const aliased = (callId: string, payload: Record<string, unknown>) => ({
      id: callId,
      tool: "agent_op",
      input: { action: "todo", payload },
    })
    const m = [
      ...turn(aliased("c1", { op: "add", text: "one" }), { id: "a", text: "one" }),
      ...turn(aliased("c2", { text: "two" }), { id: "b", text: "two" }),
      msg("assistant", "", [aliased("c3", { operation: "start", id: "a" })]),
    ]
    const s = todoSnapshots(m)
    expect(s.get("c1")!.op).toBe("add")
    expect(s.get("c2")!.op).toBe("add")
    expect(s.get("c3")!.op).toBe("start")
    expect(s.get("c3")!.items.map((i) => i.status)).toEqual(["running", "pending"])
  })

  it("a list on an empty list yields an empty snapshot", () => {
    const m = turn(todoCall("c1", "list"), [])
    expect(todoSnapshots(m).get("c1")!.items).toEqual([])
  })
})
