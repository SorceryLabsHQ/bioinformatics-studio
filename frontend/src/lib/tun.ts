/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Remote-access tunnel client — rides the sorcery-relay WS protocol so
 * the plain Studio SPA can run anywhere and reach a desktop backend
 * through its outbound reg socket (no inbound port, no third-party
 * tunnel). The relay side (sorcery-relay-server) is a dumb splice; the
 * desktop peer (backend/app/core/remote_peer.py) executes requests
 * against the local backend over httpx.
 *
 * Frame contract (payload inside relay {t:"f", s, d} frames):
 *   client->peer : {"rid", "method", "path", "headers", "body"=b64}
 *   peer->client : {"rid", "status", "headers", "body"=b64, "fin"}
 *   websocket mux: {"ws":"open"|"msg"|"close", "rid", "path"|"data"|"bin"=b64}
 *
 * Attach credentials, in preference order:
 *   1. a redeemed relay_code (Ed25519 key-bound, durable — survives
 *      socket drops; minted by /api/remote/pair)
 *   2. a share/QR pair code pasted in a link (single-use — burns on
 *      attach, so it only carries the FIRST attach; the pair redeem
 *      upgrades it to a relay_code)
 *   3. the owner's Firebase id_token (tun uid must equal reg uid —
 *      i.e. you're the desktop's owner signing in)
 */

import { firebaseIdToken } from "@/lib/firebase"

export type TunParsed = { http: string; ws: string; deviceId: string }

/** Parse http(s)://host/tun/<device_id> (ws(s):// accepted). Null when
 *  the URL isn't a relay tunnel link — or when it's PLAINTEXT on a
 *  non-loopback host: pair codes and the owner's Firebase id_token
 *  ride the hello frame, so ws:// to a remote host leaks credentials.
 *  allowPlaintext relaxes the plaintext rule and defaults to vite's
 *  DEV flag — a scripts/dev.sh frontend signs in with emulator
 *  credentials and the LAN docker mesh relay has no TLS, so dev links
 *  like http://10.0.0.2:9200/tun/<id> must parse there. Production
 *  builds compile the default to `false` and keep the strict rule. */
export function parseTunUrl(
  url: string,
  allowPlaintext: boolean = import.meta.env.DEV
): TunParsed | null {
  const m = /^([a-z]+):\/\/([^/]+)\/tun\/([A-Za-z0-9_-]+)\/?$/i.exec(
    url.trim().replace(/\/+$/, "")
  )
  if (!m) return null
  const proto = m[1].toLowerCase()
  const secure = proto === "https" || proto === "wss"
  const host = m[2].split(":")[0].toLowerCase()
  const loopback =
    host === "localhost" || host === "127.0.0.1" || host === "::1"
  if (!secure && !loopback && !allowPlaintext) return null
  const http = `${secure ? "https" : "http"}://${m[2]}/tun/${m[3]}`
  const ws = `${secure ? "wss" : "ws"}://${m[2]}/tun/${m[3]}`
  return { http, ws, deviceId: m[3] }
}

/* -- device identity: a persistent Ed25519 keypair ----------------------
 * The pair-redeem mints a session token bound to fp=sha256(pubkey)[:16]
 * and pushes a key-bound relay_code to the relay, so both the token and
 * the re-dial credential are useless without this keypair. Persisted as
 * JWKs — this IS the device credential, same weight as the QR itself. */

const KEY_KEY = "sorcery-tun-key"
const CODE_KEY = "sorcery-tun-code"   // share/QR code awaiting redeem
const CRED_KEY = "sorcery-tun-cred"   // bound relay_code + keypair

type DeviceKey = { pub: string; priv: JsonWebKey; fp: string }
type BoundCred = { code: string; pub: string; priv: JsonWebKey; fp: string }

function b64u8(buf: ArrayBuffer | Uint8Array): string {
  const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf)
  let s = ""
  for (let i = 0; i < u8.length; i += 0x8000)
    s += String.fromCharCode(...u8.subarray(i, i + 0x8000))
  return btoa(s)
}
function u8b64(s: string): Uint8Array {
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0))
}
async function sha256hex(buf: ArrayBuffer): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", buf)
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("")
}

