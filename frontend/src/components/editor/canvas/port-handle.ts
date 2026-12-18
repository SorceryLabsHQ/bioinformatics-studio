/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Shared handle styling — PortRow and ParamRow (when a param backs a
 * port, e.g. sys:data's `value`) both mount it so the row stays a
 * connectable socket. Lives outside flow-node.tsx: a non-component
 * export from a component file breaks Fast Refresh and turns every
 * canvas edit into a full-page invalidation storm. */

import { cn } from "@/lib/utils"

export function portHandleCls(dir: "in" | "out") {
  return cn(
    // small filled socket pushed past the card border — solid dtype
    // color, no border/outline (xyflow leaves `connectionindicator` on
    // every connectable handle at rest, so it can't carry a ring)
    "!absolute !h-2 !w-2 !rounded-full !border-0 cursor-crosshair",
    "transition-transform duration-100 hover:scale-125",
    // drop feedback: xyflow marks the hovered target `connectingto`
    // (+`valid` when isValidConnection passes) — green accepts, red refuses
    "[&.connectingto]:ring-2 [&.connectingto.valid]:ring-emerald-400/90",
    "[&.connectingto:not(.valid)]:ring-destructive/80",
    dir === "in" ? "!-left-[0px]" : "!-right-[0px]"
  )
}
