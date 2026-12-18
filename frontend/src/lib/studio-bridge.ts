/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Backend → UI command channel for `studio_control`.

 * The backend tool suspends a Pending and publishes `studio_command`
 * on the bus; this bridge runs it through the local surface registry
 * and POSTs the StudioResult back so the tool call resolves with real
 * chrome state (or a typed error). First reply wins — multiple windows
 * racing the same command get a 404 on the losers, which is fine:
 * every window would have applied the same mutation.
 *
 * Returns the unsubscribe — App mounts it once for the session. */

import { api } from "@/lib/api"
import {
  studioControl,
  studioHasTarget,
  studioRegistrySize,
  type StudioResult,
} from "@/lib/studio"
import { subscribeWs } from "@/lib/ws"

interface StudioCommand {
  request_id?: string
  action?: string
  target?: string
  payload?: Record<string, unknown>
}

/* multi-window ownership: a viewer surface only exists in the window
 * that mounted it (a popped-out NGL lives in its own window). Without
 * this, every window answers `target_not_found` and the fastest wrong
 * reply wins before the owning window can respond. Delay the miss a
 * beat so an owner elsewhere replies first; if nothing owns it we
 * still answer — just slower — preserving the honest-failure path. */
const OWNERSHIP_GRACE_MS = 800
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export function initStudioBridge(): () => void {
  return subscribeWs(async (ev) => {
    if (ev.type !== "studio_command") return
    const d = (ev.data ?? {}) as StudioCommand
    if (!d.request_id || !d.action) return
    // actions that can't create their target only a real owner answers;
    // `open`/`list`/`find`/`state` stay racy-free (every window's list
    // is its own truth, and open can mount the surface locally)
    const needsOwner = d.target && d.target.startsWith("ngl:") &&
      (d.action === "call" || d.action === "state" ||
       d.action === "focus" || d.action === "reveal" ||
       d.action === "highlight" || d.action === "close" ||
       d.action === "toggle" || d.action === "resize")
    // a window with an empty registry (a bare popout) answering `list`
    // first poisons the reply with [] — let populated windows win
    const emptyIntrospect = !d.target &&
      (d.action === "list" || d.action === "find" ||
       d.action === "state") &&
      studioRegistrySize() === 0
    if (emptyIntrospect) await sleep(OWNERSHIP_GRACE_MS)
    if (needsOwner && !studioHasTarget(d.target!)) {
      // another window may mount it via `open` — give it the window to
      // answer, then still reply so a true miss doesn't time out
      await sleep(OWNERSHIP_GRACE_MS)
      if (!studioHasTarget(d.target!))
        return  // let the timeout fire — nobody owns this target here
    }
    let result: StudioResult
    try {
      result = await studioControl(d.action, d.target, d.payload)
    } catch (e) {
      result = {
        ok: false,
        error: {
          code: "op_failed",
          message: e instanceof Error ? e.message : String(e),
        },
      }
    }
    try {
      await api.agentStudioResult(d.request_id, result)
    } catch {
      /* answered by another window or timed out — nothing to repair */
    }
  })
}
