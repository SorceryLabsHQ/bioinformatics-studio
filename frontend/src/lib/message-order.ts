/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import type { AgentMessage } from "@/lib/api"

/** Display order for the transcript — a message sent mid-turn
 *  persists at SEND position, but the model reads it later
 *  (meta.started_at). Re-pin its bubble to the read point: it lands
 *  right after the previous turn's last row — i.e. under that turn's
 *  stats — instead of splitting the running turn mid-transcript. The
 *  sort is stable; other rows move only when a bubble needs pinning.
 *
 *  Two flavors of mid-turn arrivals —
 *  "deferred": meta.queued — strict-queue openers; they re-pin to
 *    their read point AND still open their own stats turn
 *  "midturn": meta.steered / live queue / structural proof — rows the
 *    model consumed inside the running turn; they re-pin too but get
 *    meta.steered stamped so stats merge into that turn (no stats row
 *    splits mid-stream).
 *
 *  `liveSteered` = the session's live queue ids (messages the model
 *  hasn't consumed yet but may by the next render). */
export function orderMessages(
  messages: AgentMessage[],
  liveSteered: readonly number[] = []
): AgentMessage[] {
  const live = new Set(liveSteered)
  const classify = (i: number): "deferred" | "midturn" | null => {
    const m = messages[i]
    if (m.role !== "user" || m.meta?.system_nudge) return null
    if (m.meta?.queued) return "deferred"
    if (m.meta?.steered || live.has(m.id)) return "midturn"
    const sa = m.meta?.started_at
    if (!sa) return null
    for (let j = i + 1; j < messages.length; j++)
      if (messages[j].created_at && messages[j].created_at < sa)
        return "midturn"
    return null
  }
  let any = false
  const pinned = new Set<number>()
  const pickups = new Set<string>()
  const flagged = messages.map((m, i) => {
    const cls = classify(i)
    if (!cls) return m
    any = true
    pinned.add(m.id)
    if (cls === "deferred") {
      /* rows stamped by the SAME history read shared one admission —
       * only the oldest opens a stats turn; the rest merge into it */
      const sa = m.meta?.started_at
      if (sa && pickups.has(sa))
        return { ...m, meta: { ...(m.meta ?? {}), steered: true } }
      if (sa) pickups.add(sa)
      return m
    }
    if (m.meta?.steered) return m
    return { ...m, meta: { ...(m.meta ?? {}), steered: true } }
  })
  if (!any) return flagged
  /* a queued row still WAITING for its turn has no read point — it
   * belongs at the tail (its turn comes next), never at its send
   * position mid-transcript, where summarizeTurns would split the
   * running turn's stats on an invisible row. Sorts after every
   * timestamp string. */
  const WAITING = "\uffff"
  /* [key, tiebreak] — a pinned bubble's read point routinely ties
   * neighbouring rows (timestamps are second-resolution). meta
   * .read_after is the id of the last row in the pickup's history
   * read: every previous-turn row sits at/below it, every own-turn
   * row above, so the opener lands exactly between them instead of
   * sliding under its own turn's first card. Steered/legacy pins
   * carry no anchor — MAX keeps them last on a tie. */
  const MAX = Number.MAX_SAFE_INTEGER
  const key = (m: AgentMessage): [string, number] => {
    if (!pinned.has(m.id)) return [m.created_at, m.id]
    if (m.meta?.started_at && typeof m.meta?.read_after === "number")
      return [m.meta.started_at, m.meta.read_after + 0.5]
    if (m.meta?.started_at) return [m.meta.started_at, MAX]
    if (m.meta?.queued || live.has(m.id)) return [WAITING, m.id]
    return [m.created_at, m.id]
  }
  return [...flagged].sort((a, b) => {
    const [ka, sa] = key(a)
    const [kb, sb] = key(b)
    if (ka !== kb) return ka < kb ? -1 : 1
    return sa - sb
  })
}
