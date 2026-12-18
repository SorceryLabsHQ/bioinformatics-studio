/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useEffect, useState } from "react"
import { api } from "@/lib/api"
import { subscribeWs } from "@/lib/ws"

/* Each accent carries a light- and dark-mode variant — the same hue,
 * adjusted so contrast holds on both surfaces (shadcn does the same:
 * e.g. their blue is 0.488 L in light, 0.623 L in dark). */
export const ACCENTS = [
  // "auto" = no override: falls back to the stylesheet's neutrals —
  // near-black on light, near-white on dark (shadcn defaults).
  { id: "auto", label: "Auto", light: "", dark: "" },
  { id: "blue", label: "Blue", light: "oklch(0.546 0.18 262)", dark: "oklch(0.707 0.165 254.624)" },
  { id: "green", label: "Green", light: "oklch(0.60 0.13 160)", dark: "oklch(0.765 0.177 163.223)" },
  { id: "purple", label: "Purple", light: "oklch(0.60 0.20 305)", dark: "oklch(0.714 0.203 305.504)" },
  { id: "orange", label: "Orange", light: "oklch(0.65 0.17 50)", dark: "oklch(0.75 0.183 55.934)" },
] as const

const ACCENT_VARS = ["--primary", "--accent", "--ring", "--sidebar-primary"] as const

export type AccentId = (typeof ACCENTS)[number]["id"]
export type Mode = "light" | "dark"

export function resolvedMode(): Mode {
  return document.documentElement.classList.contains("dark") ? "dark" : "light"
}

/** Reactive resolved mode — flips live on theme change AND on system
 *  prefers-color-scheme changes while theme="system". */
export function useResolvedMode(): Mode {
  const [mode, setMode] = useState<Mode>(resolvedMode)
  useEffect(() => {
    const root = document.documentElement
    const obs = new MutationObserver(() => setMode(resolvedMode()))
    obs.observe(root, { attributes: true, attributeFilter: ["class"] })
    return () => obs.disconnect()
  }, [])
  return mode
}

export const FONTS = [
  { id: "archivo", label: "Ag", name: "Default", value: "'Archivo', 'Geist Variable', sans-serif" },
  { id: "poppins", label: "Ag", name: "Poppins", value: "'Poppins', sans-serif" },
  { id: "geist", label: "Ag", name: "Geist", value: "'Geist Variable', sans-serif" },
  { id: "typewriter", label: "Ag", name: "Typewriter", value: "'Courier Prime', 'Courier New', monospace" },
  { id: "jetbrains", label: "Ag", name: "JetBrains Mono", value: "'JetBrains Mono', ui-monospace, monospace" },
  { id: "hand", label: "Ag", name: "Handwritten", value: "'Kevin Sans Hand', 'Kevin Sans', 'Caveat', cursive" },
  { id: "system", label: "Ag", name: "System", value: "system-ui, sans-serif" },
  { id: "mono", label: "Ag", name: "Mono", value: "ui-monospace, monospace" },
] as const

export type FontId = (typeof FONTS)[number]["id"]

/** Font each UI style ships with — the Font style picker marks this
 *  entry as the theme default, and the "Default" font choice resolves
 *  to it (so "Default" is theme-aware: Archivo on Editorial/Neo,
 *  Handwritten on Looseleaf). */
export const THEME_DEFAULT_FONT: Record<UiStyleId, FontId> = {
  ed: "archivo",
  neo: "archivo",
  ll: "hand",
}

export const FONT_SIZES = [
  { id: "compact", label: "Compact", px: 13 },
  { id: "default", label: "Default", px: 15 },
  { id: "comfortable", label: "Comfortable", px: 16 },
  { id: "large", label: "Large", px: 18 },
] as const

export type FontSizeId = (typeof FONT_SIZES)[number]["id"]

const KEYS = {
  accent: "sorcery-accent",
  font: "sorcery-font",
  fontSize: "sorcery-font-size",
  nodePattern: "sorcery-node-pattern",
  statsVisible: "sorcery-stats-visible",
  statsCells: "sorcery-stats-cells",
  uiStyle: "sorcery-ui-style",
  runeCollapse: "sorcery-rune-collapse",
} as const

