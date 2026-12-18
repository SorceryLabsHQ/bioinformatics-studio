/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Rail item placement — which panel items live on which side rail, in
 * which order. Items used to be two fixed unions (left "activities" vs
 * right "trays"); now any item can be dragged to either rail, so the
 * placement is one shared model.
 *
 * Pure functions only — the ui store, the Rail component's drag
 * handlers, and the layout's hydration all share this tested logic. */

export type PanelItemId =
  | "files"
  | "nodes"
  | "packages"
  | "hub"
  | "experiments"
  | "chat"

export type PanelSide = "left" | "right"

export interface RailItems {
  left: PanelItemId[]
  right: PanelItemId[]
}

export const RAIL_MIME = "application/x-sorcery-rail-item"

/* Items that can also dock as pane tabs (chat into the editor/bottom
 * areas). Their drag carries this EXTRA type alongside RAIL_MIME, so a
 * pane's dragover can light its zones only for items that would
 * actually land — types are all a dragover may read. */
export const DOCK_MIME = "application/x-sorcery-dock-item"

/* A chat session chip dragged out of the chat tab strip carries this
 * type alongside DOCK_MIME (whose data stays "chat") — the payload is
 * JSON {id, title} so the pane can dock a tab bound to that one
 * conversation. */
export const CHAT_SESSION_MIME = "application/x-sorcery-chat-session"

const DOCKABLE = new Set<PanelItemId>(["chat"])
export const isDockableItem = (id: string): boolean =>
  DOCKABLE.has(id as PanelItemId)

const LEFT_DEFAULTS: PanelItemId[] = ["files", "nodes", "packages", "experiments"]
const RIGHT_DEFAULTS: PanelItemId[] = ["chat", "hub"]

export const PANEL_ITEM_IDS: PanelItemId[] = [...LEFT_DEFAULTS, ...RIGHT_DEFAULTS]

const ITEM_SET = new Set<string>(PANEL_ITEM_IDS)

export function isPanelItemId(v: unknown): v is PanelItemId {
  return typeof v === "string" && ITEM_SET.has(v)
}

export function defaultSide(id: PanelItemId): PanelSide {
  return RIGHT_DEFAULTS.includes(id) ? "right" : "left"
}

export function defaultRails(): RailItems {
  return { left: [...LEFT_DEFAULTS], right: [...RIGHT_DEFAULTS] }
}

export function railsEqual(a: RailItems, b: RailItems): boolean {
  return (
    a.left.length === b.left.length &&
    a.right.length === b.right.length &&
    a.left.every((id, i) => id === b.left[i]) &&
    a.right.every((id, i) => id === b.right[i])
  )
}

/** which rail currently holds an item — falls back to the item's
 *  default side if the layout somehow doesn't contain it */
export function sideOf(rails: RailItems, id: PanelItemId): PanelSide {
  if (rails.right.includes(id)) return "right"
  if (rails.left.includes(id)) return "left"
  return defaultSide(id)
}

/** Validate a persisted {left, right} shape into a complete layout:
 *  unknown ids dropped, duplicates removed, every known item placed
 *  exactly once (missing items land on their default side, in order).
 *  Returns null when `raw` isn't an object at all — callers substitute
 *  defaults. */
export function normalizeRails(raw: unknown): RailItems | null {
  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const read = (v: unknown): PanelItemId[] =>
    Array.isArray(v) ? (v.filter(isPanelItemId) as PanelItemId[]) : []

  const left = read(r.left)
  const right = read(r.right)

  // dedupe — first occurrence wins; an id appearing on both sides
  // keeps its left placement
  const seen = new Set<PanelItemId>()
  const dedupe = (list: PanelItemId[]) =>
    list.filter((id) => (seen.has(id) ? false : (seen.add(id), true)))
  const rails: RailItems = { left: dedupe(left), right: dedupe(right) }

  for (const id of PANEL_ITEM_IDS) {
    if (!seen.has(id)) rails[defaultSide(id)].push(id)
  }
  return rails
}

