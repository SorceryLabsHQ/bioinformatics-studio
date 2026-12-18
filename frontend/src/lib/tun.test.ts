/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/lib/firebase", () => ({
  firebaseIdToken: vi.fn(async () => null),
}))
import { firebaseIdToken } from "@/lib/firebase"

import {
  deviceKey,
  parseTunUrl,
  storeRelayCred,
  TunClient,
  tunCode,
} from "@/lib/tun"

/* Fake relay socket — captures sent frames, relays replies manually. */
class FakeWS {
  static instances: FakeWS[] = []
  static reset() {
    FakeWS.instances = []
  }
  onopen: (() => void) | null = null
  onmessage: ((e: { data: string }) => void) | null = null
  onclose: ((e: { code?: number }) => void) | null = null
  onerror: (() => void) | null = null
  sent: string[] = []
  readyState = 0
  url: string
  constructor(url: string) {
    this.url = url
    FakeWS.instances.push(this)
    queueMicrotask(() => this.onopen?.())
  }
  send(raw: string) {
    this.sent.push(raw)
  }
  close() {
    this.readyState = 3
  }
  recv(obj: unknown) {
    this.onmessage?.({ data: JSON.stringify(obj) })
  }
  lastFrame(): Record<string, unknown> {
    return JSON.parse(this.sent[this.sent.length - 1])
  }
  decoded(): Record<string, unknown> {
    const f = this.lastFrame()
    return JSON.parse(
      new TextDecoder().decode(
        Uint8Array.from(atob(f.d as string), (c) => c.charCodeAt(0))
      )
    )
  }
}

function b64json(inner: Record<string, unknown>): string {
  const bytes = new TextEncoder().encode(JSON.stringify(inner))
  let s = ""
  for (const b of bytes) s += String.fromCharCode(b)
  return btoa(s)
}

const WSS = "wss://relay.example.com/tun/abc123def456"

beforeEach(() => {
  FakeWS.reset()
  localStorage.clear()
  vi.clearAllMocks()
  vi.stubGlobal("WebSocket", FakeWS)
})

describe("parseTunUrl", () => {
  it("parses https and wss tunnel links", () => {
    const a = parseTunUrl("https://relay.example.com/tun/abc123")
    expect(a).toMatchObject({
      http: "https://relay.example.com/tun/abc123",
      ws: "wss://relay.example.com/tun/abc123",
      deviceId: "abc123",
    })
    const b = parseTunUrl("ws://localhost:9200/tun/desk1")
    expect(b?.http).toBe("http://localhost:9200/tun/desk1")
  })

  it("rejects non-tunnel URLs", () => {
    expect(parseTunUrl("https://backend.example.com")).toBeNull()
    expect(parseTunUrl("")).toBeNull()
    expect(parseTunUrl("https://x/tun/")).toBeNull()
  })

  it("rejects plaintext non-loopback links in production mode", () => {
    // tokens ride the hello frame — plaintext past loopback leaks them
    expect(parseTunUrl("http://10.0.0.2:9200/tun/desk1", false)).toBeNull()
    expect(parseTunUrl("ws://192.168.1.10:9200/tun/desk1", false)).toBeNull()
    expect(parseTunUrl("http://relay.example.com/tun/desk1", false)).toBeNull()
    // loopback plaintext stays fine even in production mode
    expect(parseTunUrl("ws://localhost:9200/tun/desk1", false)).not.toBeNull()
    expect(parseTunUrl("http://127.0.0.1:9200/tun/desk1", false)).not.toBeNull()
    // and TLS is always fine
    expect(parseTunUrl("https://relay.example.com/tun/desk1", false)).not.toBeNull()
  })

  it("accepts plaintext LAN mesh links with the dev exception", () => {
    // the dev docker mesh relay has no TLS — scripts/dev.sh frontends
    // sign in with emulator credentials, so plaintext LAN links parse
    const p = parseTunUrl("http://10.0.0.2:9200/tun/desk1", true)
    expect(p).toMatchObject({
      http: "http://10.0.0.2:9200/tun/desk1",
      ws: "ws://10.0.0.2:9200/tun/desk1",
      deviceId: "desk1",
    })
    expect(parseTunUrl("ws://10.0.0.2:9200/tun/desk1", true)).not.toBeNull()
  })
})

