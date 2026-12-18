/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Pure deck operations — every mutation goes through these so the
 * store, undo stack and collab ingest share one semantic layer. All
 * functions return NEW objects (structural sharing); none mutate. */

import type {
  DeckDoc,
  Outline,
  Slide,
  SlideElement,
  SlideBackground,
  ShapeEl,
  TableEl,
  TextEl,
} from "./types"

export const uid = (): string =>
  `e${Date.now().toString(36)}${Math.random().toString(36).slice(2, 9)}`

/* brand mark — every new slide carries the Studio "B" in the
 * bottom-right corner as a plain image element (URL src, not baked
 * into the background) so users can move, resize or delete it like
 * anything else. pptx-write's toDataUri fetches it at export time. */
export const BRAND_SRC = "/b_icon_light.svg"

function brandEl(size: { w: number; h: number }): SlideElement {
  const h = 40
  const w = Math.round(h * (209 / 168)) // svg viewBox aspect
  return {
    id: uid(), type: "image", src: BRAND_SRC, sizing: "contain",
    name: "brand", left: size.w - w - 28, top: size.h - h - 24,
    width: w, height: h, rotate: 0,
  } as SlideElement
}

export const newDeck = (w = 1280, h = 720): DeckDoc => ({
  v: 1,
  size: { w, h },
  slides: [{ id: uid(), elements: [brandEl({ w, h })] }],
})

/** Canonical JSON — key order fixed by construction so string compare
 *  is a valid dirty check. */
export const canonical = (d: DeckDoc): string => JSON.stringify(d)

export function slideAt(d: DeckDoc, slideId: string): Slide | undefined {
  return d.slides.find((s) => s.id === slideId)
}

export function elementAt(
  d: DeckDoc,
  slideId: string,
  elId: string
): SlideElement | undefined {
  return slideAt(d, slideId)?.elements.find((e) => e.id === elId)
}

function mapSlide(d: DeckDoc, slideId: string, f: (s: Slide) => Slide): DeckDoc {
  return { ...d, slides: d.slides.map((s) => (s.id === slideId ? f(s) : s)) }
}

/* ---- slides -------------------------------------------------------------- */

export function addSlide(d: DeckDoc, afterId?: string): { deck: DeckDoc; id: string } {
  const slide: Slide = { id: uid(), elements: [brandEl(d.size)] }
  const idx = afterId ? d.slides.findIndex((s) => s.id === afterId) : -1
  const slides = [...d.slides]
  slides.splice(idx >= 0 ? idx + 1 : slides.length, 0, slide)
  return { deck: { ...d, slides }, id: slide.id }
}

export function duplicateSlide(d: DeckDoc, slideId: string): { deck: DeckDoc; id: string } {
  const src = slideAt(d, slideId)
  if (!src) return { deck: d, id: slideId }
  const copy: Slide = JSON.parse(JSON.stringify(src)) as Slide
  copy.id = uid()
  for (const e of copy.elements) e.id = uid()
  const idx = d.slides.findIndex((s) => s.id === slideId)
  const slides = [...d.slides]
  slides.splice(idx + 1, 0, copy)
  return { deck: { ...d, slides }, id: copy.id }
}

export function deleteSlide(d: DeckDoc, slideId: string): DeckDoc {
  if (d.slides.length <= 1) {
    // last slide can't go — clear it instead of producing an empty deck
    return mapSlide(d, slideId, (s) => ({ ...s, elements: [], background: undefined, notes: undefined }))
  }
  return { ...d, slides: d.slides.filter((s) => s.id !== slideId) }
}

export function moveSlide(d: DeckDoc, slideId: string, toIndex: number): DeckDoc {
  const from = d.slides.findIndex((s) => s.id === slideId)
  if (from < 0) return d
  const slides = [...d.slides]
  const [s] = slides.splice(from, 1)
  slides.splice(Math.max(0, Math.min(toIndex, slides.length)), 0, s)
  return { ...d, slides }
}

export function setSlideBackground(d: DeckDoc, slideId: string, bg?: SlideBackground): DeckDoc {
  return mapSlide(d, slideId, (s) => ({ ...s, background: bg }))
}