export async function deviceKey(): Promise<DeviceKey | null> {
  try {
    const raw = localStorage.getItem(KEY_KEY)
    if (raw) return JSON.parse(raw) as DeviceKey
    const kp = (await crypto.subtle.generateKey(
      { name: "Ed25519" }, true, ["sign", "verify"]
    )) as CryptoKeyPair
    const pub = b64u8(await crypto.subtle.exportKey("raw", kp.publicKey))
    const priv = await crypto.subtle.exportKey("jwk", kp.privateKey)
    const fp = (await sha256hex(u8b64(pub).buffer as ArrayBuffer)).slice(0, 16)
    const k: DeviceKey = { pub, priv, fp }
    localStorage.setItem(KEY_KEY, JSON.stringify(k))
    return k
  } catch {
    return null   // no WebCrypto Ed25519 — bound creds unavailable
  }
}

async function sign(priv: JsonWebKey, msg: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "jwk", priv, { name: "Ed25519" }, false, ["sign"])
  return b64u8(
    await crypto.subtle.sign({ name: "Ed25519" }, key,
                             new TextEncoder().encode(msg)))
}

/* share/QR code carried in a pasted tunnel link (?code=…) — burned by
 * the relay on first attach, so it's only ever the bootstrap credential */
export const tunCode = {
  get: () => localStorage.getItem(CODE_KEY),
  set: (c: string | null) => {
    if (c) localStorage.setItem(CODE_KEY, c)
    else localStorage.removeItem(CODE_KEY)
  },
}

/** Persist the durable credential /api/remote/pair handed back — the
 *  re-dial hello signs "code:fp:ts" with our keypair (relay verifies
 *  against the bound pubkey, ±5min window). */
export function storeRelayCred(code: string, key: DeviceKey) {
  const c: BoundCred = { code, pub: key.pub, priv: key.priv, fp: key.fp }
  localStorage.setItem(CRED_KEY, JSON.stringify(c))
  tunCode.set(null)          // the bootstrap code is spent
}
export function clearTunCreds() {
  localStorage.removeItem(CRED_KEY)
  localStorage.removeItem(CODE_KEY)
  localStorage.removeItem(KEY_KEY)
}

/* A pasted link points the app at an ARBITRARY relay + desktop — the
 * first sign-in on an unfamiliar backend must be an explicit choice:
 * the Firebase id_token it carries is a valid credential on any
 * sorcery backend for its lifetime, so confirming once per backend
 * blunts the "attacker pastes you a link" identity-harvesting play. */
const TRUST_KEY = "sorcery-trusted-backends"
export const trustedBackends = {
  has: (base: string) => {
    try {
      return (JSON.parse(localStorage.getItem(TRUST_KEY) ?? "[]") as string[])
        .includes(base)
    } catch {
      return false
    }
  },
  add: (base: string) => {
    try {
      const list = JSON.parse(localStorage.getItem(TRUST_KEY) ?? "[]")
      if (!list.includes(base)) list.push(base)
      localStorage.setItem(TRUST_KEY, JSON.stringify(list))
    } catch { /* non-fatal — confirm asks again next sign-in */ }
  },
}

/* hello frames to try in order — auth failure moves to the next */
async function* helloCandidates(): AsyncGenerator<Record<string, unknown>> {
  const key = await deviceKey()
  const raw = localStorage.getItem(CRED_KEY)
  if (raw) {
    try {
      const c = JSON.parse(raw) as BoundCred
      const ts = Math.floor(Date.now() / 1000)
      yield {
        t: "hello", pair: c.code, fp: c.fp,
        sig: await sign(c.priv, `${c.code}:${c.fp}:${ts}`), ts,
        name: "web",
      }
    } catch { /* bad cred json — drop it */ }
  }
  const code = tunCode.get()
  if (code)
    yield { t: "hello", pair: code, ...(key ? { fp: key.fp } : {}), name: "web" }
  const token = await firebaseIdToken().catch(() => null)
  if (token) yield { t: "hello", token, name: "web" }
}

/* -- the client -------------------------------------------------------- */

const ATTACH_TIMEOUT_MS = 8000
const REQ_TIMEOUT_MS = 60000

type PendingReq = {
  acc: { status: number; headers: Record<string, string>; body: string }
  res: (r: PendingRes) => void
  rej: (e: Error) => void
}

