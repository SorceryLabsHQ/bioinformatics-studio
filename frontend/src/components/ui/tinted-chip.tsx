/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import type { ReactNode } from "react"
import { cn } from "@/lib/utils"
import { accentColor } from "@/lib/accent-tint"

/** accent-tinted icon chip — lucide icons inherit `currentColor`, so
 *  the rotated color is set once on the wrapper. Hue math lives in
 *  lib/accent-tint (kept separate so this file only exports a
 *  component — fast refresh). */
export function TintedChip({
  seed,
  className,
  children,
}: {
  seed: string
  className?: string
  children: ReactNode
}) {
  const c = accentColor(seed)
  return (
    <span
      className={cn(
        "flex shrink-0 items-center justify-center rounded-md bg-primary/15 text-primary",
        className ?? "mt-0.5 h-6 w-6"
      )}
      style={{ backgroundColor: `${c} / 0.15`, color: c }}
    >
      {children}
    </span>
  )
}
