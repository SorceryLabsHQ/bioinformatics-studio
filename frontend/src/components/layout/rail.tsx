/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useRef, useState, type ComponentType, type ReactNode } from "react"
import {
  PanelLeft,
  PanelRight,
  Pin,
  PinOff,
} from "lucide-react"
import { cn } from "@/lib/utils"
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu"
import {
  DOCK_MIME,
  RAIL_MIME,
  isDockableItem,
  isPanelItemId,
  railDropIndex,
  type PanelItemId,
  type PanelSide,
} from "@/lib/rail-items"
import { PANEL_ITEMS } from "@/components/layout/panel-items"

/* One rail for both sides — the left "sidebar" and right "traybar" were
 * two near-identical components with hard-coded item lists. Now items
 * are draggable between rails, so a single component renders either
 * side from the shared placement in the ui store. */

type Size = "lg"

const RAIL_CLS: Record<PanelSide, string> = {
  left: "w-12 border-r",
  right: "w-12 border-l",
}

const ITEM_CLS: Record<Size, string> = {
  lg: "mb-2 h-10 w-10",
}

const ICON_CLS: Record<Size, string> = {
  lg: "h-4.5 w-4.5",
}

/* the focal mark for "which panel is open" — accent bar at the rail's
 * inner edge, mirrored per side */
const ACCENT_CLS: Record<PanelSide, string> = {
  left: "before:-left-1",
  right: "before:-right-1",
}

const TOOLTIP_SIDE: Record<PanelSide, "left" | "right"> = {
  left: "right",
  right: "left",
}

export function RailButton({
  size,
  tooltipSide,
  label,
  active,
  accentSide = "left",
  className,
  children,
  ...rest
}: {
  size: Size
  tooltipSide: "left" | "right"
  label: string
  active?: boolean
  accentSide?: PanelSide
  className?: string
  children: ReactNode
} & React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          aria-label={label}
          className={cn(
            "relative flex items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground",
            ITEM_CLS[size],
            active &&
              cn(
                "bg-accent text-foreground before:absolute before:top-1/2 before:h-4.5 before:w-0.5 before:-translate-y-1/2 before:rounded-full before:bg-primary",
                ACCENT_CLS[accentSide],
              ),
            className,
          )}
          {...rest}
        >
          {children}
        </button>
      </TooltipTrigger>
      <TooltipContent side={tooltipSide}>{label}</TooltipContent>
    </Tooltip>
  )
}

function RailItem({
  id,
  side,
  size,
  active,
  pinnedIds,
  dragging,
  onSelect,
  onTogglePin,
  onMove,
  onDragState,
}: {
  id: PanelItemId
  side: PanelSide
  size: Size
  active: boolean
  pinnedIds: PanelItemId[]
  dragging: boolean
  onSelect: (id: PanelItemId) => void
  onTogglePin: (id: PanelItemId) => void
  onMove: (id: PanelItemId, toSide: PanelSide, index: number) => void
  onDragState: (id: PanelItemId | null) => void
}) {
  const item = PANEL_ITEMS[id]
  if (!item) return null
  const pinned = pinnedIds.includes(id)
  const Icon: ComponentType<{ className?: string }> = item.icon
  const Badge = item.badge
  const otherSide: PanelSide = side === "left" ? "right" : "left"
  const MoveIcon = side === "left" ? PanelRight : PanelLeft
  const label = item.label + (pinned ? " (Pinned)" : "")
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <span data-rail-item data-tour={`rail-${id}`} className="block">
          <RailButton
            size={size}
            tooltipSide={TOOLTIP_SIDE[side]}
            label={label}
            active={active}
            data-active={active || undefined}
            accentSide={side}
            draggable
            className={cn(dragging && "opacity-40")}
            onClick={() => onSelect(id)}
            onDragStart={(e) => {
              e.dataTransfer.setData(RAIL_MIME, id)
              /* dockable items (chat) also carry DOCK_MIME — panes read
               * the drag types to decide whether to light their split
               * zones. copyMove because a pane drop "copies" the item
               * into a tab while the rail item stays put; a pure "move"
               * would forbid the copy dropEffect and the drop wouldn't
               * fire. */
              if (isDockableItem(id)) e.dataTransfer.setData(DOCK_MIME, id)
              e.dataTransfer.effectAllowed = isDockableItem(id)
                ? "copyMove"
                : "move"
              onDragState(id)
            }}
            onDragEnd={() => onDragState(null)}
          >
            <Icon className={ICON_CLS[size]} />
            {pinned && (
              <div
                className={cn(
                  "absolute -top-0.5 h-2 w-2 rounded-full border border-card bg-green-500",
                  side === "left" ? "-right-0.5" : "-left-0.5",
                )}
              />
            )}
            {Badge && (
              <span
                className={cn(
                  "pointer-events-none absolute -bottom-0.5",
                  side === "left" ? "-right-0.5" : "-left-0.5",
                )}
              >
                <Badge />
              </span>
            )}
          </RailButton>
        </span>
      </ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem onClick={() => onTogglePin(id)}>
          {pinned ? (
            <>
              <PinOff className="mr-2 h-4 w-4" />
              Unpin
            </>
          ) : (
            <>
              <Pin className="mr-2 h-4 w-4" />
              Pin
            </>
          )}
        </ContextMenuItem>
        <ContextMenuItem
          onClick={() => onMove(id, otherSide, Number.MAX_SAFE_INTEGER)}
          data-testid={`move-to-${otherSide}-${id}`}
        >
          <MoveIcon className="mr-2 h-4 w-4" />
          Move to {otherSide} panel
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  )
}

