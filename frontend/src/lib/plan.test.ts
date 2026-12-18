/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  labsProfile: vi.fn(),
  firebaseIdToken: vi.fn(),
}))
vi.mock("@/lib/api", () => ({ api: { labsProfile: mocks.labsProfile } }))
vi.mock("@/lib/firebase", () => ({ firebaseIdToken: mocks.firebaseIdToken }))

import { clearPlanCache, fetchPlan, isPaidPlan, PLAN_TTL_MS } from "./plan"

describe("plan cache", () => {
  beforeEach(() => {
    clearPlanCache()
    vi.useFakeTimers()
    vi.clearAllMocks()
    mocks.firebaseIdToken.mockResolvedValue("token")
    mocks.labsProfile.mockResolvedValue({ doc: { plan: "free" } })
  })
  afterEach(() => vi.useRealTimers())

  it("deduplicates requests and expires after one minute", async () => {
    const first = fetchPlan("u")
    expect(fetchPlan("u")).toBe(first)
    expect(await first).toBe("free")
    mocks.labsProfile.mockResolvedValue({ doc: { plan: "pro" } })
    expect(await fetchPlan("u")).toBe("free")
    vi.advanceTimersByTime(PLAN_TTL_MS)
    expect(await fetchPlan("u")).toBe("pro")
    expect(mocks.labsProfile).toHaveBeenCalledTimes(2)
  })

  it("does not cache failures or missing credentials", async () => {
    mocks.labsProfile.mockRejectedValueOnce(new Error("offline"))
    expect(await fetchPlan("u")).toBeNull()
    expect(await fetchPlan("u")).toBe("free")
    clearPlanCache()
    mocks.firebaseIdToken.mockResolvedValueOnce(null)
    expect(await fetchPlan("u")).toBeNull()
    expect(await fetchPlan("u")).toBe("free")
  })

  it("refreshes on demand and isolates users", async () => {
    await fetchPlan("u")
    mocks.labsProfile.mockResolvedValue({ doc: { plan: "pro" } })
    expect(await fetchPlan("u", true)).toBe("pro")
    expect(await fetchPlan("v")).toBe("pro")
    expect(mocks.labsProfile).toHaveBeenCalledTimes(3)
  })

  it("an invalidated pending lookup cannot overwrite the next user's cache", async () => {
    let resolve!: (v: { doc: { plan: string } }) => void
    mocks.labsProfile.mockImplementationOnce(() => new Promise((r) => { resolve = r }))
    const old = fetchPlan("old")
    await vi.waitFor(() => expect(mocks.labsProfile).toHaveBeenCalledTimes(1))
    clearPlanCache()
    expect(await fetchPlan("new")).toBe("free")
    resolve({ doc: { plan: "pro" } })
    await old
    expect(await fetchPlan("new")).toBe("free")
    expect(mocks.labsProfile).toHaveBeenCalledTimes(2)
  })
})

describe("isPaidPlan", () => {
  it("treats any admin-defined plan id as paid — not just the built-ins", () => {
    expect(isPaidPlan("pro")).toBe(true)
    expect(isPaidPlan("student")).toBe(true)
    expect(isPaidPlan("enterprise")).toBe(true)
    expect(isPaidPlan("test")).toBe(true) // custom admin-created plan
  })

  it("fails closed on free, unresolved, and unlinked plans", () => {
    expect(isPaidPlan("free")).toBe(false)
    expect(isPaidPlan(null)).toBe(false)
  })
})