export function setSlideNotes(d: DeckDoc, slideId: string, notes: string): DeckDoc {
  return mapSlide(d, slideId, (s) => ({ ...s, notes }))
}

/* ---- elements ------------------------------------------------------------ */

export function addElement<T extends SlideElement>(
  d: DeckDoc,
  slideId: string,
  el: T
): DeckDoc {
  return mapSlide(d, slideId, (s) => ({ ...s, elements: [...s.elements, el] }))
}

export function updateElement(
  d: DeckDoc,
  slideId: string,
  elId: string,
  patch: Partial<SlideElement>
): DeckDoc {
  return mapSlide(d, slideId, (s) => ({
    ...s,
    elements: s.elements.map((e) =>
      e.id === elId ? ({ ...e, ...patch } as SlideElement) : e
    ),
  }))
}

export function updateElements(
  d: DeckDoc,
  slideId: string,
  elIds: string[],
  patch: Partial<SlideElement>
): DeckDoc {
  const set = new Set(elIds)
  return mapSlide(d, slideId, (s) => ({
    ...s,
    elements: s.elements.map((e) =>
      set.has(e.id) ? ({ ...e, ...patch } as SlideElement) : e
    ),
  }))
}

export function deleteElements(d: DeckDoc, slideId: string, elIds: string[]): DeckDoc {
  const set = new Set(elIds)
  return mapSlide(d, slideId, (s) => ({
    ...s,
    elements: s.elements.filter((e) => !set.has(e.id)),
  }))
}

/** z-order: element array order = paint order. */
export type ZOp = "front" | "back" | "forward" | "backward"

export function reorderElements(d: DeckDoc, slideId: string, elIds: string[], op: ZOp): DeckDoc {
  const s = slideAt(d, slideId)
  if (!s) return d
  const els = [...s.elements]
  const idxOf = (id: string) => els.findIndex((e) => e.id === id)
  const ids = [...elIds].sort((a, b) =>
    op === "front" || op === "forward" ? idxOf(b) - idxOf(a) : idxOf(a) - idxOf(b)
  )
  for (const id of ids) {
    const i = idxOf(id)
    if (i < 0) continue
    const [el] = els.splice(i, 1)
    if (op === "front") els.push(el)
    else if (op === "back") els.unshift(el)
    else if (op === "forward") els.splice(Math.min(i + 1, els.length), 0, el)
    else els.splice(Math.max(i - 1, 0), 0, el)
  }
  return mapSlide(d, slideId, (x) => ({ ...x, elements: els }))
}

export type AlignOp = "left" | "centerX" | "right" | "top" | "centerY" | "bottom"

/** Align selected elements to each other (selection bounds) or to the
 *  slide when only one is selected. */
export function alignElements(
  d: DeckDoc,
  slideId: string,
  elIds: string[],
  op: AlignOp
): DeckDoc {
  const s = slideAt(d, slideId)
  if (!s || elIds.length === 0) return d
  const set = new Set(elIds)
  const sel = s.elements.filter((e) => set.has(e.id))
  if (sel.length === 0) return d
  const bound =
    sel.length > 1
      ? {
          l: Math.min(...sel.map((e) => e.left)),
          t: Math.min(...sel.map((e) => e.top)),
          r: Math.max(...sel.map((e) => e.left + e.width)),
          b: Math.max(...sel.map((e) => e.top + e.height)),
        }
      : { l: 0, t: 0, r: d.size.w, b: d.size.h }
  return mapSlide(d, slideId, (x) => ({
    ...x,
    elements: x.elements.map((e) => {
      if (!set.has(e.id)) return e
      const p: { left?: number; top?: number } = {}
      if (op === "left") p.left = bound.l
      else if (op === "right") p.left = bound.r - e.width
      else if (op === "centerX") p.left = (bound.l + bound.r - e.width) / 2
      else if (op === "top") p.top = bound.t
      else if (op === "bottom") p.top = bound.b - e.height
      else p.top = (bound.t + bound.b - e.height) / 2
      return { ...e, ...p }
    }),
  }))
}

/** Table edits — cell text, row/column insert/delete/resize, keeping
 *  the width/height fraction arrays normalized to 1. */
