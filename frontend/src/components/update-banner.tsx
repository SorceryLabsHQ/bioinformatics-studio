/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useState } from "react"
import { ArrowUpCircle, Download, RotateCw, X } from "lucide-react"
import {
  updateBridge,
  useUpdateState,
  type UpdateState,
} from "@/lib/desktop-update"

export type { UpdateState }

/* Desktop auto-update banner — listens to the Electron main process
 * (window.sorceryDesktop bridge, see dist/electron main.js+updater.js).
 * Renders only when the packaged app's updater found a published
 * release newer than the running build; browsers never see it.
 * On darwin the title-bar badge takes this role (see title-bar.tsx). */

export function UpdateBanner() {
  const state = useUpdateState()
  const [dismissed, setDismissed] = useState<string | null>(null)

  // darwin shows the update affordance as a title-bar badge instead
  if (!updateBridge() || updateBridge()?.platform === "darwin" || !state)
    return null
  const { status, update } = state
  if (status === "idle" || status === "checking" || !update) return null
  if (dismissed === update.version && status === "available") return null

  return (
    <div
      data-testid="update-banner"
      className="fixed bottom-4 right-4 z-[90] w-80 border border-border bg-popover p-4 shadow-lg"
    >
      <div className="flex items-start gap-3">
        <ArrowUpCircle className="mt-0.5 size-5 shrink-0 text-primary" />
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-medium">
            {status === "downloaded"
              ? `Sorcery Studio v${update.version} ready`
              : `Update available — v${update.version}`}
          </div>
          {status === "available" && update.notes && (
            <p className="mt-1 line-clamp-2 text-[12px] text-muted-foreground">
              {update.notes}
            </p>
          )}
          {status === "error" && (
            <p className="mt-1 text-[12px] text-destructive">{state.error}</p>
          )}
          {status === "downloading" && (
            <div className="mt-2">
              <div className="h-1 w-full bg-muted">
                <div
                  className="h-full bg-primary transition-all"
                  style={{ width: `${state.progress}%` }}
                />
              </div>
              <div className="mt-1 text-[11px] text-muted-foreground">
                Downloading… {state.progress}%
              </div>
            </div>
          )}
          <div className="mt-2.5 flex gap-2">
            {status === "available" && (
              <button
                data-testid="update-download"
                onClick={() => void updateBridge()?.downloadUpdate?.()}
                className="flex items-center gap-1.5 bg-primary px-3 py-1.5 text-[12px] font-medium text-primary-foreground hover:bg-primary/90"
              >
                <Download className="size-3.5" /> Download
              </button>
            )}
            {status === "downloaded" && (
              <button
                data-testid="update-install"
                onClick={() => void updateBridge()?.installUpdate?.()}
                className="flex items-center gap-1.5 bg-primary px-3 py-1.5 text-[12px] font-medium text-primary-foreground hover:bg-primary/90"
              >
                <RotateCw className="size-3.5" /> Restart to update
              </button>
            )}
            {status === "error" && (
              <button
                data-testid="update-retry"
                onClick={() => void updateBridge()?.checkForUpdates?.()}
                className="border border-border px-3 py-1.5 text-[12px] hover:bg-muted"
              >
                Retry
              </button>
            )}
          </div>
        </div>
        <button
          data-testid="update-dismiss"
          aria-label="Dismiss"
          onClick={() => setDismissed(update.version)}
          className="text-muted-foreground hover:text-foreground"
        >
          <X className="size-4" />
        </button>
      </div>
    </div>
  )
}
