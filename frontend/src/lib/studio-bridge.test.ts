/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { StudioResult } from "@/lib/studio"

type Handler = (ev: { type: string; data: unknown }) => void

const mocks = vi.hoisted(() => ({
  post: vi.fn(
    async (_requestId: string, _result: unknown) =>
      ({ ok: true }) as { ok: boolean }
  ),
  control: vi.fn(
    async (): Promise<StudioResult> => ({ ok: true, result: { x: 1 } })
  ),
  has: vi.fn((_t: string) => false),
  size: vi.fn(() => 3),
}))
const { post, control, has, size } = mocks
let handler: Handler | null = null

vi.mock("@/lib/ws", () => ({
  subscribeWs: vi.fn((h: Handler) => {
    handler = h
    return () => {}
  }),
}))
vi.mock("@/lib/api", () => ({ api: { agentStudioResult: mocks.post } }))
vi.mock("@/lib/studio", () => ({
  studioControl: mocks.control,
  studioHasTarget: mocks.has,
  studioRegistrySize: mocks.size,
}))

import { initStudioBridge } from "@/lib/studio-bridge"

const cmd = (data: object) =>
  handler?.({ type: "studio_command", data })

describe("studio bridge", () => {
  beforeEach(() => {
    handler = null
    post.mockClear()
    control.mockClear()
    has.mockClear().mockReturnValue(false)
    size.mockClear().mockReturnValue(3)
    initStudioBridge()
  })

  it("runs studio_command through the registry and POSTs the result", async () => {
    has.mockReturnValue(true) // this window owns the viewer
    cmd({
      request_id: "sc-1", action: "call", target: "ngl:v1",
      payload: { op: "snapshot" },
    })
    await vi.waitFor(() => expect(post).toHaveBeenCalled())
    expect(control).toHaveBeenCalledWith("call", "ngl:v1", { op: "snapshot" })
    expect(post).toHaveBeenCalledWith("sc-1", { ok: true, result: { x: 1 } })
  })

  it("a non-owner window stays silent on an unowned ngl call", async () => {
    cmd({
      request_id: "sc-2", action: "call", target: "ngl:v1",
      payload: { op: "snapshot" },
    })
    // the owning window answers in its own time — we never should
    await new Promise((r) => setTimeout(r, 1000))
    expect(control).not.toHaveBeenCalled()
    expect(post).not.toHaveBeenCalled()
  })

  it("answers once the target mounts during the grace period", async () => {
    has.mockReturnValueOnce(false).mockReturnValue(true)
    cmd({
      request_id: "sc-3", action: "call", target: "ngl:v1",
      payload: { op: "rotate" },
    })
    await vi.waitFor(() => expect(post).toHaveBeenCalled(),
      { timeout: 3000 })
    expect(control).toHaveBeenCalled()
  })

  it("non-ngl commands are unaffected by ownership", async () => {
    cmd({
      request_id: "sc-4", action: "toggle", target: "panel:left",
      payload: {},
    })
    await vi.waitFor(() => expect(post).toHaveBeenCalled())
    expect(control).toHaveBeenCalledWith("toggle", "panel:left", {})
  })

  it("an empty-registry window defers list replies to populated ones", async () => {
    size.mockReturnValue(0)
    cmd({ request_id: "sc-6", action: "list" })
    // the grace elapses, then it still answers — its empty registry is
    // this window's truth if nothing more populated speaks first
    await new Promise((r) => setTimeout(r, 1000))
    expect(post).toHaveBeenCalledWith("sc-6", { ok: true, result: { x: 1 } })
  })

  it("reports a thrown dispatch as a typed error, still replying", async () => {
    has.mockReturnValue(true)
    control.mockRejectedValueOnce(new Error("boom"))
    cmd({ request_id: "sc-5", action: "open", target: "settings" })
    await vi.waitFor(() => expect(post).toHaveBeenCalled())
    const [rid, result] = post.mock.calls[0] as [string, StudioResult]
    expect(rid).toBe("sc-5")
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe("op_failed")
    expect(result.error?.message).toBe("boom")
  })

  it("ignores unrelated events and malformed commands", async () => {
    handler?.({ type: "agent.delta", data: { text: "hi" } })
    handler?.({ type: "studio_command", data: { action: "state" } }) // no rid
    await Promise.resolve()
    expect(control).not.toHaveBeenCalled()
    expect(post).not.toHaveBeenCalled()
  })
})