type PendingRes = {
  status: number
  headers: Record<string, string>
  body: Uint8Array
}

export class TunClient {
  private readonly wsUrl: string
  private sock: WebSocket | null = null
  private attaching: Promise<void> | null = null
  private sid = ""
  private reqs = new Map<string, PendingReq>()
  private chans = new Map<string, TunSocket>()
  private seq = 0

  constructor(wsUrl: string) {
    this.wsUrl = wsUrl
  }

  /** Attach the tunnel session (hello → opened). Deduped; a dead link
   *  re-attaches on the next call. Throws with the relay's err code. */
  async ensure(): Promise<void> {
    if (this.sock && this.sid) return
    if (!this.attaching) this.attaching = this.attach()
    try {
      await this.attaching
    } finally {
      this.attaching = null
    }
  }

  private async attach(): Promise<void> {
    const hellos: Record<string, unknown>[] = []
    for await (const h of helloCandidates()) hellos.push(h)
    if (!hellos.length)
      throw new Error("no tunnel credential — paste a link with a code or sign in")
    let last = "attach failed"
    for (const hello of hellos) {
      try {
        await this.tryAttach(hello)
        return
      } catch (e) {
        last = e instanceof Error ? e.message : String(e)
        // only an 'auth' rejection is worth trying the next credential
        if (!/auth/i.test(last)) throw e
      }
    }
    throw new Error(last)
  }

  private tryAttach(hello: Record<string, unknown>): Promise<void> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl)
      const timer = setTimeout(() => {
        ws.close()
        reject(new Error("tunnel attach timed out"))
      }, ATTACH_TIMEOUT_MS)
      ws.onopen = () => ws.send(JSON.stringify(hello))
      ws.onmessage = (e) => {
        if (typeof e.data !== "string") return
        let fr: Record<string, unknown>
        try {
          fr = JSON.parse(e.data)
        } catch {
          return
        }
        const t = fr.t as string
        if (t === "opened") {
          clearTimeout(timer)
          this.sock = ws
          this.sid = String(fr.s ?? "")
          ws.onopen = null
          ws.onmessage = (ev) => this.onFrame(ev.data as string)
          ws.onerror = null
          ws.onclose = () => this.tearDown("link closed")
          resolve()
          return
        }
        if (t === "err") {
          clearTimeout(timer)
          ws.close()
          reject(new Error(String(fr.code ?? "attach failed")))
        }
      }
      ws.onerror = () => {
        clearTimeout(timer)
        reject(new Error("relay unreachable"))
      }
      ws.onclose = () => {
        clearTimeout(timer)
        reject(new Error("relay closed the tunnel"))
      }
    })
  }

  private onFrame(raw: string) {
    let fr: Record<string, unknown>
    try {
      fr = JSON.parse(raw)
    } catch {
      return
    }
    const t = fr.t as string
    if (t === "ping") {
      this.sock?.send(JSON.stringify({ t: "pong" }))
      return
    }
    if (t === "kick") return this.tearDown("kicked")
    if (t === "err") return this.tearDown(String(fr.code ?? "error"))
    if (t !== "f" || typeof fr.d !== "string") return
    let req: Record<string, unknown>
    try {
      req = JSON.parse(new TextDecoder().decode(u8b64(fr.d as string)))
    } catch {
      return
    }
    if (req.ws) return this.onWsFrame(req)
    const rid = String(req.rid ?? "")
    const p = this.reqs.get(rid)
    if (!p) return
    const acc = p.acc
    if (typeof req.status === "number") acc.status = req.status
    if (req.headers) acc.headers = req.headers as Record<string, string>
    acc.body += (req.body as string) ?? ""
    if (req.fin !== false) {
      this.reqs.delete(rid)
      p.res({ status: acc.status, headers: acc.headers, body: u8b64(acc.body) })
    }
  }

  private onWsFrame(req: Record<string, unknown>) {
    const rid = String(req.rid ?? "")
    const chan = this.chans.get(rid)
    if (!chan) return
    const op = req.ws as string
    if (op === "open") chan._opened()
    else if (op === "err") chan._failed(String(req.detail ?? "ws failed"))
    else if (op === "msg") {
      if (typeof req.bin === "string") chan._msg(u8b64(req.bin))
      else chan._msg(String(req.data ?? ""))
    } else if (op === "close") {
      chan._closed((req.code as number) ?? 1000)
      this.chans.delete(rid)
    }
  }

  private sendF(inner: Record<string, unknown>) {
    this.sock?.send(JSON.stringify({
      t: "f", d: b64u8(new TextEncoder().encode(JSON.stringify(inner))),
    }))
  }

  async request(
    method: string, path: string,
    headers: Record<string, string>,
    body: string | ArrayBuffer | null,
  ): Promise<PendingRes> {
    await this.ensure()
    this.seq += 1
    const rid = `r${this.seq}`
    const bytes =
      typeof body === "string" ? new TextEncoder().encode(body)
      : body ? new Uint8Array(body)
      : new Uint8Array(0)
    const fut = new Promise<PendingRes>((res, rej) => {
      this.reqs.set(rid, {
        acc: { status: 0, headers: {}, body: "" }, res, rej,
      })
      setTimeout(() => {
        if (this.reqs.delete(rid)) rej(new Error("tunnel request timed out"))
      }, REQ_TIMEOUT_MS)
    })
    this.sendF({
      rid, method, path, headers, body: b64u8(bytes),
    })
    return fut
  }

  /** A real-WebSocket-shaped socket proxied through the tunnel. */
  openWs(path: string): TunSocket {
    this.seq += 1
    const rid = `ws${this.seq}`
    const sock = new TunSocket(this, rid, path)
    this.chans.set(rid, sock)
    return sock
  }

  _sendF = (inner: Record<string, unknown>) => this.sendF(inner)

  private tearDown(reason: string) {
    const ws = this.sock
    this.sock = null
    this.sid = ""
    try {
      ws?.close()
    } catch { /* already dead */ }
    for (const [, p] of this.reqs) p.rej(new Error(`tunnel lost: ${reason}`))
    this.reqs.clear()
    for (const [, c] of this.chans) c._closed(1006)
    this.chans.clear()
  }

  close() {
    this.tearDown("closed by client")
  }
}

