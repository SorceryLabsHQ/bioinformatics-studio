/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { cn } from "@/lib/utils"

/** The app mark as a rail icon — theme-matched artwork (dark ink on
 *  light, cream on dark) since the active rail button is just bg-accent:
 *  swapping on data-active hid the glyph against that light gray. */
export function BLogoIcon({ className }: { className?: string }) {
  return (
    <span
      aria-hidden
      className={cn("relative inline-block", className)}
      style={{ transform: "scale(1.35)" }}
    >
      <img
        src="/b_icon_light.svg"
        alt=""
        draggable={false}
        className="absolute inset-0 h-full w-full dark:hidden"
      />
      <img
        src="/b_icon_dark.svg"
        alt=""
        draggable={false}
        className="absolute inset-0 hidden h-full w-full dark:block"
      />
    </span>
  )
}
