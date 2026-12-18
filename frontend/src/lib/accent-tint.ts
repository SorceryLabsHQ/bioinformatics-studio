/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Accent-tinted chip color math shared by TintedChip and any surface
 * that wants the same per-seed accent variation: hue-rotate --primary
 * by a SMALL deterministic per-seed offset (±36°) plus a lightness
 * nudge, so chips stay in the accent's hue family but remain
 * distinguishable — a full 0–360 rotation would turn a green accent
 * blue. `hsl(from …)` is ignored by engines without relative-color
 * support — primary-* classes are the fallback. */
export function accentOffset(seed: string): { deg: number; lift: number } {
  let h = 0
  for (const ch of seed) h = (h * 31 + ch.charCodeAt(0)) | 0
  h = Math.abs(h)
  return { deg: (h % 73) - 36, lift: ((h >> 8) % 13) - 6 }
}

export function accentColor(seed: string): string {
  const { deg, lift } = accentOffset(seed)
  return `hsl(from var(--primary) calc(h + ${deg}) s calc(l + ${lift}%))`
}

/** failed rows wear the Appearance node-pattern texture tiled in red —
 *  feed this to patternFor() as the tint color */
export const FAILED_PATTERN_TINT =
  "color-mix(in srgb, #ef4444 16%, transparent)"