export type TableOp =
  | { kind: "cell"; r: number; c: number; text: string }
  | { kind: "insRow"; at: number }
  | { kind: "delRow"; at: number }
  | { kind: "insCol"; at: number }
  | { kind: "delCol"; at: number }
  /** set row r's absolute height in px — other rows keep theirs and
   *  the table grows/shrinks to the new sum */
  | { kind: "rowSize"; r: number; px: number }
  | { kind: "colSize"; c: number; px: number }
  /** set row r to px; r+1 absorbs the difference — table height and
   *  other rows unchanged (interior boundary drag) */
  | { kind: "rowBorder"; r: number; px: number }
  | { kind: "colBorder"; c: number; px: number }
  | { kind: "theme"; theme: TableTheme }

/* table themes rewrite cell fills/colors/bold + the border — applied
 * to real cell data so they export to .pptx as plain formatting
 * (a render-time theme field would silently drop on save) */
export type TableTheme =
  | "plain" | "header" | "banded" | "grid" | "minimal" | "dark"
  | "indigo" | "emerald" | "rose" | "sky" | "mono"

interface TableThemeDef {
  /** chip color for the inspector button */
  chip: string
  border: Outline
  /** filled header row (bold implied) */
  header?: { fill: string; color: string }
  /** bold-but-unfilled header row */
  headBold?: boolean
  /** alternating body row fill (every other body row) */
  band?: string
  bodyFill?: string
  bodyColor?: string
}

const T = (def: TableThemeDef) => def

export const TABLE_THEME_DEFS: Record<TableTheme, TableThemeDef> = {
  plain:   T({ chip: "#9ca3af", border: { color: "#9ca3af", width: 1 } }),
  header:  T({ chip: "#2f5fb3", border: { color: "#9ca3af", width: 1 },
               header: { fill: "#2f5fb3", color: "#ffffff" } }),
  banded:  T({ chip: "#5b8def", border: { color: "#9ca3af", width: 1 },
               header: { fill: "#2f5fb3", color: "#ffffff" }, band: "#eef2fa" }),
  grid:    T({ chip: "#1f1f1f", border: { color: "#1f1f1f", width: 1.5 }, headBold: true }),
  minimal: T({ chip: "#e5e7eb", border: { color: "transparent", width: 0 }, headBold: true }),
  dark:    T({ chip: "#111827", border: { color: "#4b5563", width: 1 },
               header: { fill: "#111827", color: "#ffffff" },
               band: "#374151", bodyFill: "#1f2937", bodyColor: "#f3f4f6" }),
  /* modern accents — soft pastel banding + saturated header */
  indigo:  T({ chip: "#4f46e5", border: { color: "#c7d2fe", width: 1 },
               header: { fill: "#4f46e5", color: "#ffffff" }, band: "#eef2ff" }),
  emerald: T({ chip: "#059669", border: { color: "#a7f3d0", width: 1 },
               header: { fill: "#059669", color: "#ffffff" }, band: "#ecfdf5" }),
  rose:    T({ chip: "#e11d48", border: { color: "#fecdd3", width: 1 },
               header: { fill: "#e11d48", color: "#ffffff" }, band: "#fff1f2" }),
  sky:     T({ chip: "#0284c7", border: { color: "#bae6fd", width: 1 },
               header: { fill: "#0284c7", color: "#ffffff" }, band: "#f0f9ff" }),
  mono:    T({ chip: "#18181b", border: { color: "#d4d4d8", width: 1 },
               header: { fill: "#18181b", color: "#ffffff" }, band: "#f4f4f5" }),
}

export const TABLE_THEMES = Object.keys(TABLE_THEME_DEFS) as TableTheme[]

