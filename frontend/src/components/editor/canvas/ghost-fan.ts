/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Ghost-fan placement — the one rule both spawn sites share:
 * suggestion fetch and post-organize repositioning.
 *
 * Cards anchor right of the source (140px gap) and stack at their OWN
 * heights plus a fixed gap — card height is content-driven (ports,
 * description lines), so a flat pitch overlapped tall open cards. The
 * stack centers on the anchor's top edge. When a card lands on an
 * obstacle it escapes rightward in 120px steps; placed cards join the
 * avoidance set so siblings can't stack into the same hole.
 *
 * The input obstacle list is copied, never mutated. */

export interface FanRect {
  x: number
  y: number
  w: number
  h: number
}

export const FAN_GAP = 24
export const FAN_DX = 140
export const FAN_STEP = 120
export const FAN_MAX_X = 1200
export const FAN_W = 300

export function fanPositions(
  anchor: FanRect,
  heights: number[],
  obstacles: FanRect[],
  gap = FAN_GAP,
  dir: "out" | "in" = "out",
): { x: number; y: number }[] {
  if (!heights.length) return []
  const totalH = heights.reduce((a, b) => a + b, 0) + gap * (heights.length - 1)
  let cursorY = anchor.y - totalH / 2
  /* downstream fans open right of the anchor, upstream (predecessor)
   * fans mirror left — the escape walk follows the same direction so a
   * blocked card retreats further into its own side's open space */
  const gx = dir === "out" ? anchor.x + anchor.w + FAN_DX : anchor.x - FAN_DX - FAN_W
  const rects = obstacles.map((r) => ({ ...r }))
  const clear = (x: number, y: number, h: number) =>
    !rects.some(
      (r) => x < r.x + r.w && x + FAN_W > r.x && y < r.y + r.h && y + h > r.y
    )
  return heights.map((h) => {
    const y = cursorY
    cursorY += h + gap
    let x = gx
    if (dir === "out") {
      while (!clear(x, y, h) && x < gx + FAN_MAX_X) x += FAN_STEP
    } else {
      while (!clear(x, y, h) && x > gx - FAN_MAX_X) x -= FAN_STEP
    }
    rects.push({ x, y, w: FAN_W, h })
    return { x, y }
  })
}
