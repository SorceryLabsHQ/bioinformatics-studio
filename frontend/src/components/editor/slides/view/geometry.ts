/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Stage-space geometry — hit tests, resize math, snapping. All math
 * happens in unscaled stage px; the view multiplies by zoom when
 * converting pointer deltas. */

import type { SlideElement } from "../model/types"

export interface Rect { left: number; top: number; width: number; height: number }

export const boundsOf = (els: SlideElement[]): Rect => {
  if (!els.length) return { left: 0, top: 0, width: 0, height: 0 }
  const l = Math.min(...els.map((e) => e.left))
  const t = Math.min(...els.map((e) => e.top))
  return {
    left: l, top: t,
    width: Math.max(...els.map((e) => e.left + e.width)) - l,
    height: Math.max(...els.map((e) => e.top + e.height)) - t,
  }
}

export const hitRect = (e: SlideElement, x: number, y: number): boolean =>
  x >= e.left && x <= e.left + e.width && y >= e.top && y <= e.top + e.height

const distToSeg = (
  px: number, py: number, x1: number, y1: number, x2: number, y2: number
): number => {
  const dx = x2 - x1, dy = y2 - y1
  const len2 = dx * dx + dy * dy
  const t = len2 ? Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / len2)) : 0
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy))
}

/** point-in-element: un-rotates the point into the element's local
 *  frame so rotated boxes hit where they're drawn (hitRect alone only
 *  matches the unrotated box → rotated elements feel unselectable).
 *  Lines hit by distance-to-segment — a 1–2px stroke's bounding box is
 *  nearly impossible to click otherwise. */
const hitEl = (e: SlideElement, x: number, y: number): boolean => {
  if (e.rotate) {
    const cx = e.left + e.width / 2, cy = e.top + e.height / 2
    const rad = (e.rotate * Math.PI) / 180
    const dx = x - cx, dy = y - cy
    x = cx + dx * Math.cos(rad) + dy * Math.sin(rad)
    y = cy - dx * Math.sin(rad) + dy * Math.cos(rad)
  }
  if (e.type === "line" && !e.points?.length)
    return distToSeg(x, y, e.x1, e.y1, e.x2, e.y2) <= Math.max(4, e.lineWidth * 2)
  const pad = e.type === "line" ? Math.max(2, e.lineWidth) : 0
  return x >= e.left - pad && x <= e.left + e.width + pad &&
    y >= e.top - pad && y <= e.top + e.height + pad
}

/** topmost element containing (x,y) — array order is paint order */
export function hitTest(els: SlideElement[], x: number, y: number): SlideElement | null {
  for (let i = els.length - 1; i >= 0; i--) {
    if (!els[i].hidden && hitEl(els[i], x, y)) return els[i]
  }
  return null
}

export const rectsIntersect = (a: Rect, b: Rect): boolean =>
  a.left < b.left + b.width && a.left + a.width > b.left &&
  a.top < b.top + b.height && a.top + a.height > b.top

export const normalizeRect = (x1: number, y1: number, x2: number, y2: number): Rect => ({
  left: Math.min(x1, x2), top: Math.min(y1, y2),
  width: Math.abs(x2 - x1), height: Math.abs(y2 - y1),
})

export type HandleId =
  | "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w"

export const HANDLES: HandleId[] = ["nw", "n", "ne", "e", "se", "s", "sw", "w"]

/** Resize a rect from a handle by (dx,dy); keeps min size, optional
 * aspect lock (shift). */
export function resizeRect(r: Rect, h: HandleId, dx: number, dy: number, keepAspect = false): Rect {
  let { left, top, width, height } = r
  const aspect = width / Math.max(1e-6, height)
  if (h.includes("e")) width += dx
  if (h.includes("w")) { width -= dx; left += dx }
  if (h.includes("s")) height += dy
  if (h.includes("n")) { height -= dy; top += dy }
  if (keepAspect && h.length === 2) {
    // corner handle — lock ratio
    if (width / height > aspect) width = height * aspect
    else height = width / aspect
    if (h.includes("w")) left = r.left + r.width - width
    if (h.includes("n")) top = r.top + r.height - height
  }
  width = Math.max(4, width)
  height = Math.max(4, height)
  if (width === 4 && h.includes("w")) left = r.left + r.width - 4
  if (height === 4 && h.includes("n")) top = r.top + r.height - 4
  return { left, top, width, height }
}

export interface SnapResult { dx: number; dy: number; vx: number[]; hy: number[] }

/** Snap candidate lines: slide edges/center + other elements' edges/centers. */
export function snapDelta(
  moving: Rect,
  others: SlideElement[],
  stage: { w: number; h: number },
  thresh = 6
): SnapResult {
  const cx = moving.left + moving.width / 2
  const cy = moving.top + moving.height / 2
  const xs = [
    { v: 0, at: moving.left }, { v: stage.w / 2, at: cx },
    { v: stage.w, at: moving.left + moving.width },
  ]
  const ys = [
    { v: 0, at: moving.top }, { v: stage.h / 2, at: cy },
    { v: stage.h, at: moving.top + moving.height },
  ]
  for (const e of others) {
    if (e.hidden) continue
    xs.push(
      { v: e.left, at: moving.left }, { v: e.left, at: moving.left + moving.width },
      { v: e.left + e.width, at: moving.left }, { v: e.left + e.width, at: moving.left + moving.width },
      { v: e.left + e.width / 2, at: cx },
    )
    ys.push(
      { v: e.top, at: moving.top }, { v: e.top, at: moving.top + moving.height },
      { v: e.top + e.height, at: moving.top }, { v: e.top + e.height, at: moving.top + moving.height },
      { v: e.top + e.height / 2, at: cy },
    )
  }
  let dx = 0, dy = 0
  const vx: number[] = [], hy: number[] = []
  let bestX = thresh + 1, bestY = thresh + 1
  for (const s of xs) {
    const d = Math.abs(s.v - s.at)
    if (d < bestX) { bestX = d; dx = s.v - s.at; vx.length = 0; vx.push(s.v) }
    else if (d === bestX && !vx.includes(s.v)) vx.push(s.v)
  }
  for (const s of ys) {
    const d = Math.abs(s.v - s.at)
    if (d < bestY) { bestY = d; dy = s.v - s.at; hy.length = 0; hy.push(s.v) }
    else if (d === bestY && !hy.includes(s.v)) hy.push(s.v)
  }
  if (bestX > thresh) { dx = 0; vx.length = 0 }
  if (bestY > thresh) { dy = 0; hy.length = 0 }
  return { dx, dy, vx, hy }
}
