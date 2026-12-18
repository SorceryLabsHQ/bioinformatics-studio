/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Bridges the app theme (Settings → Appearance → light/dark/system) to
 * the one thing in the viewer that can't read Tailwind classes: the
 * WebGL stage background. Everything else in the viewer is built from
 * the same CSS variables as the rest of the app, so it follows the
 * theme on its own.
 *
 * The stage colour is *derived from* the app's `--background` token —
 * not a hard-coded black/white — so the 3D scene sits flush with the
 * surrounding panels in every theme. */

/** How the 3D scene background is chosen. `theme` follows the app. */
export type SceneBg = "theme" | "light" | "dark"

export const SCENE_BG_OPTIONS: { value: SceneBg; label: string }[] = [
  { value: "theme", label: "Match app theme" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
]

export function isSceneBg(v: unknown): v is SceneBg {
  return v === "theme" || v === "light" || v === "dark"
}

/** used when a token can't be resolved (no canvas, SSR, tests) —
 *  matches the stylesheet's own light/dark `--background` */
export const FALLBACK_BG = { light: "#ffffff", dark: "#0a0a0a" } as const

const SENTINEL = "#010203"

/** Any CSS colour the browser understands (incl. oklch, which NGL's
 *  colour parser doesn't) → "#rrggbb". null when it can't be
 *  resolved, so callers fall back instead of painting black. */
export function cssColorToHex(color: string): string | null {
  if (!color) return null
  try {
    const ctx = document.createElement("canvas").getContext("2d")
    if (!ctx) return null
    ctx.fillStyle = SENTINEL
    ctx.fillStyle = color
    // an invalid colour leaves the sentinel in place
    if (ctx.fillStyle === SENTINEL) return null
    ctx.clearRect(0, 0, 1, 1)
    ctx.fillRect(0, 0, 1, 1)
    const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data
    if (a === 0) return null
    return "#" + [r, g, b].map((n) => n.toString(16).padStart(2, "0")).join("")
  } catch {
    return null
  }
}

/** current value of a theme CSS variable, e.g. "--background" */
export function themeToken(
  name: string,
  root: HTMLElement = document.documentElement,
): string | null {
  try {
    const v = getComputedStyle(root).getPropertyValue(name).trim()
    return v || null
  } catch {
    return null
  }
}

/** Stage background for the current theme + override. `appDark` is the
 *  resolved app mode (see useResolvedMode); explicit light/dark
 *  overrides ignore the theme. */
export function sceneBackground(mode: SceneBg, appDark: boolean): string {
  if (mode === "light") return FALLBACK_BG.light
  if (mode === "dark") return FALLBACK_BG.dark
  const token = themeToken("--background")
  return (
    (token && cssColorToHex(token)) ||
    (appDark ? FALLBACK_BG.dark : FALLBACK_BG.light)
  )
}

/* Accent hues for things NGL paints directly (repr colorValue params
 * can't read Tailwind tokens). The hue is fixed — pocket gold, measure
 * sky — but the value is derived per theme via color-mix, mixed toward
 * black in light mode and white in dark, so highlights keep contrast
 * on both backgrounds. */

export const ACCENT = {
  gold: "#ffb020",   // pocket surface (site view)
  amber: "#f59e0b",  // sequence highlight
  sky: "#0284c7",    // measurements
  orange: "#f97316", // interface chain A
  cyan: "#22d3ee",   // interface chain B
} as const

/** theme-adaptive accent as an NGL colorValue (0xrrggbb) */
export function accentValue(base: string, appDark: boolean): number {
  const hex =
    cssColorToHex(
      `color-mix(in oklab, ${base}, ${appDark ? "white 15%" : "black 10%"})`
    ) ?? base
  return parseInt(hex.slice(1), 16)
}

/** NGL draws its hover tooltip itself (a bare dark box). Re-skin it with
 *  the popover tokens — as `var()` references, so it follows theme
 *  changes live without any JS. */
export function styleStageTooltip(el: HTMLElement | null | undefined) {
  if (!el) return
  const s = el.style
  s.background = "var(--popover)"
  s.color = "var(--popover-foreground)"
  s.borderWidth = "1px"
  s.borderStyle = "solid"
  s.borderColor = "var(--border)"
  s.borderRadius = "var(--radius-md)"
  s.padding = "4px 8px"
  s.fontSize = "12px"
  s.fontFamily = "inherit"
  s.boxShadow = "0 4px 12px rgb(0 0 0 / 0.25)"
}
