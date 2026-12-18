/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Session channel client — one /ws connection, fanout to subscribers,
   auto-reconnect with backoff. The backend owns state; reconnect replays
   via REST, this stream is the live signal (files.changed, …). */

import { authToken, createWs, wsBase, type WsLike } from "@/lib/api"

export type WsEvent = { type: string; data: unknown }
type Handler = (event: WsEvent) => void

const handlers = new Set<Handler>()
let socket: WsLike | null = null
let retryMs = 500
let closedByUs = false

/** One throwing subscriber must not starve the rest — each handler is
 *  isolated so a buggy listener can't silently swallow the frame for
 *  everyone behind it in the set. */
function fanout(event: WsEvent) {
  for (const h of handlers) {
    try {
      h(event)
    } catch (e) {
      console.error("[ws] subscriber threw", e)
    }
  }
}

function connect() {
  if (socket) return
  // backend requires the bearer as a query param — browser WS has no
  // header channel; reconnect picks up a fresh token after login.
  // wsBase honors the admin's backend override (Settings → Integrations)
  // and createWs tunnels through the relay when it's a /tun/ link.
  const token = authToken.get() ?? ""
  socket = createWs(
    `${wsBase()}/ws?token=${encodeURIComponent(token)}`
  )

  socket.onmessage = (e) => {
    try {
      fanout(JSON.parse(e.data) as WsEvent)
    } catch {
      /* malformed frame — ignore */
    }
  }
  socket.onopen = () => {
    retryMs = 500
    fanout({ type: "ws.open", data: null })
  }
  socket.onclose = (e) => {
    socket = null
    fanout({ type: "ws.closed", data: null })
    // 4401 = auth rejected — retrying loops forever on a dead token;
    // bounce to login instead of spinning the backoff
    if (e.code === 4401) {
      window.dispatchEvent(new Event("sorcery:unauth"))
      return
    }
    if (!closedByUs && handlers.size > 0) {
      setTimeout(connect, retryMs)
      retryMs = Math.min(retryMs * 2, 10_000)
    }
  }
}

/** True while the channel socket is open — for status indicators that
 *  subscribe after the initial connect (they'd otherwise miss ws.open). */
export function wsConnected(): boolean {
  return socket?.readyState === 1 // OPEN — same constant on TunSocket
}

/** Subscribe to all WS events. Returns an unsubscribe function.
 *  The socket connects lazily on first subscriber and stays up. */
export function subscribeWs(handler: Handler): () => void {
  handlers.add(handler)
  connect()
  return () => {
    handlers.delete(handler)
    if (handlers.size === 0 && socket) {
      closedByUs = true
      socket.close()
      socket = null
      closedByUs = false
    }
  }
}
