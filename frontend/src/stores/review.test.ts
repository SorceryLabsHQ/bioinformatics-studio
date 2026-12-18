/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Pending-review store — mirrors the server's per-session review set.
   Invariants under test: refresh keys strictly by session_id, the
   agent.review bus event refetches (never carries the set), and the
   accept/reject actions POST before syncing the list. */

import { beforeEach, describe, expect, it, vi } from "vitest"

let wsHandler: ((ev: { type: string; data: unknown }) => void) | null = null
vi.mock("@/lib/ws", () => ({
  subscribeWs: vi.fn((h: (ev: { type: string; data: unknown }) => void) => {
    wsHandler = h
    return () => {}
  }),
}))

const api = vi.hoisted(() => ({
  agentReviews: vi.fn(),
  agentReviewAccept: vi.fn(),
  agentReviewReject: vi.fn(),
  agentReviewAcceptAll: vi.fn(),
  agentReviewRejectAll: vi.fn(),
}))
vi.mock("@/lib/api", () => ({ api }))

import { useReview } from "./review"
import type { ReviewItem } from "@/lib/api"

const item = (id: string, path = `ws:/${id}.py`): ReviewItem => ({
  id,
  ws: "ws1",
  path,
  existed: true,
  created_at: "2025-01-01",
})

function reset() {
  useReview.setState({ pending: {}, wsLive: false })
  wsHandler = null
  vi.clearAllMocks()
  api.agentReviews.mockResolvedValue({ pending: [] })
  api.agentReviewAccept.mockResolvedValue({ ok: true })
  api.agentReviewReject.mockResolvedValue({ ok: true, restored: true })
  api.agentReviewAcceptAll.mockResolvedValue({ accepted: 0 })
  api.agentReviewRejectAll.mockResolvedValue({ rejected: 0, failed: [] })
}

beforeEach(reset)

describe("review store", () => {
  it("refresh loads the pending list for one session only", async () => {
    api.agentReviews.mockResolvedValue({ pending: [item("r1")] })
    await useReview.getState().refresh("s1")
    expect(api.agentReviews).toHaveBeenCalledWith("s1")
    expect(useReview.getState().pending.s1).toHaveLength(1)
    expect(useReview.getState().pending.s2).toBeUndefined()
  })

  it("init subscribes once; agent.review refetches that session", async () => {
    useReview.getState().init()
    useReview.getState().init()
    expect(wsHandler).not.toBeNull()
    api.agentReviews.mockResolvedValue({ pending: [item("r2")] })
    wsHandler?.({ type: "agent.review", data: { session_id: "s1" } })
    await vi.waitFor(() =>
      expect(useReview.getState().pending.s1).toHaveLength(1)
    )
    // events for other sessions (or unrelated events) don't touch s1
    wsHandler?.({ type: "agent.delta", data: { session_id: "s1" } })
    wsHandler?.({ type: "agent.review", data: {} })
    expect(api.agentReviews).toHaveBeenCalledTimes(1)
  })

  it("accept posts the resolution then refetches", async () => {
    useReview.getState().init()
    api.agentReviews
      .mockResolvedValueOnce({ pending: [item("r1"), item("r2")] })
      .mockResolvedValue({ pending: [item("r2")] })
    await useReview.getState().refresh("s1")
    await useReview.getState().accept("s1", "r1")
    expect(api.agentReviewAccept).toHaveBeenCalledWith("s1", "r1")
    expect(useReview.getState().pending.s1?.map((r) => r.id)).toEqual(["r2"])
  })

  it("reject posts the restore then refetches", async () => {
    api.agentReviews.mockResolvedValue({ pending: [] })
    await useReview.getState().reject("s1", "r9")
    expect(api.agentReviewReject).toHaveBeenCalledWith("s1", "r9")
    expect(api.agentReviews).toHaveBeenCalledWith("s1")
  })

  it("accept-all and reject-all hit the bulk endpoints", async () => {
    await useReview.getState().acceptAll("s1")
    expect(api.agentReviewAcceptAll).toHaveBeenCalledWith("s1")
    await useReview.getState().rejectAll("s1")
    expect(api.agentReviewRejectAll).toHaveBeenCalledWith("s1")
  })

  it("a failed fetch leaves the last list in place", async () => {
    api.agentReviews.mockResolvedValueOnce({ pending: [item("r1")] })
    await useReview.getState().refresh("s1")
    api.agentReviews.mockRejectedValue(new Error("down"))
    await useReview.getState().refresh("s1")
    expect(useReview.getState().pending.s1).toHaveLength(1)
  })
})
