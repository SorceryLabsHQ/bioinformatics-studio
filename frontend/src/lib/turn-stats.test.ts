/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { describe, expect, it } from "vitest"
import type { AgentMessage } from "@/lib/api"
import { summarizeTurns } from "./turn-stats"

const msg = (
  id: number,
  role: AgentMessage["role"],
  content: string,
  created_at = "",
  meta: object | null = null
) =>
  ({
    id,
    session_id: "s",
    role,
    content,
    tool_calls: null,
    meta,
    created_at,
  }) as AgentMessage

const usage = (p: number, e: number, c?: number) => ({
  usage: { prompt_tokens: p, eval_tokens: e, cached_tokens: c },
})

describe("summarizeTurns", () => {
  it("sums tokens + steps across a turn's model calls (real chat shape)", () => {
    // 4 calls, as measured in a live session: per-call usage is NOT
    // the task's usage
    const { finalIds, info, lastFinal } = summarizeTurns([
      msg(1, "user", "go", "2026-11-02 13:35:25"),
      msg(2, "assistant", "", "", usage(17176, 296, 13440)),
      msg(3, "tool", "x"),
      msg(4, "assistant", "", "", usage(17558, 256, 13504)),
      msg(5, "assistant", "", "", usage(17982, 309, 13504)),
      msg(6, "assistant", "done", "", usage(21600, 791, 16640)),
    ])
    expect([...finalIds]).toEqual([6])
    expect(lastFinal?.id).toBe(6)
    expect(info.get(6)).toEqual({
      startedAt: "2026-11-02 13:35:25",
      steps: 4,
      input: 74316,
      output: 1652,
      cached: 57088,
      chargedMc: null,
      queuedAt: null,
    })
  })

  it("sums charged_mc across a turn's calls; null when none report", () => {
    const { info } = summarizeTurns([
      msg(1, "user", "a", "t1"),
      msg(2, "assistant", "", "",
          { usage: { prompt_tokens: 10, eval_tokens: 1,
                     charged_mc: 12000 } }),
      msg(3, "assistant", "done", "",
          { usage: { prompt_tokens: 20, eval_tokens: 2,
                     charged_mc: 3000 } }),
    ])
    expect(info.get(3)?.chargedMc).toBe(15000)
    // a mixed turn (direct z.ai step among gateway ones) still sums
    // the calls that did report — null would hide real spend
    const { info: partial } = summarizeTurns([
      msg(1, "user", "a", "t1"),
      msg(2, "assistant", "", "", usage(10, 1)),
      msg(3, "assistant", "done", "",
          { usage: { prompt_tokens: 20, eval_tokens: 2,
                     charged_mc: 3000 } }),
    ])
    expect(partial.get(3)?.chargedMc).toBe(3000)
  })

  it("keeps turns separate; mid-turn prose is never final", () => {
    const { finalIds, info } = summarizeTurns([
      msg(1, "user", "a", "t1"),
      msg(2, "assistant", "let me check", "", usage(10, 1)),
      msg(3, "assistant", "answer a", "", usage(20, 2)),
      msg(4, "user", "b", "t2"),
      msg(5, "assistant", "answer b", "", usage(30, 3)),
    ])
    expect([...finalIds]).toEqual([3, 5])
    expect(info.get(3)).toMatchObject({ startedAt: "t1", steps: 2, input: 30 })
    expect(info.get(5)).toMatchObject({ startedAt: "t2", steps: 1, input: 30 })
  })

  it("cached stays null when the provider never reports it", () => {
    const { info } = summarizeTurns([
      msg(1, "user", "a"),
      msg(2, "assistant", "ok", "", usage(5, 1)),
    ])
    expect(info.get(2)?.cached).toBeNull()
  })

  it("a system nudge does not open a new turn", () => {
    const { finalIds } = summarizeTurns([
      msg(1, "user", "a"),
      msg(2, "assistant", "", "", usage(1, 1)),
      msg(3, "user", "(nudge)", "", { system_nudge: true }),
      msg(4, "assistant", "final", "", usage(1, 1)),
    ])
    expect([...finalIds]).toEqual([4])
  })

  it("queued steer: turn starts at pickup (started_at), send stays visible", () => {
    const { info } = summarizeTurns([
      msg(1, "user", "queued while busy", "2026-11-02 16:00:00",
          { queued: true, started_at: "2026-11-02 16:03:00" }),
      msg(2, "assistant", "done", "", usage(5, 1)),
    ])
    const t = info.get(2)
    expect(t?.startedAt).toBe("2026-11-02 16:03:00")
    expect(t?.queuedAt).toBe("2026-11-02 16:00:00")
  })

  it("started_at alone is not a queue — normal openers get it stamped too", () => {
    // the loop stamps started_at on EVERY user row it reads; without
    // the queued flag there is no send-time to report
    const { info } = summarizeTurns([
      msg(1, "user", "a", "t1", { started_at: "t1s" }),
      msg(2, "assistant", "ok", "", usage(5, 1)),
    ])
    const t = info.get(2)
    expect(t?.startedAt).toBe("t1s")
    expect(t?.queuedAt).toBeNull()
  })

  it("a normal message has no queuedAt", () => {
    const { info } = summarizeTurns([
      msg(1, "user", "a", "t1"),
      msg(2, "assistant", "ok", "", usage(1, 1)),
    ])
    expect(info.get(2)?.queuedAt).toBeNull()
  })

  it("no final reply yet (user just sent) → lastFinal null", () => {
    const { finalIds, lastFinal } = summarizeTurns([
      msg(1, "user", "a"),
      msg(2, "assistant", "ok", "", usage(1, 1)),
      msg(3, "user", "b"),
    ])
    expect([...finalIds]).toEqual([2])
    expect(lastFinal).toBeNull()
  })

  it("a waiting row is invisible to stats — it must not close the running turn early", () => {
    /* the orderMessages contract: an unread queued row sorts AFTER
     * everything. If summarizeTurns treated it as a boundary anyway,
     * the running turn's stats would close mid-stream, lastFinal
     * would go null, and the mid-turn stats guard would never match
     * — the stats row pops up while the turn is still generating.
     * Skipped rows rejoin as openers once the model reads them
     * (meta.started_at drops them from the waiting set). */
    const rows = [
      msg(1, "user", "run it", "10:00:00"),
      msg(2, "assistant", "step one", "10:00:05", usage(10, 2)),
      msg(4, "assistant", "final", "10:00:30", usage(20, 4)),
      msg(3, "user", "waiting", "10:00:06", { queued: true }),
    ]
    const { finalIds, info, lastFinal } = summarizeTurns(
      rows, new Set([3])
    )
    expect([...finalIds]).toEqual([4])
    expect(info.get(4)?.steps).toBe(2)
    expect(info.get(4)?.input).toBe(30)
    // the running turn's final is still the last final — the stats
    // guard keeps its actions hidden until turn_end
    expect(lastFinal?.id).toBe(4)
  })
})
