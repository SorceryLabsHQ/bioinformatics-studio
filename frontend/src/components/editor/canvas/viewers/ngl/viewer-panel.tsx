/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { Dna, FlaskConical, Palette, X } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { TooltipProvider } from "@/components/ui/tooltip"
import { AnalyzeTab } from "./analyze-tab"
import { PANEL_WIDTH } from "./constants"
import { IconButton } from "./fields"
import { plural } from "./model"
import { SceneTab } from "./scene-tab"
import { StyleTab } from "./style-tab"
import type { NglController, PanelTab, ViewerItem } from "./types"

const TABS: { id: PanelTab; label: string; icon: typeof Dna }[] = [
  { id: "scene", label: "Scene", icon: Dna },
  { id: "style", label: "Style", icon: Palette },
  { id: "analyze", label: "Analyze", icon: FlaskConical },
]

/** Controls drawer. Overlays the right edge of the viewer instead of
 *  splitting it, so opening it never resizes (and re-renders) the 3D
 *  canvas. Three peer sections → tabs; inactive tabs stay mounted
 *  (hidden) so half-typed inputs survive a tab switch. */
export function ViewerPanel({
  ctl,
  tab,
  onTabChange,
  onClose,
  onShowSequence,
}: {
  ctl: NglController
  tab: PanelTab
  onTabChange: (t: PanelTab) => void
  onClose: () => void
  onShowSequence: (item: ViewerItem) => void
}) {
  return (
    <TooltipProvider delayDuration={300}>
      <aside
        aria-label="Viewer controls"
        className="nodrag nopan nowheel absolute inset-y-0 right-0 z-30 flex flex-col border-l border-border bg-background/95 shadow-xl backdrop-blur"
        style={{ width: PANEL_WIDTH }}
        onKeyDown={(e) => {
          // typing in a field must not reach the canvas (Backspace/Delete
          // would otherwise delete the selected node)
          e.stopPropagation()
          // Escape inside a portaled Select/menu bubbles through the
          // React tree too — only close for keys that began in the drawer
          if (
            e.key === "Escape" &&
            !e.defaultPrevented &&
            e.currentTarget.contains(e.target as Node)
          )
            onClose()
        }}
      >
        <header className="flex shrink-0 items-center justify-between gap-2 px-3 pt-2.5">
          <div className="flex items-center gap-2">
            <h2 className="text-sm font-semibold">Controls</h2>
            <Badge variant="secondary" className="h-5 px-1.5 text-caption" aria-label={plural(ctl.items.length, "structure")}>
              {ctl.items.length}
            </Badge>
          </div>
          <IconButton label="Close controls" side="left" onClick={onClose}>
            <X />
          </IconButton>
        </header>

        <Tabs
          value={tab}
          onValueChange={(v) => onTabChange(v as PanelTab)}
          className="min-h-0 flex-1 gap-0 pt-2"
        >
          <TabsList className="mx-3 grid h-8 w-[calc(100%-1.5rem)] grid-cols-3">
            {TABS.map(({ id, label, icon: Icon }) => (
              <TabsTrigger key={id} value={id} className="gap-1 text-xs">
                <Icon className="size-3.5" />
                {label}
              </TabsTrigger>
            ))}
          </TabsList>

          <ScrollArea className="mt-2 min-h-0 flex-1">
            <div className="px-3 pt-1 pb-4">
              <TabsContent forceMount value="scene" className="data-[state=inactive]:hidden">
                <SceneTab ctl={ctl} onShowSequence={onShowSequence} />
              </TabsContent>
              <TabsContent forceMount value="style" className="data-[state=inactive]:hidden">
                <StyleTab ctl={ctl} />
              </TabsContent>
              <TabsContent forceMount value="analyze" className="data-[state=inactive]:hidden">
                <AnalyzeTab ctl={ctl} />
              </TabsContent>
            </div>
          </ScrollArea>
        </Tabs>
      </aside>
    </TooltipProvider>
  )
}