export function Rail({
  side,
  items,
  active,
  pinnedIds,
  onSelect,
  onTogglePin,
  onMove,
  footer,
}: {
  side: PanelSide
  items: PanelItemId[]
  active: PanelItemId
  pinnedIds: PanelItemId[]
  onSelect: (id: PanelItemId) => void
  onTogglePin: (id: PanelItemId) => void
  /** relocate an item into this rail at an insertion index — clamps in
   *  moveItem, so callers may pass MAX_SAFE_INTEGER for "append" */
  onMove: (id: PanelItemId, toSide: PanelSide, index: number) => void
  footer?: ReactNode
}) {
  const size: Size = "lg"
  const navRef = useRef<HTMLElement | null>(null)
  const [dropAt, setDropAt] = useState<number | null>(null)
  const [draggingId, setDraggingId] = useState<PanelItemId | null>(null)

  const indexFromY = (y: number): number => {
    const els = navRef.current?.querySelectorAll("[data-rail-item]")
    if (!els || els.length === 0) return 0
    const rects = [...els].map((el) => el.getBoundingClientRect())
    return railDropIndex(rects, y)
  }

  const acceptsRailItem = (e: React.DragEvent) =>
    e.dataTransfer.types?.includes?.(RAIL_MIME) ?? false

  const marker = (
    <div
      data-drop-marker
      className="mx-1 h-0.5 shrink-0 rounded-full bg-primary"
    />
  )

  return (
    <TooltipProvider delayDuration={300}>
      <nav
        ref={navRef}
        aria-label={`${side} panel rail`}
        className={cn(
          "flex shrink-0 flex-col items-center border-border bg-card py-2",
          RAIL_CLS[side],
        )}
        onDragOver={(e) => {
          if (!acceptsRailItem(e)) return
          e.preventDefault()
          e.dataTransfer.dropEffect = "move"
          setDropAt(indexFromY(e.clientY))
        }}
        onDrop={(e) => {
          setDropAt(null)
          const id = e.dataTransfer.getData(RAIL_MIME)
          if (!isPanelItemId(id)) return
          e.preventDefault()
          onMove(id, side, indexFromY(e.clientY))
        }}
        onDragLeave={(e) => {
          if (
            e.relatedTarget instanceof Node &&
            e.currentTarget.contains(e.relatedTarget)
          )
            return
          setDropAt(null)
        }}
      >
        {items.map((id, i) => (
          <span key={id} className="contents">
            {dropAt === i && marker}
            <RailItem
              id={id}
              side={side}
              size={size}
              active={active === id}
              pinnedIds={pinnedIds}
              dragging={draggingId === id}
              onSelect={onSelect}
              onTogglePin={onTogglePin}
              onMove={onMove}
              onDragState={(id) => {
                setDraggingId(id)
                if (id === null) setDropAt(null)
              }}
            />
          </span>
        ))}
        {dropAt === items.length && marker}
        <div className="flex-1" />
        {footer}
      </nav>
    </TooltipProvider>
  )
}
