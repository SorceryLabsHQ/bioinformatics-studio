/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useEffect, useState, type CSSProperties } from "react"
import { Download, RotateCw } from "lucide-react"
import { updateBridge, useAppVersion, useUpdateState } from "@/lib/desktop-update"

/* Custom titlebar strip for the macOS desktop shell — mainWindow uses
 * titleBarStyle:'hiddenInset', so the traffic lights float over this
 * row's left edge and the strip is the window's drag region. The
 * update affordance lives here (right side) instead of the floating
 * banner; other platforms keep their native titlebar + the banner. */

const drag = { WebkitAppRegion: "drag" } as CSSProperties
const noDrag = { WebkitAppRegion: "no-drag" } as CSSProperties

const pill =
  "flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium"

/* the hiddenInset shell drops the native title text — mirror
 * document.title back into the strip so it still reads like one */
function useDocumentTitle() {
  const [title, setTitle] = useState(document.title)
  useEffect(() => {
    const el = document.querySelector("title")
    if (!el) return
    const obs = new MutationObserver(() => setTitle(document.title))
    obs.observe(el, { childList: true })
    return () => obs.disconnect()
  }, [])
  return title
}

export function TitleBar() {
  const state = useUpdateState()
  const title = useDocumentTitle()
  const appVersion = useAppVersion()

  // only the mac desktop shell hides its native titlebar — browsers and
  // other platforms render nothing and keep the banner in App.tsx
  if (updateBridge()?.platform !== "darwin") return null

  const status = state?.status
  const update = state?.update

  return (
    <div
      data-testid="title-bar"
      className="relative flex h-8 shrink-0 items-center justify-end gap-1.5 border-b border-border bg-background pr-2"
      style={drag}
    >
      <span
        data-testid="title-bar-title"
        className="pointer-events-none absolute inset-x-0 select-none text-center text-[12px] font-medium text-muted-foreground"
      >
        {title}
        {appVersion && (
          <span className="ml-1 font-normal opacity-60">v{appVersion}</span>
        )}
      </span>
      {update && status === "available" && (
        <button
          data-testid="title-bar-update"
          onClick={() => void updateBridge()?.downloadUpdate?.()}
          className={`${pill} border border-border text-muted-foreground hover:bg-muted`}
          style={noDrag}
        >
          <Download className="size-3" /> Update v{update.version}
        </button>
      )}
      {status === "downloading" && (
        <span
          data-testid="title-bar-progress"
          className={`${pill} text-muted-foreground`}
        >
          Downloading… {state?.progress ?? 0}%
        </span>
      )}
      {status === "downloaded" && (
        <button
          data-testid="title-bar-install"
          onClick={() => void updateBridge()?.installUpdate?.()}
          className={`${pill} bg-primary text-primary-foreground hover:bg-primary/90`}
          style={noDrag}
        >
          <RotateCw className="size-3" /> Restart to update
        </button>
      )}
      {status === "error" && update && (
        <button
          data-testid="title-bar-retry"
          onClick={() => void updateBridge()?.checkForUpdates?.()}
          className={`${pill} text-destructive hover:bg-muted`}
          style={noDrag}
        >
          Update failed — retry
        </button>
      )}
    </div>
  )
}
