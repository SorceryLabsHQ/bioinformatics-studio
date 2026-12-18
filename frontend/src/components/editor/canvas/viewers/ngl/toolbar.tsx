/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import {
  AlignJustify,
  Camera,
  Ellipsis,
  ExternalLink,
  Focus,
  Maximize2,
  Minimize2,
  Network,
  Ruler,
  RotateCw,
  SlidersHorizontal,
  Waves,
} from "lucide-react"
import { cn } from "@/lib/utils"
import { Separator } from "@/components/ui/separator"
import { Toggle } from "@/components/ui/toggle"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { IconButton } from "./fields"
import { SCENE_BG_OPTIONS, isSceneBg, type SceneBg } from "./theme"

export interface ToolbarProps {
  panelOpen: boolean
  onTogglePanel: () => void
  sequenceOpen: boolean
  /** no structure has polymer chains → nothing to show in the dock */
  sequenceDisabled: boolean
  onToggleSequence: () => void
  /** 2D interaction diagram (ProLIF annotations) sidebar */
  networkOpen: boolean
  /** no annotations in the spec → nothing to draw */
  networkDisabled: boolean
  onToggleNetwork: () => void
  onResetView: () => void
  spinOn: boolean
  onToggleSpin: () => void
  measureOn: boolean
  onToggleMeasure: () => void
  rockOn: boolean
  onToggleRock: () => void
  sceneBg: SceneBg
  onSceneBgChange: (v: SceneBg) => void
  onScreenshot: () => void
  isFullscreen: boolean
  onToggleFullscreen: () => void
  onPopOut: () => void
}

/** icon toggle with tooltip + aria-pressed (state is never colour-only:
 *  the pressed style also sets aria-pressed for assistive tech) */
function IconToggle({
  label,
  pressed,
  onPressedChange,
  disabled,
  children,
}: {
  label: string
  pressed: boolean
  onPressedChange: () => void
  disabled?: boolean
  children: React.ReactNode
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Toggle
          size="sm"
          aria-label={label}
          pressed={pressed}
          onPressedChange={onPressedChange}
          disabled={disabled}
          className="nodrag size-7 min-w-7 px-0"
        >
          {children}
        </Toggle>
      </TooltipTrigger>
      <TooltipContent side="bottom">{label}</TooltipContent>
    </Tooltip>
  )
}

/** Top-left overlay. Grouped by intent — panels | camera | tools |
 *  overflow — so the strip reads as sections, not ten look-alike icons.
 *  Left-aligned so the controls drawer (right) never covers it. */
export function ViewerToolbar(p: ToolbarProps) {
  return (
    <TooltipProvider delayDuration={300}>
      <div
        role="toolbar"
        aria-label="Viewer tools"
        className={cn(
          "nodrag nopan absolute top-2 left-2 z-20 flex items-center gap-0.5",
          "rounded-lg border border-border bg-background/85 p-0.5 shadow-sm backdrop-blur",
        )}
      >
        <IconToggle label="Controls panel" pressed={p.panelOpen} onPressedChange={p.onTogglePanel}>
          <SlidersHorizontal />
        </IconToggle>
        <IconToggle
          label="Sequence"
          pressed={p.sequenceOpen}
          onPressedChange={p.onToggleSequence}
          disabled={p.sequenceDisabled}
        >
          <AlignJustify />
        </IconToggle>

        <Separator orientation="vertical" className="mx-0.5 h-4" />

        <IconButton label="Reset view" onClick={p.onResetView}>
          <Focus />
        </IconButton>
        <IconToggle label="Spin" pressed={p.spinOn} onPressedChange={p.onToggleSpin}>
          <RotateCw />
        </IconToggle>

        <Separator orientation="vertical" className="mx-0.5 h-4" />

        <IconToggle
          label="Measure distances"
          pressed={p.measureOn}
          onPressedChange={p.onToggleMeasure}
        >
          <Ruler />
        </IconToggle>

        <DropdownMenu>
          <Tooltip>
            <TooltipTrigger asChild>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  aria-label="More options"
                  className="nodrag inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors outline-none hover:bg-muted hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 aria-expanded:bg-muted aria-expanded:text-foreground [&_svg]:size-4"
                >
                  <Ellipsis />
                </button>
              </DropdownMenuTrigger>
            </TooltipTrigger>
            <TooltipContent side="bottom">More options</TooltipContent>
          </Tooltip>
          <DropdownMenuContent align="start" className="nodrag w-52">
            <DropdownMenuCheckboxItem
              checked={p.rockOn}
              onCheckedChange={p.onToggleRock}
              className="gap-2 text-xs"
            >
              <Waves className="size-3.5" />
              Rock
            </DropdownMenuCheckboxItem>
            <DropdownMenuCheckboxItem
              checked={p.networkOpen}
              disabled={p.networkDisabled}
              onCheckedChange={p.onToggleNetwork}
              className="gap-2 text-xs"
            >
              <Network className="size-3.5" />
              Interaction diagram
            </DropdownMenuCheckboxItem>
            <DropdownMenuSeparator />
            <DropdownMenuLabel className="text-caption font-medium text-muted-foreground">
              Scene background
            </DropdownMenuLabel>
            <DropdownMenuRadioGroup
              value={p.sceneBg}
              onValueChange={(v) => isSceneBg(v) && p.onSceneBgChange(v)}
            >
              {SCENE_BG_OPTIONS.map((o) => (
                <DropdownMenuRadioItem key={o.value} value={o.value} className="text-xs">
                  {o.label}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
            <DropdownMenuSeparator />
            <DropdownMenuItem className="gap-2 text-xs" onClick={p.onScreenshot}>
              <Camera className="size-3.5" />
              Save image (PNG)
            </DropdownMenuItem>
            <DropdownMenuItem className="gap-2 text-xs" onClick={p.onToggleFullscreen}>
              {p.isFullscreen ? (
                <Minimize2 className="size-3.5" />
              ) : (
                <Maximize2 className="size-3.5" />
              )}
              {p.isFullscreen ? "Exit fullscreen" : "Fullscreen"}
            </DropdownMenuItem>
            <DropdownMenuItem className="gap-2 text-xs" onClick={p.onPopOut}>
              <ExternalLink className="size-3.5" />
              Open in new window
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </TooltipProvider>
  )
}
