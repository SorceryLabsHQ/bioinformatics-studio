/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Sorcery Hub window state — shared across the three tabs.

 *   status    — hub service reachability + the caller's hub sign-in
 *   installed — packs installed into THIS sorcery user's node scope
 *               (local data — works even when the registry is offline)
 *
 * One store instance per window; the hub window mounts refresh() on
 * open. Tokens never live here — the backend proxy holds them. */

import { create } from "zustand"
import {
  api,
  type HubInstalledPack,
  type HubStatus,
} from "@/lib/api"
import { firebaseIdToken } from "@/lib/firebase"

export type HubTab = "browse" | "installed" | "mine" | "generate"

/* One silent Firebase→hub exchange per window load — set on the FIRST
 * attempt (success or failure) so a refused exchange can't retry-loop
 * on every status poll, and on explicit sign-out so a logout isn't
 * instantly undone by the next refresh. A refused exchange leaves the
 * signed-out view; the auth dialog still surfaces the real error. */
let autoAuthTried = false

interface HubState {
  status: HubStatus | null
  installed: HubInstalledPack[]
  statusError: string | null
  refreshStatus: () => Promise<void>
  refreshInstalled: () => Promise<void>
  signOut: () => Promise<void>
}

/** Opens the standalone hub UI (?hub-window=1) in a new browser tab —
 * same origin, same app session; the workbench stays untouched. */
export function openHubWindow() {
  window.open(
    `${location.origin}${location.pathname}?hub-window=1`,
    "_blank",
    "noopener",
  )
}

export const useHub = create<HubState>((set) => ({
  status: null,
  installed: [],
  statusError: null,

  refreshStatus: async () => {
    try {
      let status = await api.hubStatus()
      if (status.reachable && !status.signed_in && !autoAuthTried) {
        autoAuthTried = true
        const token = await firebaseIdToken().catch(() => null)
        if (token) {
          try {
            await api.hubFirebase(token)
            status = await api.hubStatus()
          } catch {
            /* refused (no Labs doc, firebase off hub-side) — stay
             * signed out; the dialog can still show the real error */
          }
        }
      }
      set({ status, statusError: null })
    } catch (e) {
      set({ statusError: e instanceof Error ? e.message : "status failed" })
    }
  },

  refreshInstalled: async () => {
    try {
      const d = await api.hubInstalled()
      set({ installed: d.packs })
    } catch {
      // a failed refresh keeps the last-known set rather than flashing empty
    }
  },

  signOut: async () => {
    autoAuthTried = true
    try {
      await api.hubLogout()
    } catch {
      /* even if the hub is down, drop the local sign-in projection */
    }
    set((s) => ({
      status: s.status
        ? { ...s.status, signed_in: false, username: null }
        : s.status,
    }))
  },
}))

export function isInstalled(installed: HubInstalledPack[], id: string): boolean {
  return installed.some((p) => p.id === id)
}
