/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useEffect, useState } from "react"

/* Desktop auto-update bridge — the Electron preload exposes
 * window.sorceryDesktop (see dist/electron main.js+updater.js); the
 * update banner + title-bar badge both render from these pushes.
 * Browsers never have the bridge, so every consumer renders nothing. */

export type UpdateState = {
  status: "idle" | "checking" | "available" | "downloading" | "downloaded" | "error"
  update: { version: string; notes?: string; name?: string; size?: number } | null
  file: string | null
  progress: number
  error: string | null
}

export type UpdateBridge = {
  platform?: string
  appVersion?: () => Promise<string>
  checkForUpdates?: () => Promise<UpdateState>
  downloadUpdate?: () => Promise<UpdateState>
  installUpdate?: () => Promise<boolean>
  getUpdateState?: () => Promise<UpdateState>
  onUpdateStatus?: (cb: (s: UpdateState) => void) => () => void
}

export const updateBridge = (): UpdateBridge | undefined =>
  (window as unknown as { sorceryDesktop?: UpdateBridge }).sorceryDesktop

/* the running app's version — package.json via the Electron preload
 * on desktop; the backend's /health version everywhere else (server
 * tier reports the same release number). */
export function useAppVersion(): string | null {
  const [v, setV] = useState<string | null>(null)
  useEffect(() => {
    const bridge = updateBridge()
    const p = bridge?.appVersion
      ? bridge.appVersion()
      : import("@/lib/api").then(({ api }) =>
          api.health().then((h) => h.version)
        )
    p.then((s) => s && setV(s)).catch(() => {})
  }, [])
  return v
}

/* shared updater subscription — the title-bar badge and the update
 * banner both render from the same status pushes */
export function useUpdateState(): UpdateState | null {
  const [state, setState] = useState<UpdateState | null>(null)

  useEffect(() => {
    const b = updateBridge()
    if (!b?.onUpdateStatus) return
    void b.getUpdateState?.().then((s) => s && setState(s)).catch(() => {})
    return b.onUpdateStatus(setState)
  }, [])

  return state
}
