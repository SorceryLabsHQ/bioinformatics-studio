/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import type { LucideIcon } from "lucide-react"
import type { AgentMessage, AgentToolCall } from "@/lib/api"
import {
  BookOpen,
  Bot,
  ClipboardCheck,
  Database,
  Dna,
  FileText,
  Globe,
  ListTodo,
  MessageCircleQuestion,
  PanelsTopLeft,
  ShieldAlert,
  Terminal,
  Workflow,
  Wrench,
} from "lucide-react"

/** Per-tool icon — the backend registry (app/agent/tools) is the
 *  source of truth for names; unknown tools fall back to a wrench. */
const ICONS: Record<string, LucideIcon> = {
  file_op: FileText,
  terminal_op: Terminal,
  runbook_op: BookOpen,
  canvas_apply: Workflow,
  canvas_read: Workflow,
  db_query: Database,
  studio_control: PanelsTopLeft,
  agent_op: Bot,
  task_op: ListTodo,
  review_op: ClipboardCheck,
  web_op: Globe,
  bio_fetch: Dna,
  ask_user: MessageCircleQuestion,
  _guard: ShieldAlert,
}

export function toolIcon(name: string): LucideIcon {
  return ICONS[name] ?? Wrench
}

/** Calls in the LAST tool-call segment that have no result row yet —
 *  the persisted transcript proves they're in flight even when the
 *  live tool_start event never arrived (reload mid-turn, event gap).
 *  Only the last segment can still be dispatching; earlier unanswered
 *  calls are orphans, not live work. `since` is the segment row's
 *  timestamp for the elapsed counter. */
export function pendingCalls(
  messages: AgentMessage[]
): { call: AgentToolCall; since: number }[] {
  let last: AgentMessage | undefined
  const answered = new Set<string>()
  for (const m of messages) {
    if ((m.tool_calls ?? []).length > 0) last = m
    if (m.role === "tool") {
      const cid = m.meta?.call_id
      if (cid) answered.add(cid)
    }
  }
  if (!last) return []
  const since = Date.parse(last.created_at) || Date.now()
  return (last.tool_calls ?? [])
    .filter((c) => c.id && !answered.has(c.id))
    .map((call) => ({ call, since }))
}

const str = (v: unknown): string | undefined =>
  typeof v === "string" && v ? v : undefined

const join = (...parts: (string | undefined)[]) =>
  parts.filter(Boolean).join(" · ")

/** One-line args summary for the card header — "list · workspace/"
 *  instead of a raw JSON blob. Keys mirror prompts/tools.json. */
export function summarizeArgs(name: string, args: unknown): string {
  if (!args || typeof args !== "object") return ""
  const a = args as Record<string, unknown>
  switch (name) {
    case "file_op":
      return join(str(a.action), str(a.path))
    case "terminal_op":
      return join(str(a.action), str(a.payload))
    case "runbook_op":
      return join(str(a.action), str(a.run) ?? str(a.path))
    case "canvas_apply":
    case "canvas_read":
      return join(str(a.path), str(a.scope) ?? str(a.target))
    case "db_query":
      return join(str(a.db), str(a.operation))
    case "studio_control":
      return join(str(a.action), str(a.target))
    case "agent_op":
      return join(str(a.action), str(a.payload))
    case "task_op":
      return join(str(a.action), str(a.task) ?? str(a.name) ?? str(a.task_id))
    case "review_op":
      return join(str(a.action), str(a.review_id))
    case "ask_user":
      return str(a.question) ?? ""
    case "web_op":
      return str(a.query) ?? join(str(a.action), str(a.url))
    case "bio_fetch":
      return join(str(a.action), str(a.provider), str(a.endpoint) ?? str(a.query))
    default:
      return str(a.action) ?? str(a.query) ?? str(a.path) ?? ""
  }
}
