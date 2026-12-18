/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { PANEL_ITEMS } from "@/components/layout/panel-items"
import type { PanelItemId } from "@/lib/rail-items"

/* One panel body for both sides — whichever item is active on a rail
 * renders here, so an item dragged from left to right keeps its exact
 * content. Items that own their header (chat's tab strip) declare a
 * `surface`; the rest get the standard title row + body/placeholder. */
export function PanelSurface({ item }: { item: PanelItemId }) {
  const def = PANEL_ITEMS[item]
  if (def?.surface) {
    const Surface = def.surface
    return <Surface />
  }
  const Body = def?.body
  const HeaderAction = def?.headerAction
  return (
    <div className="flex h-full flex-col bg-card">
      <div className="flex shrink-0 items-center justify-between border-b border-border px-3.5 py-1.5">
        <span className="text-xs font-medium tracking-wide text-muted-foreground uppercase">
          {def?.title ?? item}
        </span>
        {HeaderAction && <HeaderAction />}
      </div>
      {Body ? (
        /* bounded slot for the body — without min-h-0/flex-1 the
         * body's own h-full resolved to the WHOLE panel height, so
         * title + body overflowed the box and the panel's scroll
         * carried the brand bar and this title row away too */
        <div className="min-h-0 flex-1 overflow-hidden">
          <Body />
        </div>
      ) : (
        <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
          {/* content per item lands here — data always fetched from backend */}
        </div>
      )}
    </div>
  )
}