/** Component-level skins — "ed" (Editorial) IS the baseline: the Swiss/
 *  editorial look is baked into the tokens in index.css, so it applies
 *  NO theme-* class. "neo" is the neobrutalism blue palette
 *  (neobrutalism.dev) mapped onto the shadcn tokens: black borders,
 *  hard offset shadows, blue primary. Applied as a `theme-<id>` class
 *  on <html>; all overrides live in index.css so skins are purely
 *  declarative. */
export const UI_STYLES = [
  { id: "ed", label: "Editorial" },
  { id: "neo", label: "Neobrutalism" },
  { id: "ll", label: "Looseleaf" },
] as const
export type UiStyleId = (typeof UI_STYLES)[number]["id"]

/** The terminal-toolbar stat cells — id is the persisted key, label is
 *  what both the strip and the settings list render. */
export const STAT_CELLS = [
  { id: "cpu", label: "CPU USAGE" },
  { id: "ram", label: "RAM USAGE" },
  { id: "gpu", label: "GPU USAGE" },
  { id: "disk", label: "DISK USAGE" },
  { id: "load", label: "LOAD" },
  { id: "ip", label: "SERVER IP" },
  { id: "uptime", label: "UPTIME" },
  { id: "status", label: "STATUS" },
] as const
export type StatCellId = (typeof STAT_CELLS)[number]["id"]

/** Cells shown out of the box — the newer ones (disk/load/uptime) are
 *  available in settings but default off. */
const DEFAULT_STAT_CELLS = new Set<string>(["cpu", "ram", "ip", "status"])

/** localStorage key ThemeProvider reads — kept here so ws-driven theme
 *  changes can write it too. */
export const THEME_KEY = "sorcery-theme"
/** Same-window notification for ws-driven theme changes — localStorage
 *  writes don't fire `storage` in the writing window, so the provider
 *  listens for this CustomEvent as well. */
export const THEME_SYNC_EVENT = "sorcery-theme-sync"

/** Persist to the backend settings store; localStorage stays the offline
 *  fallback so appearance applies before the backend answers. */
function persist(key: string, value: unknown) {
  api.setSetting(key, value).catch(() => {})
}

export function applyAccent(id: string, mode: Mode = resolvedMode()) {
  const a = ACCENTS.find((x) => x.id === id)
  if (!a) return
  const root = document.documentElement
  const value = mode === "dark" ? a.dark : a.light
  if (id === "auto" || !value) {
    for (const v of ACCENT_VARS) root.style.removeProperty(v)
    return
  }
  for (const v of ACCENT_VARS) root.style.setProperty(v, value)
}

/** The style actually applied to <html> right now — applyFont reads this
 *  (not localStorage) so a mid-switch re-apply resolves against the new
 *  style, not the still-stale stored id. */
function activeUiStyle(): UiStyleId {
  const root = document.documentElement
  for (const s of UI_STYLES) {
    if (s.id !== "ed" && root.classList.contains(`theme-${s.id}`)) return s.id
  }
  return "ed"
}

export function applyFont(id: string) {
  /* "archivo" is the "Default" entry — it resolves to the active style's
   * default font (THEME_DEFAULT_FONT), so Default means Archivo on
   * Editorial/Neobrutalism and Handwritten on Looseleaf. Explicit picks
   * apply verbatim. */
  const eff = id === "archivo" ? (THEME_DEFAULT_FONT[activeUiStyle()] ?? "archivo") : id
  const f = FONTS.find((x) => x.id === eff)
  if (f) {
    const root = document.documentElement
    root.style.setProperty("--font-sans", f.value)
    /* @theme inline bakes the Poppins stack into the font-sans utility at
     * build time, so the var alone never reaches html — the family itself
     * has to be set for the app to inherit it. */
    root.style.fontFamily = f.value
  }
  window.dispatchEvent(new Event(APPEARANCE_EVENT))
}

export function applyFontSize(id: string) {
  const f = FONT_SIZES.find((x) => x.id === id) ?? FONT_SIZES[1]
  document.documentElement.style.fontSize = `${f.px}px`
  window.dispatchEvent(new Event(APPEARANCE_EVENT))
}

/** Same-window signal that --font-sans / root font-size changed — setFont
 *  and setFontSize fire it so mounted editors can updateOptions live. */
export const APPEARANCE_EVENT = "sorcery-appearance-changed"

/* Editor font follows the Appearance settings — the chosen family IS
 * --font-sans (there's one font setting, not a separate mono pick), and
 * the size rides the root font-size at ~85% so Compact/Comfortable move
 * code with the rest of the UI. */