/* -- TunSocket: WebSocket-shaped, proxied through a tunnel session ------ */

export class TunSocket {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSING = 2
  static readonly CLOSED = 3
  readonly CONNECTING = 0
  readonly OPEN = 1
  readonly CLOSING = 2
  readonly CLOSED = 3
  readyState = 0
  binaryType: "blob" | "arraybuffer" = "blob"
  onopen: ((e: Event) => void) | null = null
  onmessage: ((e: MessageEvent) => void) | null = null
  onclose: ((e: CloseEvent) => void) | null = null
  onerror: ((e: Event) => void) | null = null

  private client: TunClient
  private rid: string

  constructor(client: TunClient, rid: string, path: string) {
    this.client = client
    this.rid = rid
    client.ensure().then(
      () => client._sendF({ ws: "open", rid, path, headers: {} }),
      (e) => this._failed(e instanceof Error ? e.message : "attach failed"),
    )
  }

  _opened() {
    this.readyState = 1
    this.onopen?.(new Event("open"))
  }
  _failed(detail: string) {
    this.readyState = 3
    this.onerror?.(new Event("error"))
    this.onclose?.(new CloseEvent("close", { code: 1011, reason: detail }))
  }
  _msg(data: string | Uint8Array) {
    const d = data instanceof Uint8Array
      ? this.binaryType === "blob"
        ? new Blob([data.buffer as ArrayBuffer])
        : data.buffer as ArrayBuffer
      : data
    this.onmessage?.(new MessageEvent("message", { data: d }))
  }
  _closed(code: number) {
    if (this.readyState === 3) return
    this.readyState = 3
    this.onclose?.(new CloseEvent("close", { code }))
  }

  send(data: string | ArrayBuffer | ArrayBufferView) {
    if (this.readyState !== 1) return
    if (typeof data === "string") {
      this.client._sendF({ ws: "msg", rid: this.rid, data })
    } else {
      const u8 = data instanceof ArrayBuffer
        ? new Uint8Array(data)
        : new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      this.client._sendF({ ws: "msg", rid: this.rid, bin: b64u8(u8) })
    }
  }

  close() {
    if (this.readyState >= 2) return
    this.readyState = 2
    this.client._sendF({ ws: "close", rid: this.rid })
    this._closed(1000)
  }
}