describe("TunClient attach", () => {
  it("attaches with the stored pair code and resolves opened", async () => {
    tunCode.set("share-code-1")
    const c = new TunClient(WSS)
    const p = c.ensure()
    await vi.waitFor(() => expect(FakeWS.instances).toHaveLength(1))
    const ws = FakeWS.instances[0]
    expect(ws.url).toBe(WSS)
    const hello = ws.lastFrame()
    expect(hello).toMatchObject({ t: "hello", pair: "share-code-1" })
    ws.recv({ t: "opened", s: "s1" })
    await p // attaches cleanly
  })

  it("falls back to the firebase token when no code is stored", async () => {
    vi.mocked(firebaseIdToken).mockResolvedValue("id-tok")
    const c = new TunClient(WSS)
    const p = c.ensure()
    await vi.waitFor(() => expect(FakeWS.instances).toHaveLength(1))
    FakeWS.instances[0].recv({ t: "opened", s: "s1" })
    await p
    expect(FakeWS.instances[0].lastFrame()).toMatchObject({
      t: "hello", token: "id-tok",
    })
  })

  it("tries the next credential on an auth rejection", async () => {
    vi.mocked(firebaseIdToken).mockResolvedValue("id-tok")
    tunCode.set("burned")
    const c = new TunClient(WSS)
    const p = c.ensure()
    await vi.waitFor(() => expect(FakeWS.instances).toHaveLength(1))
    FakeWS.instances[0].recv({ t: "err", code: "auth" })
    await vi.waitFor(() => expect(FakeWS.instances).toHaveLength(2))
    expect(FakeWS.instances[1].lastFrame()).toMatchObject({
      t: "hello", token: "id-tok",
    })
    FakeWS.instances[1].recv({ t: "opened", s: "s2" })
    await p
  })

  it("rejects when no credential exists at all", async () => {
    vi.mocked(firebaseIdToken).mockResolvedValue(null)
    const c = new TunClient(WSS)
    await expect(c.ensure()).rejects.toThrow(/no tunnel credential/)
  })
})

describe("TunClient.request", () => {
  async function attached() {
    tunCode.set("c")
    const c = new TunClient(WSS)
    const p = c.ensure()
    await vi.waitFor(() => expect(FakeWS.instances).toHaveLength(1))
    FakeWS.instances[0].recv({ t: "opened", s: "s1" })
    await p
    return { c, ws: FakeWS.instances[0] }
  }

  it("sends the request frame and reassembles a chunked reply", async () => {
    const { c, ws } = await attached()
    const res = c.request("GET", "/api/auth/mode", { a: "1" }, null)
    await vi.waitFor(() => expect(ws.lastFrame().t).toBe("f"))
    const inner = ws.decoded()
    expect(inner).toMatchObject({
      method: "GET", path: "/api/auth/mode",
    })
    const rid = inner.rid as string
    const body = btoa("{\"ok\":true}")
    ws.recv({ t: "f", d: b64json({
      rid, status: 200, headers: { "content-type": "application/json" },
      body: body.slice(0, 5), fin: false,
    }) })
    ws.recv({ t: "f", d: b64json({
      rid, status: 200, body: body.slice(5), fin: true,
    }) })
    const r = await res
    expect(r.status).toBe(200)
    expect(new TextDecoder().decode(r.body)).toBe('{"ok":true}')
    expect(r.headers["content-type"]).toBe("application/json")
  })

  it("rejects pending requests when the link dies", async () => {
    const { c, ws } = await attached()
    const res = c.request("GET", "/health", {}, null)
    await vi.waitFor(() => expect(ws.lastFrame().t).toBe("f"))
    ws.onclose?.({})
    await expect(res).rejects.toThrow(/tunnel lost/)
  })
})

describe("TunSocket", () => {
  async function attached() {
    tunCode.set("c")
    const c = new TunClient(WSS)
    const p = c.ensure()
    await vi.waitFor(() => expect(FakeWS.instances).toHaveLength(1))
    FakeWS.instances[0].recv({ t: "opened", s: "s1" })
    await p
    return { c, ws: FakeWS.instances[0] }
  }

  it("opens a proxied channel and pumps messages both ways", async () => {
    const { c, ws } = await attached()
    const s = c.openWs("/ws?token=t")
    const opened = vi.fn()
    const got: unknown[] = []
    s.onopen = () => opened()
    s.onmessage = (e) => got.push(e.data)
    s.binaryType = "arraybuffer"
    await vi.waitFor(() => expect(ws.decoded()).toMatchObject({
      ws: "open", path: "/ws?token=t",
    }))
    const rid = ws.decoded().rid as string
    ws.recv({ t: "f", d: b64json({ ws: "open", rid }) })
    expect(opened).toHaveBeenCalled()
    ws.recv({ t: "f", d: b64json({ ws: "msg", rid, data: '{"type":"x"}' }) })
    ws.recv({ t: "f", d: b64json({ ws: "msg", rid, bin: btoa("\x01\x02") }) })
    expect(got[0]).toBe('{"type":"x"}')
    s.send("ping")
    expect(ws.decoded()).toMatchObject({ ws: "msg", rid, data: "ping" })
    s.close()
    expect(ws.decoded()).toMatchObject({ ws: "close", rid })
  })
})

describe("credential store", () => {
  it("storeRelayCred writes a durable code and clears the bootstrap code", async () => {
    tunCode.set("bootstrap")
    const key = await deviceKey()
    expect(key?.pub).toBeTruthy()
    storeRelayCred("relay-code", key!)
    expect(tunCode.get()).toBeNull()
    expect(localStorage.getItem("sorcery-tun-cred")).toContain("relay-code")
  })
})
