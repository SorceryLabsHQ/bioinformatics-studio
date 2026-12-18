/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { describe, expect, it } from "vitest"
import type { AgentMessage } from "@/lib/api"
import { orderMessages } from "./message-order"

const msg = (
  id: number,
  role: AgentMessage["role"],
  created_at = "",
  meta: object | null = null
) =>
  ({
    id,
    session_id: "s",
    role,
    content: role === "assistant" ? `reply ${id}` : `msg ${id}`,
    tool_calls: null,
    meta,
    created_at,
  }) as AgentMessage

describe("orderMessages", () => {
  it("no mid-turn sends → input order untouched", () => {
    const rows = [
      msg(1, "user", "t0"),
      msg(2, "assistant", "t1"),
      msg(3, "user", "t2"),
      msg(4, "assistant", "t3"),
    ]
    expect(orderMessages(rows).map((m) => m.id)).toEqual([1, 2, 3, 4])
  })

  it("a WAITING row (queued, not yet read) sits at the tail — never at its send position", () => {
    /* no live mirror (reload mid-wait) and no started_at yet — the
     * row used to sort by created_at (send time, mid-turn), where
     * summarizeTurns split the running turn's stats on an invisible
     * row. Its turn comes NEXT, so it belongs after everything */
    const disp = orderMessages([
      msg(1, "user", "10:00:00"),
      msg(2, "assistant", "10:00:05"),
      msg(3, "user", "10:00:06", { queued: true }),
      msg(4, "assistant", "10:00:30"),
    ])
    expect(disp.map((m) => m.id)).toEqual([1, 2, 4, 3])
  })

  it("two waiting rows keep send order at the tail", () => {
    const disp = orderMessages([
      msg(1, "user", "10:00:00"),
      msg(2, "user", "10:00:01", { queued: true }),
      msg(3, "user", "10:00:02", { queued: true }),
      msg(4, "assistant", "10:00:30"),
    ])
    expect(disp.map((m) => m.id)).toEqual([1, 4, 2, 3])
  })

  it("a deferred bubble re-pins to its read point after the last row", () => {
    const disp = orderMessages([
      msg(1, "user", "10:00:00"),
      msg(2, "user", "10:00:01",
          { queued: true, started_at: "10:00:09" }),
      msg(3, "assistant", "10:00:05"),
    ])
    expect(disp.map((m) => m.id)).toEqual([1, 3, 2])
  })

  it("same-second pickup: the tie still puts queued bubbles AFTER the row they tied", () => {
    /* REAL transcript shape (live probe): timestamps are second-
     * resolution — started_at of the pickup ties the previous turn's
     * last row. Without the tie-break the stable sort leaves the
     * queued bubbles at SEND position and every stats turn collapses
     * into the last reply. */
    const disp = orderMessages([
      msg(1, "user", "03:33:05", { started_at: "03:33:05" }),
      msg(2, "user", "03:33:05",
          { queued: true, started_at: "03:33:36" }),
      msg(3, "user", "03:33:06",
          { queued: true, started_at: "03:33:49" }),
      msg(4, "assistant", "03:33:36"),
      msg(5, "assistant", "03:33:49"),
    ])
    expect(disp.map((m) => m.id)).toEqual([1, 4, 2, 5, 3])
  })

  it("read_after anchors the opener between the previous turn's last row and its own turn's first row on a tie", () => {
    /* started_at alone can't split same-second rows: the previous
     * turn's tail AND the new turn's first row can both tie the
     * pickup. read_after (last history id at the read) is exact —
     * ids at/below it stay before the bubble, ids above go after.
     * Without it the prompt lands UNDER its own turn's first card. */
    const disp = orderMessages([
      msg(1, "user", "10:00:00"),
      msg(2, "assistant", "10:00:10"),
      msg(3, "user", "10:00:15",
          { queued: true, started_at: "10:00:30", read_after: 4 }),
      msg(4, "assistant", "10:00:30"),
      msg(5, "assistant", "10:00:30"),
    ])
    expect(disp.map((m) => m.id)).toEqual([1, 2, 4, 3, 5])
  })

  it("shared admission: queued rows stamped by the same read merge into the oldest's turn", () => {
    /* pre-fix transcripts (or a backend batch-read) stamp two queued
     * rows with the SAME started_at — they shared one turn, so the
     * later one merges rather than opening an empty stats turn */
    const disp = orderMessages([
      msg(1, "user", "03:33:05", { started_at: "03:33:05" }),
      msg(2, "user", "03:33:05",
          { queued: true, started_at: "03:33:36" }),
      msg(3, "user", "03:33:06",
          { queued: true, started_at: "03:33:36" }),
      msg(4, "assistant", "03:33:36"),
      msg(5, "assistant", "03:33:49"),
    ])
    expect(disp.map((m) => m.id)).toEqual([1, 4, 2, 3, 5])
    const merged = disp.find((m) => m.id === 3)
    expect(merged?.meta?.steered).toBe(true)
    expect(disp.find((m) => m.id === 2)?.meta?.steered).toBeUndefined()
  })

  it("a live-steered row gets meta.steered stamped for stats merging", () => {
    const disp = orderMessages([
      msg(1, "user", "t0"),
      msg(2, "assistant", "t1"),
      msg(3, "user", "t2", { started_at: "t3" }),
      msg(4, "assistant", "t4"),
    ], [3])
    expect(disp.map((m) => m.id)).toEqual([1, 2, 3, 4])
    expect(disp.find((m) => m.id === 3)?.meta?.steered).toBe(true)
  })

  it("system nudges never pin", () => {
    const disp = orderMessages([
      msg(1, "user", "t0"),
      msg(2, "assistant", "t1"),
      msg(3, "user", "t2", { system_nudge: true, started_at: "t3" }),
      msg(4, "assistant", "t4"),
    ])
    expect(disp.map((m) => m.id)).toEqual([1, 2, 3, 4])
  })
})