/** The item a side's panel should actually render: the side's active
 *  when it still lives on that rail and can own a surface (the hub
 *  launcher can't), else the rail's first surface-able item — null
 *  when the rail holds nothing renderable. `active` is deliberately
 *  sticky (an emptied rail keeps the remembered selection for when an
 *  item returns), so the panel must derive from the live placement —
 *  rendering `active` raw leaves the last item visible on an empty rail. */
export function surfaceItem(
  rails: RailItems,
  side: PanelSide,
  active: PanelItemId,
): PanelItemId | null {
  const list = rails[side]
  if (active !== "hub" && list.includes(active)) return active
  return list.find((id) => id !== "hub") ?? null
}

/** Relocate an item — cross-rail move or same-rail reorder. `index` is
 *  the insertion position in the destination list *before* the item is
 *  removed (i.e. the visual slot the pointer was over); same-rail drops
 *  past the source position are adjusted so the item lands where the
 *  user saw the marker. Returns the same object when nothing would
 *  change — lets zustand bail out of a notify. */
export function moveItem(
  rails: RailItems,
  id: PanelItemId,
  toSide: PanelSide,
  index: number,
): RailItems {
  const fromSide = sideOf(rails, id)
  const fromIndex = rails[fromSide].indexOf(id)
  let at = Math.max(0, Math.min(index, rails[toSide].length))

  if (fromSide === toSide) {
    if (at === fromIndex || at === fromIndex + 1) return rails
    if (at > fromIndex) at -= 1
  }

  const next: RailItems = {
    left: [...rails.left],
    right: [...rails.right],
  }
  next[fromSide].splice(fromIndex, 1)
  next[toSide].splice(at, 0, id)
  return next
}

/** After an item leaves a rail, which item should take over as active —
 *  the one that slid into its slot, else the last remaining item.
 *  `list` is the rail's items *after* removal. */
export function nextActive(
  list: PanelItemId[],
  removedIndex: number,
): PanelItemId | null {
  return list[Math.min(removedIndex, list.length - 1)] ?? null
}

/** Insertion index for a drop at pointer-y `y` over a rail's item
 *  rects — the count of items whose vertical midpoint is above the
 *  pointer. Pure so the Rail's dragover handler stays testable. */
export function railDropIndex(
  rects: { top: number; bottom: number }[],
  y: number,
): number {
  let i = 0
  while (i < rects.length && y >= (rects[i].top + rects[i].bottom) / 2) i++
  return i
}

// ------------------------------------------------------------- pins --

/* Pinned rail items — up to one per rail — re-open automatically on
 * load and are synced via the backend settings store so every open
 * window agrees. Persisted as a bare PanelItemId[] under the
 * historical layout.sidebarPin key; normalizePins accepts the legacy
 * single-id values older versions wrote. */

export function normalizePins(raw: unknown): PanelItemId[] {
  if (typeof raw === "string") {
    // localStorage/boot values arrive JSON-encoded; the legacy value
    // was a bare id like "files"
    try {
      raw = JSON.parse(raw)
    } catch {
      /* bare id — fall through */
    }
  }
  if (isPanelItemId(raw)) return [raw]
  if (Array.isArray(raw))
    return [...new Set(raw.filter(isPanelItemId) as PanelItemId[])]
  // forward-compat: a {left,right} map flattens to its valid ids
  if (raw != null && typeof raw === "object") {
    const o = raw as Record<string, unknown>
    return [...new Set([o.left, o.right].filter(isPanelItemId) as PanelItemId[])]
  }
  return []
}

/** Toggle an item's pin. At most one pin per rail — pinning another
 *  item on the same rail replaces it (the item's side is looked up
 *  live, so a pin follows its item when it moves rails). */
export function togglePinned(
  pins: PanelItemId[],
  id: PanelItemId,
  rails: RailItems,
): PanelItemId[] {
  if (pins.includes(id)) return pins.filter((x) => x !== id)
  const side = sideOf(rails, id)
  return [...pins.filter((x) => sideOf(rails, x) !== side), id]
}