export function codeFontSpec(): { fontFamily: string; fontSize: number } {
  const cs = getComputedStyle(document.documentElement)
  const fam =
    cs.getPropertyValue("--font-sans").trim() ||
    "'Geist Mono', ui-monospace, SFMono-Regular, Menlo, monospace"
  const px = parseFloat(cs.fontSize) || 15
  return { fontFamily: fam, fontSize: Math.round(px * 0.85 * 2) / 2 }
}

/** Reactive codeFontSpec — recomputes on same-window changes and on
 *  storage events (other windows writing the same keys). */
export function useCodeFont(): { fontFamily: string; fontSize: number } {
  const [f, setF] = useState(codeFontSpec)
  useEffect(() => {
    const update = () => setF(codeFontSpec())
    window.addEventListener(APPEARANCE_EVENT, update)
    window.addEventListener("storage", update)
    return () => {
      window.removeEventListener(APPEARANCE_EVENT, update)
      window.removeEventListener("storage", update)
    }
  }, [])
  return f
}

export function setAccent(id: string) {
  applyAccent(id, resolvedMode())
  localStorage.setItem(KEYS.accent, id)
  persist("appearance.accent", id)
}

export function setFont(id: string) {
  applyFont(id)
  localStorage.setItem(KEYS.font, id)
  persist("appearance.font", id)
}

export function setFontSize(id: FontSizeId) {
  applyFontSize(id)
  localStorage.setItem(KEYS.fontSize, id)
  persist("appearance.fontSize", id)
}

/* Node-header texture — the canvas reads it through patternFor(); the
 * APPEARANCE_EVENT ping re-renders mounted nodes/palette tiles live,
 * same channel font changes use. */
export function setNodePattern(id: string) {
  localStorage.setItem(KEYS.nodePattern, id)
  persist("appearance.nodePattern", id)
  window.dispatchEvent(new Event(APPEARANCE_EVENT))
}

export function storedAccent() {
  return localStorage.getItem(KEYS.accent) || "blue"
}
export function storedFont() {
  return localStorage.getItem(KEYS.font) || "archivo"
}
export function storedFontSize(): FontSizeId {
  const v = localStorage.getItem(KEYS.fontSize)
  return (FONT_SIZES.some((f) => f.id === v) ? v : "default") as FontSizeId
}
/** Raw stored id — the canvas's patternFor() owns validation/fallback.
 *  Default mirrors DEFAULT_NODE_PATTERN in canvas/model/dtypes.ts. */
export function storedNodePattern(): string {
  return localStorage.getItem(KEYS.nodePattern) || "crosshatch"
}

/** Ghost-fan collapse threshold — collapse previews when the fan has
 *  at least this many cards. 0 = never collapse. Default 3: a full
 *  fan collapses, one or two stay open. */
export function storedRuneCollapse(): number {
  const v = parseInt(localStorage.getItem(KEYS.runeCollapse) || "3", 10)
  return Number.isFinite(v) ? v : 3
}

export function setRuneCollapse(n: number) {
  localStorage.setItem(KEYS.runeCollapse, String(n))
  persist("appearance.runeCollapse", n)
  window.dispatchEvent(new Event(APPEARANCE_EVENT))
}

export function storedUiStyle(): UiStyleId {
  const v = localStorage.getItem(KEYS.uiStyle)
  /* stale ids (removed skins/"default"/anything unlisted) fall back
   * to "ll" — Looseleaf is the shipping default; "ed" stays the
   * classless baseline tokens in index.css */
  return (UI_STYLES.some((s) => s.id === v) ? v : "ll") as UiStyleId
}
export function applyUiStyle(id: UiStyleId) {
  const root = document.documentElement
  for (const s of UI_STYLES) root.classList.remove(`theme-${s.id}`)
  if (id !== "ed") root.classList.add(`theme-${id}`)
  /* re-resolve the stored font — "Default" tracks the style's font
   * (THEME_DEFAULT_FONT), explicit picks reapply unchanged */
  applyFont(storedFont())
  window.dispatchEvent(new Event(APPEARANCE_EVENT))
}
export function setUiStyle(id: UiStyleId) {
  applyUiStyle(id)
  localStorage.setItem(KEYS.uiStyle, id)
  persist("appearance.uiStyle", id)
}

