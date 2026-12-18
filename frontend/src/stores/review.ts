/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Pending file reviews — the runtime layer for agent writes.
 *
 * Every file-mutating agent tool snapshots the file before writing;
 * the snapshot + new content sit in a per-session review set until a
 * human accepts (keep the write) or rejects (restore the snapshot).
 * This store mirrors the server's pending list keyed by session_id.
 *
 * Backend events:
 *
 *   agent.review {session_id}   the pending set changed — a write
 *                               snapshotted a file, or an accept/
 *                               reject resolved (possibly from another
 *                               window). Never carries the set itself;
 *                               always refetch.
 */

import { create } from "zustand"
import { api, type ReviewItem } from "@/lib/api"
import { subscribeWs } from "@/lib/ws"

interface ReviewStore {
  /** session_id -> pending reviews, loaded on demand per chat */
  pending: Record<string, ReviewItem[]>
  wsLive: boolean

  /** idempotent — subscribe to the review-changed bus once */
  init: () => void
  refresh: (sid: string) => Promise<void>
  accept: (sid: string, rid: string) => Promise<void>
  /** restore the pre-write snapshot — 409 when the file changed
   *  since the snapshot (the POST throws, list stays stale-accurate) */
  reject: (sid: string, rid: string) => Promise<void>
  acceptAll: (sid: string) => Promise<void>
  rejectAll: (sid: string) => Promise<void>
}

export const useReview = create<ReviewStore>((set, get) => ({
  pending: {},
  wsLive: false,

  init: () => {
    if (get().wsLive) return
    subscribeWs((ev) => {
      if (ev.type !== "agent.review") return
      const sid = (ev.data as { session_id?: string } | null)?.session_id
      if (sid) void get().refresh(sid)
    })
    set({ wsLive: true })
  },

  refresh: async (sid) => {
    try {
      const r = await api.agentReviews(sid)
      set((s) => ({ pending: { ...s.pending, [sid]: r.pending } }))
    } catch {
      /* best-effort — the bar just keeps showing the last list */
    }
  },

  accept: async (sid, rid) => {
    await api.agentReviewAccept(sid, rid)
    await get().refresh(sid)
  },

  reject: async (sid, rid) => {
    await api.agentReviewReject(sid, rid)
    await get().refresh(sid)
  },

  acceptAll: async (sid) => {
    await api.agentReviewAcceptAll(sid)
    await get().refresh(sid)
  },

  rejectAll: async (sid) => {
    await api.agentReviewRejectAll(sid)
    await get().refresh(sid)
  },
}))