export function tableEdit(d: DeckDoc, slideId: string, elId: string, op: TableOp): DeckDoc {
  return mapSlide(d, slideId, (s) => ({
    ...s,
    elements: s.elements.map((e) => {
      if (e.id !== elId || e.type !== "table") return e
      const t = {
        ...e,
        rows: e.rows.map((r) => [...r]),
        colWidths: [...e.colWidths],
        rowHeights: [...e.rowHeights],
      }
      const norm = (arr: number[]) => {
        const sum = arr.reduce((a, b) => a + b, 0) || 1
        return arr.map((x) => x / sum)
      }
      switch (op.kind) {
        case "cell": {
          if (t.rows[op.r]?.[op.c])
            t.rows[op.r][op.c] = { ...t.rows[op.r][op.c], text: op.text }
          break
        }
        case "insRow": {
          const at = Math.max(0, Math.min(op.at, t.rows.length))
          const cols = t.rows[0]?.length ?? 1
          t.rows.splice(at, 0, Array.from({ length: cols }, () => ({ text: "" })))
          t.rowHeights.splice(at, 0, t.rowHeights[at] ?? t.rowHeights[0] ?? 1)
          t.rowHeights = norm(t.rowHeights)
          break
        }
        case "delRow": {
          if (t.rows.length <= 1) break
          const at = Math.max(0, Math.min(op.at, t.rows.length - 1))
          t.rows.splice(at, 1)
          t.rowHeights.splice(at, 1)
          t.rowHeights = norm(t.rowHeights)
          break
        }
        case "insCol": {
          const cols = t.rows[0]?.length ?? 0
          const at = Math.max(0, Math.min(op.at, cols))
          for (const r of t.rows) r.splice(at, 0, { text: "" })
          t.colWidths.splice(at, 0, t.colWidths[at] ?? t.colWidths[0] ?? 1)
          t.colWidths = norm(t.colWidths)
          break
        }
        case "delCol": {
          const cols = t.rows[0]?.length ?? 0
          if (cols <= 1) break
          const at = Math.max(0, Math.min(op.at, cols - 1))
          for (const r of t.rows) r.splice(at, 1)
          t.colWidths.splice(at, 1)
          t.colWidths = norm(t.colWidths)
          break
        }
        case "rowSize": {
          /* absolute px per row → grow/shrink the table, re-derive
           * fractions against the new height */
          const r = Math.max(0, Math.min(op.r, t.rows.length - 1))
          const abs = t.rowHeights.map((h) => h * t.height)
          abs[r] = Math.max(10, op.px)
          const h = abs.reduce((a, b) => a + b, 0)
          t.height = h
          t.rowHeights = abs.map((x) => x / h)
          break
        }
        case "colSize": {
          const c = Math.max(0, Math.min(op.c, t.colWidths.length - 1))
          const abs = t.colWidths.map((w) => w * t.width)
          abs[c] = Math.max(10, op.px)
          const w = abs.reduce((a, b) => a + b, 0)
          t.width = w
          t.colWidths = abs.map((x) => x / w)
          break
        }
        case "rowBorder": {
          /* set row r to px; r+1 absorbs the difference (total stays).
           * absolute semantics — callers feed cumulative drag deltas */
          const r = Math.max(0, Math.min(op.r, t.rows.length - 2))
          const a = t.rowHeights[r] * t.height
          const b = t.rowHeights[r + 1] * t.height
          const na = Math.max(10, Math.min(a + b - 10, op.px))
          t.rowHeights[r] = na / t.height
          t.rowHeights[r + 1] = (a + b - na) / t.height
          break
        }
        case "colBorder": {
          const c = Math.max(0, Math.min(op.c, t.colWidths.length - 2))
          const a = t.colWidths[c] * t.width
          const b = t.colWidths[c + 1] * t.width
          const na = Math.max(10, Math.min(a + b - 10, op.px))
          t.colWidths[c] = na / t.width
          t.colWidths[c + 1] = (a + b - na) / t.width
          break
        }
        case "theme": {
          /* reset fill/color/bold everywhere, then stamp the theme —
           * leftover fills from a previous theme would linger */
          const th = TABLE_THEME_DEFS[op.theme]
          t.border = { ...th.border }
          for (const [ri, row] of t.rows.entries())
            for (const [ci, cell] of row.entries()) {
              const head = ri === 0 && !!th.header
              const band = !!th.band && ri > 0 && ri % 2 === 0
              t.rows[ri][ci] = {
                ...cell,
                bold: head || (th.headBold && ri === 0) || undefined,
                fill: head ? th.header!.fill
                  : band ? th.band
                  : th.bodyFill,
                color: head ? th.header!.color
                  : th.bodyColor,
              }
            }
          break
        }
      }
      return t
    }),
  }))
}