/* Terminal-toolbar stats (CPU/RAM/SERVER IP/STATUS) — user-level
 * visibility toggle, default ON (the strip has always been there).
 * Stored "1"/"0" so any future value stays parseable. */
export function setStatsVisible(v: boolean) {
  localStorage.setItem(KEYS.statsVisible, v ? "1" : "0")
  persist("appearance.statsVisible", v)
  window.dispatchEvent(new Event(APPEARANCE_EVENT))
}
export function storedStatsVisible(): boolean {
  return localStorage.getItem(KEYS.statsVisible) !== "0"
}

/* Per-cell visibility — JSON array of enabled STAT_CELLS ids. Absent
 * = DEFAULT_STAT_CELLS (optional cells like DISK only render when the
 * backend sends them anyway). */
export function storedStatsCells(): Set<string> {
  try {
    const raw = localStorage.getItem(KEYS.statsCells)
    if (raw === null) return new Set(DEFAULT_STAT_CELLS)
    const arr = JSON.parse(raw)
    return new Set(Array.isArray(arr) ? arr.filter((x) => typeof x === "string") : [])
  } catch {
    return new Set(DEFAULT_STAT_CELLS)
  }
}
export function setStatsCell(id: StatCellId, on: boolean) {
  const cells = storedStatsCells()
  if (on) cells.add(id)
  else cells.delete(id)
  const arr = [...cells]
  localStorage.setItem(KEYS.statsCells, JSON.stringify(arr))
  persist("appearance.statsCells", arr)
  window.dispatchEvent(new Event(APPEARANCE_EVENT))
}

/** Reactive storedStatsVisible + storedStatsCells — same
 *  APPEARANCE_EVENT + storage channels as useNodePattern. */
export function useStatsVisible(): { visible: boolean; cells: Set<string> } {
  const [v, setV] = useState(() => ({
    visible: storedStatsVisible(),
    cells: storedStatsCells(),
  }))
  useEffect(() => {
    const update = () =>
      setV({ visible: storedStatsVisible(), cells: storedStatsCells() })
    window.addEventListener(APPEARANCE_EVENT, update)
    window.addEventListener("storage", update)
    return () => {
      window.removeEventListener(APPEARANCE_EVENT, update)
      window.removeEventListener("storage", update)
    }
  }, [])
  return v
}

/** Reactive storedNodePattern — mirrors useCodeFont: same-window
 *  APPEARANCE_EVENT plus cross-window storage events. */
export function useRuneCollapse(): number {
  const [n, setN] = useState(storedRuneCollapse)
  useEffect(() => {
    const update = () => setN(storedRuneCollapse())
    window.addEventListener(APPEARANCE_EVENT, update)
    window.addEventListener("storage", update)
    return () => {
      window.removeEventListener(APPEARANCE_EVENT, update)
      window.removeEventListener("storage", update)
    }
  }, [])
  return n
}

export function useNodePattern(): string {
  const [p, setP] = useState(storedNodePattern)
  useEffect(() => {
    const update = () => setP(storedNodePattern())
    window.addEventListener(APPEARANCE_EVENT, update)
    window.addEventListener("storage", update)
    return () => {
      window.removeEventListener(APPEARANCE_EVENT, update)
      window.removeEventListener("storage", update)
    }
  }, [])
  return p
}

let modeWatchArmed = false

/** Re-apply the stored accent whenever the resolved mode flips (theme
 *  toggle or system prefers-color-scheme while theme="system") — even
 *  when no settings UI is mounted. */
function armModeWatch() {
  if (modeWatchArmed) return
  modeWatchArmed = true
  let last = resolvedMode()
  new MutationObserver(() => {
    const now = resolvedMode()
    if (now !== last) {
      last = now
      applyAccent(storedAccent(), now)
    }
  }).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["class"],
  })
}

/** Apply every stored appearance override at boot — before React mounts,
 *  so there's no flash of default styling and no dependency on the
 *  settings dialog being opened. */
export function applyStoredAppearance() {
  applyFontSize(storedFontSize())
  applyAccent(storedAccent())
  applyFont(storedFont())
  applyUiStyle(storedUiStyle())
  armModeWatch()
}

/* ---- cross-window / cross-machine sync ------------------------------------
 * Three channels, one semantic ("this user's appearance changed"):
 *  - storage event    : another tab/window of this browser wrote the key
 *  - settings.changed : backend push over /ws — reaches OTHER machines
 *                       and windows that missed the localStorage write
 *  - hydrate          : on login, backend wins over stale localStorage */

