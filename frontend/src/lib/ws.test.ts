/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Session-channel fanout — a throwing subscriber is isolated so later
   handlers still see the frame, and a dead handler can't wedge the
   dispatch loop for everyone behind it. */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/lib/api", () => ({
  authToken: { get: () => "tok" },
  wsBase: () => "ws://test",
  createWs: (url: string) => new WebSocket(url),
}))

import { subscribeWs } from "./ws"

class FakeSocket {
  static instances: FakeSocket[] = []
  readyState = 0
  onmessage: ((e: { data: string }) => void) | null = null
  onopen: (() => void) | null = null
  onclose: ((e: { code: number }) => void) | null = null
  url: string
  constructor(url: string) {
    this.url = url
    FakeSocket.instances.push(this)
  }
  close() {}
  send() {}
}

const sock = () => FakeSocket.instances[0]

beforeEach(() => {
  FakeSocket.instances = []
  vi.stubGlobal("WebSocket", FakeSocket)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("subscribeWs fanout", () => {
  it("a throwing handler doesn't starve later subscribers", () => {
    const seen: string[] = []
    const bad = vi.fn(() => {
      throw new Error("boom")
    })
    const err = vi.spyOn(console, "error").mockImplementation(() => {})
    const un1 = subscribeWs(bad)
    const un2 = subscribeWs((e) => seen.push(e.type))
    try {
      sock().onmessage?.({ data: '{"type":"files.changed","data":{}}' })
      expect(bad).toHaveBeenCalledOnce()
      expect(seen).toEqual(["files.changed"])
      // and the next frame still reaches it — the throw didn't unregister
      sock().onmessage?.({ data: '{"type":"x","data":null}' })
      expect(seen).toEqual(["files.changed", "x"])
      expect(err).toHaveBeenCalled()
    } finally {
      un1()
      un2()
    }
  })

  it("same isolation on ws.open", () => {
    const seen: string[] = []
    const un1 = subscribeWs(() => {
      throw new Error("boom")
    })
    vi.spyOn(console, "error").mockImplementation(() => {})
    const un2 = subscribeWs((e) => seen.push(e.type))
    try {
      sock().onopen?.()
      expect(seen).toEqual(["ws.open"])
    } finally {
      un1()
      un2()
    }
  })

  it("malformed frames are ignored", () => {
    const seen: string[] = []
    const un = subscribeWs((e) => seen.push(e.type))
    try {
      sock().onmessage?.({ data: "not json{" })
      expect(seen).toEqual([])
    } finally {
      un()
    }
  })
})
