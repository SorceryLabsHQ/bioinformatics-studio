/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { PanelSurface } from "@/components/layout/panels/panel-surface"
import type { PanelItemId } from "@/lib/rail-items"

export function RightPanel({ item }: { item: PanelItemId | null }) {
  return (
    <div className="flex h-full flex-col border-l border-border">
      {item && <PanelSurface item={item} />}
    </div>
  )
}
