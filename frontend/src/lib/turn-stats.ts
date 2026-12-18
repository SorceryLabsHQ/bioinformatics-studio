/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import type { AgentMessage, AgentModelInfo } from "@/lib/api"

export function cacheActivity(messages: AgentMessage[], model: string | null) {
  let latest: { at: number; kind: "hit" | "write" } | null = null
  for (const message of messages) {
    if (message.role !== "assistant" || message.meta?.model !== model) continue
    const usage = message.meta?.usage
    const kind = (usage?.cached_tokens ?? 0) > 0
      ? "hit" : (usage?.cache_write_tokens ?? 0) > 0 ? "write" : null
    if (!kind) continue
    const stamp = message.created_at.replace(" ", "T")
    const at = Date.parse(/(?:Z|[+-]\d\d:\d\d)$/i.test(stamp) ? stamp : `${stamp}Z`)
    if (Number.isFinite(at) && (!latest || at >= latest.at)) latest = { at, kind }
  }
  return latest
}

export function cacheAge(at: number, now: number): string {
  const seconds = Math.max(0, Math.floor((now - at) / 1000))
  if (seconds < 60) return `${seconds}s`
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ${Math.floor(seconds / 60) % 60}m`
  return `${Math.floor(seconds / 86400)}d ${Math.floor(seconds / 3600) % 24}h`
}

export function priceClock(status: NonNullable<AgentModelInfo["pricing_status"]>, now: number) {
  if (now >= status.expires_at * 1000) return "prices expired"
  if (now >= status.refresh_at * 1000) return "price refresh pending"
  return `prices refresh in ${cacheAge(now, status.refresh_at * 1000)}`
}

/** One task's totals — a turn runs from a real user message to the
 *  next one. Every model step persists its own assistant row with that
 *  call's usage, so the task's tokens are the SUM across its rows
 *  (prompt_tokens re-counts the resent prompt each step — that's the
 *  billed figure; cached is a subset of it). */
export interface TurnInfo {
  /** created_at of the user message that opened the turn ("" when
   *  the history starts mid-turn) */
  startedAt: string
  /** assistant rows = model steps the task took */
  steps: number
  input: number
  output: number
  /** null = no step reported cache usage (provider doesn't) */
  cached: number | null
  /** settled gateway charge summed across the turn's calls, in
   *  millicredits (÷1000 = credits); null = no step reported one
   *  (direct z.ai/ollama spend no Sorcery credits) */
  chargedMc: number | null
  /** created_at of the user message when it was queued mid-turn — the
   *  send time, vs startedAt (when the task actually began) */
  queuedAt: string | null
}

const fresh = (startedAt = "", queuedAt: string | null = null): TurnInfo => ({
  startedAt,
  steps: 0,
  input: 0,
  output: 0,
  cached: null,
  chargedMc: null,
  queuedAt,
})

/** Group a transcript into turns. `finalIds` are each turn's last
 *  assistant reply with prose (mid-turn tool-call segments never
 *  qualify), `info` maps that id to the turn's totals, `lastFinal` is
 *  the newest turn's final reply. Loop-internal system nudges persist
 *  as user rows but never open a turn — neither do queued steers: the
 *  model consumes them inside the running turn, so the task's stats
 *  belong to the turn they steered, not a phantom split.
 *
 *  `waitingUserIds` = rows still queued for a FUTURE turn (sent
 *  mid-turn, not yet read). They render in the QueuePanel, not the
 *  transcript — letting them close the running turn's stats early
 *  nulls lastFinal, which defeats the mid-turn stats guard and pops
 *  the stats row up while the turn is still streaming. Skip them;
 *  once the model reads one it carries started_at and joins this set
 *  no longer, opening its own turn like any opener. */
export function summarizeTurns(
  messages: AgentMessage[],
  waitingUserIds?: ReadonlySet<number>
): {
  finalIds: Set<number>
  info: Map<number, TurnInfo>
  lastFinal: AgentMessage | null
} {
  const finalIds = new Set<number>()
  const info = new Map<number, TurnInfo>()
  let cur = fresh()
  let final: AgentMessage | null = null
  const close = () => {
    if (!final) return
    finalIds.add(final.id)
    info.set(final.id, cur)
  }
  for (const m of messages) {
    if (m.role === "user" && !m.meta?.system_nudge && !m.meta?.steered
        && !waitingUserIds?.has(m.id)) {
      close()
      final = null
      // queued steer: the task starts when the loop picks the message
      // up (started_at), not when it was typed. Every opener carries
      // started_at (stamped when read) — only a QUEUED send shows
      // "Queued at", else every turn would claim it waited
      cur = fresh(
        m.meta?.started_at ?? m.created_at,
        m.meta?.queued && m.meta?.started_at ? m.created_at : null
      )
    } else if (m.role === "assistant") {
      cur.steps++
      const u = m.meta?.usage
      if (u) {
        cur.input += u.prompt_tokens ?? 0
        cur.output += u.eval_tokens ?? 0
        if (u.cached_tokens != null)
          cur.cached = (cur.cached ?? 0) + u.cached_tokens
        if (u.charged_mc != null)
          cur.chargedMc = (cur.chargedMc ?? 0) + u.charged_mc
      }
      if (m.content.trim() !== "") final = m
    }
  }
  close()
  return { finalIds, info, lastFinal: final }
}
