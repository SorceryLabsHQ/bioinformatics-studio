/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useEffect, useState } from "react"
import { Search } from "lucide-react"
import { PanelSurface } from "@/components/layout/panels/panel-surface"
import { useUi } from "@/stores/ui"
import { api } from "@/lib/api"
import type { PanelItemId } from "@/lib/rail-items"

/* Platform header — name + version pill + command-palette shortcut,
 * sitting at the top of the sidebar panel. */
export function BrandBar() {
  const [version, setVersion] = useState<string | null>(null)
  const [isMac, setIsMac] = useState(false)
  useEffect(() => {
    setIsMac(navigator.platform.toUpperCase().includes("MAC"))
    api
      .health()
      .then((h) => setVersion(h.version))
      .catch(() => {})
  }, [])

  return (
    <div
      className="relative flex shrink-0 pt-1.5 items-center justify-between overflow-hidden border-b border-border px-3 pb-1"
      style={{ WebkitAppRegion: "drag" } as React.CSSProperties}
    >
      {/* doodle backdrop — the SVG is masked through the theme's
       * foreground ink (its alpha channel shapes the color), so the
       * strokes read as near-solid pencil lines in both light and dark
       * without touching the asset. Anchored to the bottom edge where
       * the scene's ground line sits. */}
      <span
        aria-hidden
        className="pointer-events-none absolute inset-0 bg-foreground/75"
        style={{
          WebkitMaskImage: "url(/doodels/castle.svg)",
          maskImage: "url(/doodels/castle.svg)",
          /* aspect-preserved fit — 85% of the bar height, width
           * follows the art, centered along the bottom edge so it
           * never stretches edge-to-edge and reads unsqueezed */
          WebkitMaskSize: "auto 85%",
          maskSize: "auto 85%",
          WebkitMaskPosition: "bottom",
          maskPosition: "bottom",
          /* default mask-repeat tiles the art when it's smaller than
           *  the bar — draw it once */
          WebkitMaskRepeat: "no-repeat",
          maskRepeat: "no-repeat",
        }}
      />
      {/* TEMP: `invisible` hides the name + version so the doodle can
       *  be previewed on its own — delete that one class to restore. */}
      <div className="invisible relative flex min-w-0 items-center gap-2">
        <span className="truncate font-serif text-base tracking-tight">
          Sorcery Studio
        </span>
        {version && (
          <span className="shrink-0 rounded-full bg-muted/60 px-1.5 py-px text-micro font-medium tabular-nums text-muted-foreground">
            v{version}
          </span>
        )}
      </div>
      <button
        onClick={() => useUi.getState().setPaletteOpen(true)}
        title="Command palette"
        className="relative flex items-center gap-1.5 rounded-md px-1.5 py-0.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
      >
        <Search className="h-3.5 w-3.5" />
        <kbd className="pointer-events-none flex h-4 select-none items-center rounded border border-border bg-muted px-1.5 font-mono text-micro font-medium">
          {isMac ? "⌘" : "Ctrl"} K
        </kbd>
      </button>
    </div>
  )
}

export function LeftPanel({ item }: { item: PanelItemId | null }) {
  return (
    <div className="flex h-full flex-col border-r border-border bg-card">
      <BrandBar />
      <div className="min-h-0 flex-1 overflow-hidden">
        {item && <PanelSurface item={item} />}
      </div>
    </div>
  )
}
