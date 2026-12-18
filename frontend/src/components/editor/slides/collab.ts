/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Collab wiring — live deck ops across users (server tier) via
 * POST /api/collab/publish → bus "collab.slides" → /ws fanout.
 * Cross-window same-browser sync already rides workbench backups +
 * BroadcastChannel; this covers different users/machines.
 *
 * Payload: the whole deck JSON (decks are tens of KB; op-level diffing
 * buys nothing at this size and last-writer-wins is honest for v1).
 * Sender echoes are filtered by a per-window client id; dirty docs
 * stash the remote as pendingRemote instead of being clobbered. */

import { apiBase, authToken } from "@/lib/api"
import { subscribeWs } from "@/lib/ws"
import { useSlides } from "./store"
import type { DeckDoc } from "./model/types"

const CLIENT = Math.random().toString(36).slice(2, 10)

let lastSent = 0

/** Fire-and-forget publish; throttled so a drag-commit burst can't
 *  storm the channel. */
/** payload ceiling — collab syncs deck JSON, which embeds image
 *  data-URIs. Beyond this we skip the op (the file itself still saves
 *  to disk; collab degrades gracefully instead of 413-spamming). */
const MAX_OP_JSON = 7 * 1024 * 1024

export function publishDeck(tabId: string, deck: DeckDoc) {
  // tabId is `file:<ws>:<path>` — the path can itself contain colons,
  // so split off the leading two segments only
  const rest = tabId.startsWith("file:") ? tabId.slice(5) : tabId
  const ws = rest.split(":")[0]
  const path = rest.slice(ws.length + 1)
  if (!ws || !path) return
  const body = JSON.stringify({ client: CLIENT, ws, path, deck })
  if (body.length > MAX_OP_JSON) return
  const now = Date.now()
  if (now - lastSent < 300) return
  lastSent = now
  void fetch(`${apiBase()}/api/collab/publish`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${authToken.get() ?? ""}`,
    },
    body: JSON.stringify({ channel: "slides", data: JSON.parse(body) }),
  }).catch(() => {})
}

/** Subscribe once per app lifetime; ops for a deck open in this window
 *  land in applyRemote (adopt when clean, pendingRemote when dirty). */
export function subscribeCollab(): () => void {
  return subscribeWs((ev) => {
    if (ev.type !== "collab.slides") return
    const d = ev.data as { client?: string; ws?: string; path?: string; deck?: DeckDoc }
    if (!d?.deck || d.client === CLIENT) return
    const tabId = `file:${d.ws ?? ""}:${d.path}`
    void tabId
    // find the open tab for this path across panes
    const st = useSlides.getState()
    for (const id of Object.keys(st.docs)) {
      if (id.endsWith(`:${d.path}`)) st.applyRemote(id, d.deck)
    }
  })
}
