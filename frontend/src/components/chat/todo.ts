/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* agent_op.todo → a folded item list for the TodoPanel.
 *
 * The backend stores the worklist per session, but the chat stream
 * only carries per-call results — replaying every todo call in order
 * reconstructs the CURRENT list without a second channel. Live turns
 * stream through the same messages, so the panel updates mid-turn.
 */

import type { AgentMessage, AgentToolCall } from "@/lib/api"

export type TodoStatus = "pending" | "running" | "done"
export type TodoItem = { id: string; text: string; status: TodoStatus }

/** is this tool call an `agent_op` todo op? (either wire shape) */
export function isTodoCall(c: AgentToolCall): boolean {
  const name = c.tool ?? c.function?.name
  if (name !== "agent_op") return false
  return callInput(c)?.action === "todo"
}

function callInput(c: AgentToolCall): Record<string, any> | null {
  const v = c.input ?? c.function?.arguments
  if (v == null) return null
  if (typeof v === "string") {
    try {
      const p = JSON.parse(v)
      return p && typeof p === "object" ? p : null
    } catch {
      return null
    }
  }
  return typeof v === "object" ? (v as Record<string, any>) : null
}

function normalize(it: any): TodoItem | null {
  if (!it || typeof it !== "object" || typeof it.id !== "string")
    return null
  const status: TodoStatus =
    it.status === "running" || it.status === "done"
      ? it.status
      : it.done
        ? "done"
        : "pending"
  return { id: it.id, text: String(it.text ?? ""), status }
}

function resultOf(content: string | undefined): any {
  if (!content) return undefined
  try {
    const r = JSON.parse(content)
    return r?.ok ? r.result : undefined
  } catch {
    return undefined
  }
}

/** One todo call's view: the list AS OF that call, plus what it did. */
export type TodoSnapshot = {
  items: TodoItem[]
  /** the op this call performed (add|start|done|reopen|list|clear) */
  op: string
  /** the row this call touched — highlighted in the panel */
  changedId: string | null
  /** result not landed yet — the snapshot applies the call's input
   *  optimistically so the panel moves the instant the call streams in */
  pending: boolean
}

/** the verb inside a todo payload — mirrors backend sub_action: models
 *  send op/operation/type instead of `action`, or just {text} */
function subOf(payload: Record<string, any>): string {
  for (const k of ["action", "op", "operation", "sub", "type"]) {
    const v = payload[k]
    if (typeof v === "string" && v.trim()) {
      const x = v.trim().toLowerCase()
      return TODO_ALIASES[x] ?? x
    }
  }
  return payload.text ? "add" : "list"
}
const TODO_ALIASES: Record<string, string> = {
  create: "add",
  new: "add",
  complete: "done",
  completed: "done",
  finish: "done",
  in_progress: "start",
  begin: "start",
}
const textOf = (p: Record<string, any>): string =>
  String(p.text ?? p.content ?? p.task ?? p.title ?? p.item ?? "")

const START = new Set(["start", "doing", "running"])
const REOPEN = new Set(["reopen", "undo", "pending"])

/** Walk every todo call in message order; emit one snapshot per call
 *  (keyed by call id). Calls whose result hasn't landed apply their
 *  input optimistically when `optimistic` is set. */
function walk(
  messages: AgentMessage[],
  optimistic: boolean
): { snaps: Map<string, TodoSnapshot>; items: TodoItem[] } {
  const outs = new Map<string, string>()
  for (const m of messages)
    if (m.role === "tool" && m.meta?.call_id)
      outs.set(String(m.meta.call_id), m.content)

  let items: TodoItem[] = []
  const snaps = new Map<string, TodoSnapshot>()
  const setStatus = (id: string, status: TodoStatus) => {
    items = items.map((it) => (it.id === id ? { ...it, status } : it))
  }
  const startItem = (id: string) => {
    // backend demotes other running rows — mirror that here
    items = items.map((it) =>
      it.id === id
        ? { ...it, status: "running" }
        : it.status === "running"
          ? { ...it, status: "pending" }
          : it
    )
  }

  for (const m of messages) {
    for (const c of m.tool_calls ?? []) {
      if (!isTodoCall(c)) continue
      const payload = callInput(c)?.payload ?? {}
      const sub = subOf(payload)
      const r = resultOf(c.id ? outs.get(c.id) : undefined)
      const pending = r === undefined
      let changedId: string | null = null

      if (!pending || optimistic) {
        const id = String(
          (pending ? payload.id : r?.id) ?? payload.id ?? ""
        )
        if (sub === "add") {
          const it = pending
            ? {
                id: `pending:${c.id ?? items.length}`,
                text: textOf(payload),
                status: "pending" as TodoStatus,
              }
            : normalize(r)
          if (it && !items.some((x) => x.id === it.id)) {
            items = [...items, it]
            changedId = it.id
          }
        } else if (sub === "list" && Array.isArray(r)) {
          items = r.map(normalize).filter((x): x is TodoItem => x !== null)
        } else if (sub === "done" && id) {
          setStatus(id, "done")
          changedId = id
        } else if (START.has(sub) && id) {
          startItem(id)
          changedId = id
        } else if (REOPEN.has(sub) && id) {
          setStatus(id, "pending")
          changedId = id
        } else if (sub === "clear") {
          items = []
        }
      }
      if (c.id) snaps.set(c.id, { items, op: sub, changedId, pending })
    }
  }
  return { snaps, items }
}

/** Replay every confirmed todo call in order → the current list. */
export function foldTodos(messages: AgentMessage[]): TodoItem[] {
  return walk(messages, false).items
}

/** Per-call snapshots (optimistic for in-flight calls) — each todo
 *  call renders at its own position showing the list at that moment. */
export function todoSnapshots(
  messages: AgentMessage[]
): Map<string, TodoSnapshot> {
  return walk(messages, true).snaps
}