/** Apply one remote setting. Handles both the localStorage write and the
 *  live DOM update; theme rides a CustomEvent into ThemeProvider state. */
export function syncRemoteSetting(key: string, value: unknown) {
  // the boolean flag + the cell list — handled before the string-only
  // switch below
  if (key === "appearance.statsVisible") {
    if (typeof value !== "boolean") return
    localStorage.setItem(KEYS.statsVisible, value ? "1" : "0")
    window.dispatchEvent(new Event(APPEARANCE_EVENT))
    return
  }
  if (key === "appearance.statsCells") {
    if (!Array.isArray(value)) return
    localStorage.setItem(KEYS.statsCells, JSON.stringify(value))
    window.dispatchEvent(new Event(APPEARANCE_EVENT))
    return
  }
  if (typeof value !== "string" && value !== null) return
  switch (key) {
    case "appearance.accent":
      if (value === null) break
      localStorage.setItem(KEYS.accent, value)
      applyAccent(value, resolvedMode())
      break
    case "appearance.font":
      if (value === null) break
      localStorage.setItem(KEYS.font, value)
      applyFont(value)
      break
    case "appearance.fontSize":
      if (value === null) break
      localStorage.setItem(KEYS.fontSize, value)
      applyFontSize(value as FontSizeId)
      break
    case "appearance.nodePattern":
      if (value === null) break
      localStorage.setItem(KEYS.nodePattern, value)
      window.dispatchEvent(new Event(APPEARANCE_EVENT))
      break
    case "appearance.uiStyle":
      if (value === null) break
      localStorage.setItem(KEYS.uiStyle, value)
      applyUiStyle(storedUiStyle())
      break
    case "appearance.theme":
      if (value === null) break
      localStorage.setItem(THEME_KEY, value)
      window.dispatchEvent(new CustomEvent(THEME_SYNC_EVENT, { detail: value }))
      break
    default:
      break // not an appearance key — someone else's concern
  }
}

/** Backend is the cross-machine source of truth — on login, pull user
 *  settings and let stored appearance.* win over this browser's
 *  localStorage. Missing keys leave local values alone (first device). */
export async function hydrateAppearance() {
  try {
    const s = await api.settings()
    for (const key of [
      "appearance.accent",
      "appearance.font",
      "appearance.fontSize",
      "appearance.nodePattern",
      "appearance.statsVisible",
      "appearance.statsCells",
      "appearance.uiStyle",
      "appearance.theme",
    ])
      if (key in s) syncRemoteSetting(key, s[key])
  } catch {
    // offline / pre-auth — localStorage snapshot already applied
  }
}

/** Same-browser propagation without the backend: another window wrote
 *  an appearance key to localStorage — re-apply it here. */
function onStorage(e: StorageEvent) {
  if (e.key === KEYS.accent && e.newValue) applyAccent(e.newValue, resolvedMode())
  else if (e.key === KEYS.font && e.newValue) applyFont(e.newValue)
  else if (e.key === KEYS.fontSize && e.newValue)
    applyFontSize(e.newValue as FontSizeId)
  else if (e.key === KEYS.nodePattern && e.newValue)
    window.dispatchEvent(new Event(APPEARANCE_EVENT))
  else if (e.key === KEYS.statsVisible)
    window.dispatchEvent(new Event(APPEARANCE_EVENT))
  else if (e.key === KEYS.statsCells)
    window.dispatchEvent(new Event(APPEARANCE_EVENT))
  else if (e.key === KEYS.uiStyle && e.newValue)
    applyUiStyle(e.newValue as UiStyleId)
  // sorcery-theme is handled inside ThemeProvider (it owns the state)
}

let syncArmed = false

/** Arm the sync channels once per window: ws settings.changed pushes +
 *  the storage event for plain localStorage writes. */
export function subscribeAppearanceSync(): () => void {
  const unWs = subscribeWs((ev) => {
    if (ev.type === "settings.changed") {
      const d = ev.data as { key: string; value: unknown; scope?: string }
      if (d.scope !== "workspace") syncRemoteSetting(d.key, d.value)
    }
  })
  if (!syncArmed) {
    syncArmed = true
    window.addEventListener("storage", onStorage)
  }
  return unWs
}