/** Distribute ≥3 selected elements evenly on an axis. */
export function distributeElements(
  d: DeckDoc,
  slideId: string,
  elIds: string[],
  axis: "x" | "y"
): DeckDoc {
  const s = slideAt(d, slideId)
  if (!s || elIds.length < 3) return d
  const set = new Set(elIds)
  const sel = s.elements.filter((e) => set.has(e.id))
  if (sel.length < 3) return d
  const pos = (e: SlideElement) => (axis === "x" ? e.left : e.top)
  const size = (e: SlideElement) => (axis === "x" ? e.width : e.height)
  const sorted = [...sel].sort((a, b) => pos(a) - pos(b))
  const span = pos(sorted[sorted.length - 1]) + size(sorted[sorted.length - 1]) - pos(sorted[0])
  const gap = (span - sorted.reduce((a, e) => a + size(e), 0)) / (sorted.length - 1)
  const target = new Map<string, number>()
  let cur = pos(sorted[0])
  for (const e of sorted) {
    target.set(e.id, cur)
    cur += size(e) + gap
  }
  return mapSlide(d, slideId, (x) => ({
    ...x,
    elements: x.elements.map((e) =>
      target.has(e.id)
        ? axis === "x" ? { ...e, left: target.get(e.id)! } : { ...e, top: target.get(e.id)! }
        : e
    ),
  }))
}

/** Move selected elements by delta, snapped to the slide bounds. */
export function nudgeElements(
  d: DeckDoc,
  slideId: string,
  elIds: string[],
  dx: number,
  dy: number
): DeckDoc {
  const set = new Set(elIds)
  return mapSlide(d, slideId, (s) => ({
    ...s,
    elements: s.elements.map((e) =>
      set.has(e.id) && !e.locked ? { ...e, left: e.left + dx, top: e.top + dy } : e
    ),
  }))
}

/* ---- element factories ---------------------------------------------------- */

export function makeText(left: number, top: number, width: number, height: number): TextEl {
  return {
    id: uid(), type: "text", left, top, width, height, rotate: 0,
    paragraphs: [{ runs: [{ text: "" }] }],
    fontSize: 24, color: "#1f1f1f", align: "left", valign: "top", padding: 4,
  }
}

export function makeShape(
  shape: import("./types").ShapeKind,
  left: number, top: number, width: number, height: number
): ShapeEl {
  return {
    id: uid(), type: "shape", shape, left, top, width, height, rotate: 0,
    fill: { type: "solid", color: "#4f8ff7" },
    outline: { color: "#2f5fb3", width: 1 },
    valign: "middle", align: "center", fontSize: 18, color: "#ffffff", padding: 6,
  }
}

export function makeLine(x1: number, y1: number, x2: number, y2: number): SlideElement {
  const left = Math.min(x1, x2)
  const top = Math.min(y1, y2)
  return {
    id: uid(), type: "line", left, top,
    width: Math.max(1, Math.abs(x2 - x1)), height: Math.max(1, Math.abs(y2 - y1)),
    rotate: 0, x1, y1, x2, y2, color: "#1f1f1f", lineWidth: 2, style: "solid",
    arrowStart: "none", arrowEnd: "arrow",
  } as SlideElement
}

export function makeImage(src: string, left: number, top: number, width: number, height: number): SlideElement {
  return { id: uid(), type: "image", src, sizing: "cover", left, top, width, height, rotate: 0 }
}

export function makeTable(left: number, top: number, width: number, rows = 3, cols = 3): SlideElement {
  const cells = Array.from({ length: rows }, (_, r) =>
    Array.from({ length: cols }, () => ({
      text: r === 0 ? "" : "", fill: r === 0 ? "#2f5fb3" : undefined,
      color: r === 0 ? "#ffffff" : undefined, bold: r === 0,
    }))
  )
  return {
    id: uid(), type: "table", left, top, width, height: 40 * rows + 10, rotate: 0,
    rows: cells,
    colWidths: Array.from({ length: cols }, () => 1 / cols),
    rowHeights: Array.from({ length: rows }, () => 1 / rows),
    border: { color: "#9ca3af", width: 1 },
    fontSize: 14,
  } as TableEl as SlideElement
}
