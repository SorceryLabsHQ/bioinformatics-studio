/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Agent-facing ops for a mounted slides editor — the `call` half of
 * the `slides:<tabId>` surface registration. Every op takes plain JSON
 * in and returns plain JSON out so `studioControl("call", "slides:<id>",
 * {op, ...})` ferries results back unchanged. Deps are injected getters
 * into the live store — the registry only ever reads current state.
 *
 * Element addressing: `slide` is an index or slide id (default: the
 * current slide); `el` is an index, element id, or element `name`
 * (default: a single-element selection). `batch` composes any list of
 * ops into ONE history commit, applied against the evolving deck so
 * later ops see earlier results.
 *
 * Coordinates are stage px at 96dpi — the same numbers getState
 * reports, the inspector shows, and .pptx export converts. */

import type {
  DeckDoc, Fill, Outline, Shadow, Slide, SlideElement,
  TableCell, TableEl, TextParagraph,
} from "./model/types"
import {
  addElement, addSlide, alignElements, canonical, deleteElements,
  deleteSlide, distributeElements, duplicateSlide, makeImage, makeLine,
  makeShape, makeTable, makeText, moveSlide, nudgeElements,
  reorderElements, setSlideBackground, setSlideNotes, tableEdit,
  uid, updateElement, TABLE_THEMES,
  type TableOp, type TableTheme,
} from "./model/ops"
import { clipGet, clipSet } from "./model/clipboard"
import type { SlidesDoc } from "./store"

export interface SlidesAgentDeps {
  /** origin identity — file path, title, workspace */
  meta: () => { path?: string; title?: string; ws?: string }
  doc: () => SlidesDoc | undefined
  /** committed deck mutation — one history step per call */
  mutate: (fn: (d: DeckDoc) => DeckDoc) => void
  select: (slideId: string, elIds?: string[]) => void
  selectEls: (elIds: string[]) => void
  setEditing: (elId?: string) => void
  setZoom: (z: number) => void
  setPresenting: (on: boolean, idx?: number) => void
  undo: () => void
  redo: () => void
  /** deck → .pptx bytes → workbench saveFile */
  save?: () => Promise<void>
  /** render the mounted stage DOM → PNG blob (component owns the dance) */
  snapshotPng?: () => Promise<Blob>
  /** PNG → artifact store; the path is what a vision model reads */
  uploadImage?: (blob: Blob, name: string) => Promise<{ path: string }>
}

const OPS = [
  /* see */
  "describe", "slide", "element", "find", "snapshot",
  /* navigate / ui */
  "goto", "select", "zoom", "present", "edit",
  /* slides */
  "add_slide", "duplicate_slide", "delete_slide", "move_slide",
  "set_bg", "set_notes", "set_deck",
  /* create */
  "add_text", "add_shape", "add_image", "add_table", "add_line",
  "add_video", "add_audio",
  /* edit — the inspector surface, element-addressed */
  "set", "set_text", "move", "resize", "duplicate", "delete",
  "reorder", "align", "distribute", "table", "copy_to",
  /* clipboard / file */
  "copy", "cut", "paste", "save",
  /* history / compose */
  "undo", "redo", "batch",
] as const

/* read ops never change the deck — reported in state so the model
 * (and any permission layer) can tell a look from a touch */
const READ_OPS: ReadonlySet<string> = new Set([
  "describe", "slide", "element", "find", "snapshot",
])

const SHAPE_KINDS = [
  "rect", "roundRect", "round1Rect", "round2SameRect", "ellipse",
  "triangle", "rtTriangle", "diamond", "parallelogram", "trapezoid",
  "pentagon", "hexagon", "octagon", "star5", "chevron", "arrow",
  "arrowLeft", "arrowUp", "arrowDown", "arrowBoth", "donut", "pie",
  "plus", "heart", "cloud", "can", "cube", "custom",
] as const

const TEXT_VARIANTS: Record<string, { fontSize: number; bold?: boolean }> = {
  title: { fontSize: 40, bold: true },
  header: { fontSize: 28, bold: true },
  subheader: { fontSize: 22, bold: true },
  body: { fontSize: 18 },
  caption: { fontSize: 12 },
}

const ALIGNS = ["left", "center", "right", "justify"] as const
const VALIGNS = ["top", "middle", "bottom"] as const
const SIZINGS = ["cover", "contain", "stretch"] as const
const LINE_STYLES = ["solid", "dashed", "dotted"] as const
const ARROWS = ["none", "arrow", "triangle", "oval"] as const
const Z_OPS = ["front", "back", "forward", "backward"] as const
const ALIGN_OPS = ["left", "centerX", "right", "top", "centerY", "bottom"] as const

/* `set` field whitelists — what the inspector can change per type.
 * Base geometry/flags apply to every element. */
const BASE_FIELDS = [
  "left", "top", "width", "height", "rotate", "opacity", "flipH",
  "flipV", "hidden", "locked", "name", "link",
] as const
const TEXT_STYLE = [
  "paragraphs", "text", "fontSize", "fontFamily", "color", "align",
  "valign", "fill", "outline", "shadow", "padding",
] as const
const EL_FIELDS: Record<string, readonly string[]> = {
  text: [...TEXT_STYLE, "autoFit"],
  shape: [...TEXT_STYLE, "shape", "path"],
  image: ["src", "sizing", "crop"],
  line: ["x1", "y1", "x2", "y2", "color", "lineWidth", "style",
    "arrowStart", "arrowEnd", "points"],
  table: ["rows", "colWidths", "rowHeights", "border", "fontSize",
    "fontFamily", "color"],
  video: ["src", "poster"],
  audio: ["src"],
  placeholder: ["kind", "label", "src"],
}

/* friendly table subop names → TableOp kinds */
const TABLE_SUBOPS: Record<string, TableOp["kind"]> = {
  set_cell: "cell", cell: "cell",
  ins_row: "insRow", del_row: "delRow",
  ins_col: "insCol", del_col: "delCol",
  row_size: "rowSize", col_size: "colSize",
  row_border: "rowBorder", col_border: "colBorder",
  theme: "theme",
}

/* ---- wire-speak normalization (same shape as the ngl adapter) ---- */

const BOOL_KEYS = new Set([
  "on", "hidden", "locked", "flipH", "flipV", "bold", "italic",
  "underline", "clear", "center", "autoFit", "covered",
])
const NUM_KEYS = new Set([
  "x", "y", "w", "h", "x1", "y1", "x2", "y2", "r", "c", "at", "px",
  "to", "width", "height", "fontSize", "rotate", "opacity", "padding",
  "lineWidth", "rows", "cols", "limit", "size", "angle", "offsetX",
  "offsetY", "blur", "index",
])
const LIST_KEYS = new Set(["els"])

const TRUE_S = new Set(["1", "true", "yes", "on"])
const FALSE_S = new Set(["0", "false", "no", "off"])

export function normalizeArgs(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === "string" && NUM_KEYS.has(k) && v.trim() !== "" && !Number.isNaN(Number(v))) {
      out[k] = Number(v)
    } else if (typeof v === "string" && BOOL_KEYS.has(k)) {
      const s = v.trim().toLowerCase()
      out[k] = TRUE_S.has(s) ? true : FALSE_S.has(s) ? false : v
    } else if (typeof v === "string" && LIST_KEYS.has(k)) {
      out[k] = v.split(",").map((s) => s.trim()).filter(Boolean)
    } else {
      out[k] = v
    }
  }
  return out
}

/* ---- did-you-mean machinery --------------------------------------- */

function editDistance(a: string, b: string): number {
  const dp = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0]
    dp[0] = i
    for (let j = 1; j <= b.length; j++) {
      const t = dp[j]
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1))
      prev = t
    }
  }
  return dp[b.length]
}

function closest(v: string, options: readonly string[]): string | null {
  const lv = v.toLowerCase()
  let best: string | null = null
  let bd = Infinity
  for (const o of options) {
    const d = editDistance(lv, o.toLowerCase())
    if (d < bd) { bd = d; best = o }
  }
  return best != null && bd <= Math.max(2, Math.floor(lv.length / 2)) ? best : null
}

const didYouMean = (v: string, options: readonly string[]): string => {
  const c = closest(v, options)
  return c ? ` — did you mean "${c}"?` : ""
}

function enumArg(v: unknown, options: readonly string[]): string | null {
  if (typeof v !== "string") return null
  const lv = v.trim().toLowerCase()
  return options.find((o) => o.toLowerCase() === lv) ?? null
}

/* function declaration, not a const arrow — `asserts` only narrows at
 * call sites when the target is a declared function (TS2775) */
export function need(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg)
}

const num = (v: unknown, dflt?: number): number | undefined => {
  if (v == null) return dflt
  const n = Number(v)
  if (Number.isNaN(n)) throw new Error(`expected a number, got ${JSON.stringify(v)}`)
  return n
}

const str = (v: unknown): string | undefined =>
  typeof v === "string" ? v : undefined

/* ---- resolution helpers -------------------------------------------- */

/** slide arg → Slide. Number or numeric string = index; other string =
 * id; absent = the doc's current slide. */
function slideRef(ctx: Ctx, args: Record<string, unknown>): { slide: Slide; index: number } {
  const slides = ctx.deck.slides
  const v = args.slide ?? args.index
  if (v == null) {
    const index = Math.max(0, slides.findIndex((s) => s.id === ctx.doc.slideId))
    return { slide: slides[index], index }
  }
  if (typeof v === "number" || (typeof v === "string" && /^\d+$/.test(v))) {
    const i = Number(v)
    need(slides[i], `no slide at index ${i} — deck has ${slides.length}`)
    return { slide: slides[i], index: i }
  }
  if (typeof v === "string") {
    const i = slides.findIndex((s) => s.id === v)
    need(i >= 0, `no slide "${v}" — use an index or a slide id from describe`)
    return { slide: slides[i], index: i }
  }
  throw new Error(`bad slide ${JSON.stringify(v)} — pass an index or id`)
}

/** el arg → element in the resolved slide. Number = index; string =
 * id or name; absent = the doc's single-element selection. */
function elRef(
  slide: Slide,
  args: Record<string, unknown>,
  sel?: string[]
): { el: SlideElement; index: number } {
  const v = args.el ?? args.element
  if (v == null) {
    if (sel?.length === 1) {
      const i = slide.elements.findIndex((e) => e.id === sel[0])
      if (i >= 0) return { el: slide.elements[i], index: i }
    }
    throw new Error("needs {el} — an index, id, or name (or select exactly one element)")
  }
  if (typeof v === "number" || (typeof v === "string" && /^\d+$/.test(v))) {
    const i = Number(v)
    need(slide.elements[i], `no element at index ${i} — slide has ${slide.elements.length}`)
    return { el: slide.elements[i], index: i }
  }
  if (typeof v === "string") {
    let i = slide.elements.findIndex((e) => e.id === v)
    if (i < 0) i = slide.elements.findIndex((e) => e.name === v)
    need(
      i >= 0,
      `no element "${v}"${didYouMean(v, slide.elements.map((e) => e.name ?? e.id))}` +
      ` — elements: ${slide.elements.map((e, j) => `${j}:${e.type}${e.name ? ` "${e.name}"` : ""}`).join(", ") || "none"}`
    )
    return { el: slide.elements[i], index: i }
  }
  throw new Error(`bad el ${JSON.stringify(v)} — pass an index, id, or name`)
}

/** el ids for multi-element ops — explicit `els` or the selection */
function elIdsRef(
  slide: Slide,
  args: Record<string, unknown>,
  sel?: string[]
): string[] {
  const v = args.els
  if (Array.isArray(v) && v.length) {
    const have = new Set(slide.elements.map((e) => e.id))
    const ids = v.map((x) => String(x))
    for (const id of ids)
      need(have.has(id), `no element "${id}" on this slide`)
    return ids
  }
  if (sel?.length) {
    const ids = sel.filter((id) => slide.elements.some((e) => e.id === id))
    need(ids.length,
      "the selection is on a different slide — pass {els} or {slide}")
    return ids
  }
  throw new Error("needs {els:[ids]} — or a selection to fall back on")
}

/* ---- value parsers --------------------------------------------------- */

function toFill(v: unknown): Fill | undefined {
  if (v == null) return undefined
  if (v === "none" || v === "transparent") return { type: "none" }
  if (typeof v === "string") return { type: "solid", color: v }
  if (typeof v === "object" && !Array.isArray(v)) {
    const o = v as Record<string, unknown>
    const t = enumArg(str(o.type) ?? "solid", ["none", "solid", "gradient"])
    need(t, `bad fill type ${JSON.stringify(o.type)}`)
    return { ...o, type: t } as Fill
  }
  throw new Error(`bad fill ${JSON.stringify(v)} — a color string, "none", or a Fill object`)
}

function toOutline(v: unknown): Outline | undefined {
  if (v == null) return undefined
  if (v === "none") return { color: "transparent", width: 0 }
  if (typeof v === "string") return { color: v, width: 1 }
  if (typeof v === "number") return { width: v }
  if (typeof v === "object" && !Array.isArray(v)) {
    const o = v as Record<string, unknown>
    if (o.style != null)
      need(enumArg(str(o.style) ?? "", LINE_STYLES),
        `bad outline style ${JSON.stringify(o.style)} — ${LINE_STYLES.join(", ")}`)
    return o as Outline
  }
  throw new Error(`bad outline ${JSON.stringify(v)} — a color, a width, or an Outline object`)
}

function toShadow(v: unknown): Shadow | undefined {
  if (v == null) return undefined
  if (v === true) return { offsetX: 2, offsetY: 2, blur: 4, color: "#00000055" }
  if (typeof v === "object" && !Array.isArray(v)) {
    const o = v as Record<string, unknown>
    return {
      offsetX: num(o.offsetX, 2)!, offsetY: num(o.offsetY, 2)!,
      blur: num(o.blur, 4)!, color: str(o.color) ?? "#00000055",
    }
  }
  throw new Error(`bad shadow ${JSON.stringify(v)} — true or {offsetX,offsetY,blur,color}`)
}

function toCrop(v: unknown): { l: number; t: number; r: number; b: number } | undefined {
  if (v == null) return undefined
  if (typeof v === "object" && !Array.isArray(v)) {
    const o = v as Record<string, unknown>
    return { l: num(o.l, 0)!, t: num(o.t, 0)!, r: num(o.r, 0)!, b: num(o.b, 0)! }
  }
  throw new Error(`bad crop ${JSON.stringify(v)} — {l,t,r,b} fractions`)
}

/** "slide:3" (index) → "slide:<id>" — internal links take ids, but
 * the agent thinks in slide numbers */
function resolveLink(v: string, ctx: Ctx): string {
  const m = v.match(/^slide:(\d+)$/)
  if (m) {
    const s = ctx.deck.slides[Number(m[1])]
    need(s, `link target slide ${m[1]} doesn't exist — deck has ${ctx.deck.slides.length}`)
    return `slide:${s.id}`
  }
  return v
}

/** plain text → paragraphs; runs carry the flags add_text/set_text set */
function toParagraphs(
  text: string,
  flags: { bold?: boolean; italic?: boolean; underline?: boolean }
): TextParagraph[] {
  return text.split("\n").map((line) => ({
    runs: [{ text: line, ...(flags.bold ? { bold: true } : {}),
      ...(flags.italic ? { italic: true } : {}),
      ...(flags.underline ? { underline: true } : {}) }],
  }))
}

/* ---- result shaping ---------------------------------------------------- */

/** data: URIs bloat tool results to uselessness — summarize them */
function srcPreview(src: string): string {
  if (!src.startsWith("data:")) return src.length > 80 ? src.slice(0, 77) + "…" : src
  const mime = src.slice(5, src.indexOf(";") > 0 ? src.indexOf(";") : 20)
  return `data:${mime} (${Math.round(src.length / 1024)} KB)`
}

function textPreview(el: SlideElement): string | undefined {
  if (el.type !== "text" && el.type !== "shape") return undefined
  const t = (el.paragraphs ?? [])
    .map((p) => p.runs.map((r) => r.text).join(""))
    .join(" / ")
    .trim()
  return t ? t.slice(0, 60) : undefined
}

function elSummary(el: SlideElement, index: number): Record<string, unknown> {
  const out: Record<string, unknown> = {
    index, id: el.id, type: el.type,
    ...(el.name ? { name: el.name } : {}),
    box: { x: el.left, y: el.top, w: el.width, h: el.height },
    ...(el.rotate ? { rotate: el.rotate } : {}),
    ...(el.hidden ? { hidden: true } : {}),
    ...(el.locked ? { locked: true } : {}),
    ...(el.opacity != null && el.opacity !== 1 ? { opacity: el.opacity } : {}),
    ...(el.link ? { link: el.link } : {}),
  }
  const text = textPreview(el)
  if (text) out.text = text
  if (el.type === "shape") out.shape = el.shape
  else if (el.type === "image")
    out.image = { src: srcPreview(el.src), sizing: el.sizing, ...(el.crop ? { crop: el.crop } : {}) }
  else if (el.type === "table")
    out.table = { rows: el.rows.length, cols: el.colWidths.length,
      cells: el.rows.map((r) => r.map((c) => c.text.slice(0, 20))) }
  else if (el.type === "line")
    out.line = { x1: el.x1, y1: el.y1, x2: el.x2, y2: el.y2, color: el.color }
  else if (el.type === "video" || el.type === "audio")
    out.src = srcPreview(el.src)
  else if (el.type === "placeholder") out.placeholder = { kind: el.kind, label: el.label }
  return out
}

/** the "inspect element" view — full JSON, minus unwieldy blobs */
function elDetail(el: SlideElement): Record<string, unknown> {
  const clone = JSON.parse(JSON.stringify(el)) as Record<string, unknown>
  for (const k of ["src", "poster"])
    if (typeof clone[k] === "string") clone[k] = srcPreview(clone[k] as string)
  return clone
}

/* ---- state ---------------------------------------------------------- */

export function slidesAgentState(deps: SlidesAgentDeps): Record<string, unknown> {
  const doc = deps.doc()
  const base = {
    kind: "slides",
    ...deps.meta(),
    ready: !!doc,
    ops: [...OPS],
    read_ops: OPS.filter((o) => READ_OPS.has(o)),
    shapes: [...SHAPE_KINDS],
    table_themes: [...TABLE_THEMES],
    sizings: [...SIZINGS],
    hint:
      "slide = index|id (default current); el = index|id|name " +
      "(default sole selection). batch runs ops as one undo step. " +
      "target this surface as slides:<path> — no tab id needed. " +
      "plots/charts are images — render one, add_image with a data: URI.",
  }
  if (!doc) return base
  const cur = Math.max(0, doc.deck.slides.findIndex((s) => s.id === doc.slideId))
  return {
    ...base,
    size: doc.deck.size,
    slide_count: doc.deck.slides.length,
    current_slide: cur,
    slides: doc.deck.slides.map((s, i) => ({
      index: i, id: s.id, elements: s.elements.length,
      background: s.background?.type ?? null, notes: !!s.notes,
    })),
    selected: doc.elIds,
    editing: doc.editingElId ?? null,
    cell: doc.cellSel ?? null,
    zoom: doc.zoom === 0 ? "fit" : doc.zoom,
    presenting: !!doc.presenting,
    dirty: canonical(doc.deck) !== doc.savedJson,
  }
}

/* ---- dispatch ---------------------------------------------------------- */

type Tx = (d: DeckDoc) => DeckDoc
interface OpOut {
  tx?: Tx
  fx?: () => void
  /** async side-effect run after fx — save is the only user so far */
  afx?: () => Promise<unknown>
  out?: Record<string, unknown>
}
interface Ctx { deps: SlidesAgentDeps; deck: DeckDoc; doc: SlidesDoc }

const centered = (ctx: Ctx, w: number, h: number) => ({
  left: (ctx.deck.size.w - w) / 2,
  top: (ctx.deck.size.h - h) / 2,
})

async function dispatch(ctx: Ctx, op: string, args: Record<string, unknown>): Promise<OpOut> {
  const { deps, deck, doc } = ctx
  switch (op) {
    /* ---- see ------------------------------------------------------ */
    case "describe": {
      return {
        out: {
          ...deps.meta(),
          size: deck.size,
          slide_count: deck.slides.length,
          current_slide: deck.slides.findIndex((s) => s.id === doc.slideId),
          dirty: canonical(deck) !== doc.savedJson,
          outline: deck.slides.map((s, i) => ({
            index: i, id: s.id, elements: s.elements.length,
            background: s.background?.type ?? null,
            notes: s.notes ? s.notes.slice(0, 80) : null,
            texts: s.elements
              .map((e) => textPreview(e) ?? e.name ?? (e.type === "image" ? "image" : null))
              .filter(Boolean)
              .slice(0, 5),
          })),
        },
      }
    }
    case "slide": {
      const { slide, index } = slideRef(ctx, args)
      const bg = slide.background
      return {
        out: {
          index, id: slide.id,
          /* srcPreview — an image background can be a data: URI and
           * would blow up the reply the way element srcs used to */
          background: bg
            ? { ...bg, ...(bg.type === "image" && "src" in bg
                ? { src: srcPreview((bg as { src: string }).src) } : {}) }
            : null,
          notes: slide.notes ?? null,
          elements: slide.elements.map((e, i) => elSummary(e, i)),
        },
      }
    }
    case "element": {
      const { slide, index: sIdx } = slideRef(ctx, args)
      const { el, index } = elRef(slide, args, doc.elIds)
      return { out: { slide: sIdx, index, element: elDetail(el) } }
    }
    case "find": {
      /* text search across the whole deck — names, runs, cells, notes */
      const q = String(args.q ?? args.text ?? args.find ?? "").toLowerCase()
      need(q, 'find needs {q:"text"}')
      const hits: Record<string, unknown>[] = []
      for (const [i, s] of deck.slides.entries()) {
        if (s.notes?.toLowerCase().includes(q))
          hits.push({ slide: i, where: "notes",
            match: s.notes.slice(0, 100) })
        for (const [j, e] of s.elements.entries()) {
          if (e.name?.toLowerCase().includes(q))
            hits.push({ slide: i, el: e.id, index: j, type: e.type,
              where: "name", match: e.name })
          if (e.type === "text" || e.type === "shape")
            for (const [pi, p] of (e.paragraphs ?? []).entries()) {
              const t = p.runs.map((r) => r.text).join("")
              if (t.toLowerCase().includes(q))
                hits.push({ slide: i, el: e.id, index: j, type: e.type,
                  where: `paragraph ${pi}`, match: t.slice(0, 100) })
            }
          if (e.type === "table")
            e.rows.forEach((row, r) => row.forEach((cell, c) => {
              if (cell.text.toLowerCase().includes(q))
                hits.push({ slide: i, el: e.id, index: j, type: e.type,
                  where: `cell ${r},${c}`, match: cell.text.slice(0, 100) })
            }))
        }
      }
      return { out: { query: q, count: hits.length, hits: hits.slice(0, 50) } }
    }
    case "snapshot": {
      /* rasterize a slide → PNG → artifact store. The stage only mounts
       * the CURRENT slide, so another slide means a real goto + a beat
       * for React to paint before we read pixels */
      need(deps.snapshotPng, "snapshot unavailable — the stage isn't mounted")
      need(deps.uploadImage, "snapshot unavailable — no artifact uploader")
      const { slide, index } = slideRef(ctx, args)
      const factor = Math.max(0.5, Math.min(4, num(args.factor, 2)!))
      const cur = deck.slides.findIndex((s) => s.id === doc.slideId)
      const switched = index !== cur
      if (switched) {
        deps.select(slide.id, [])
        await new Promise((r) => setTimeout(r, 120))
      }
      const blob = await deps.snapshotPng()
      const meta = deps.meta()
      const { path } = await deps.uploadImage(
        blob, `slide-${index + 1}-${Date.now()}.png`)
      return {
        out: {
          image: {
            path, slide: index, id: slide.id,
            bytes: blob.size, factor,
            caption: `slide ${index + 1} of ${meta.title || meta.path || "deck"}`,
          },
          ...(switched ? { switched: index } : {}),
        },
      }
    }

    /* ---- navigate / ui --------------------------------------------- */
    case "goto": {
      const { slide, index } = slideRef(ctx, args)
      return { fx: () => deps.select(slide.id, []), out: { slide: index, id: slide.id } }
    }
    case "select": {
      const { slide, index } = slideRef(ctx, args)
      /* els:[] clears the selection — an empty list is a valid answer,
       * not a missing argument */
      const ids = Array.isArray(args.els)
        ? (args.els.length ? elIdsRef(slide, args) : [])
        : (args.el != null ? [elRef(slide, args).el.id] : [])
      return {
        fx: () => { deps.select(slide.id, ids) },
        out: { slide: index, selected: ids },
      }
    }
    case "zoom": {
      const to = args.to ?? args.zoom
      const z = to === "fit" ? 0 : num(to)
      need(z != null && z >= 0, 'zoom needs {to:<scale>|"fit"}')
      /* match the toolbar's clamp — a model shouldn't be able to set
       * a scale the UI couldn't reach */
      const clamped = z === 0 ? 0 : Math.max(0.1, Math.min(4, z))
      return { fx: () => deps.setZoom(clamped),
        out: { zoom: clamped === 0 ? "fit" : clamped } }
    }
    case "present": {
      const on = args.on !== false
      const idx = args.slide != null ? slideRef(ctx, args).index : undefined
      return { fx: () => deps.setPresenting(on, idx), out: { presenting: on } }
    }
    case "edit": {
      const { slide } = slideRef(ctx, args)
      const { el } = elRef(slide, args, doc.elIds)
      need(el.type === "text" || el.type === "shape" || el.type === "table",
        `can't inline-edit a ${el.type} — text, shape and table elements only`)
      return {
        fx: () => { deps.select(slide.id, [el.id]); deps.setEditing(el.id) },
        out: { editing: el.id },
      }
    }

    /* ---- slides ------------------------------------------------------ */
    case "add_slide": {
      const after = args.after != null
        ? slideRef(ctx, { slide: args.after }).slide.id
        : undefined
      const { deck: next, id } = addSlide(deck, after)
      const index = next.slides.findIndex((s) => s.id === id)
      return {
        tx: () => next,
        fx: () => deps.select(id, []),
        out: { id, index },
      }
    }
    case "duplicate_slide": {
      const { slide } = slideRef(ctx, args)
      const { deck: next, id } = duplicateSlide(deck, slide.id)
      return {
        tx: () => next,
        fx: () => deps.select(id, []),
        out: { id, index: next.slides.findIndex((s) => s.id === id) },
      }
    }
    case "delete_slide": {
      const { slide, index } = slideRef(ctx, args)
      return { tx: (d) => deleteSlide(d, slide.id), out: { deleted: index } }
    }
    case "move_slide": {
      const { slide, index } = slideRef(ctx, args)
      const to = num(args.to)
      need(to != null, "move_slide needs {to:<index>}")
      return { tx: (d) => moveSlide(d, slide.id, to), out: { from: index, to } }
    }
    case "set_bg": {
      const { slide } = slideRef(ctx, args)
      let bg: Slide["background"]
      if (args.clear) bg = undefined
      else if (typeof args.color === "string") bg = { type: "color", color: args.color }
      else if (typeof args.image === "string") bg = { type: "image", src: args.image }
      else if (typeof args.gradient === "object" && args.gradient) {
        const g = args.gradient as Record<string, unknown>
        const stops = g.stops
        need(Array.isArray(stops) && stops.length >= 2,
          "gradient needs {stops:[{pos,color},…]}")
        bg = {
          type: "gradient",
          gradientType: enumArg(str(g.gradientType ?? g.type) ?? "linear", ["linear", "radial"]) as "linear" | "radial",
          angle: num(g.angle, 90),
          stops: stops.map((s) => {
            const st = s as Record<string, unknown>
            return { pos: num(st.pos, 0)!, color: String(st.color ?? "#000000") }
          }),
        }
      } else {
        throw new Error('set_bg needs {color}|{image}|{gradient:{stops:…}}|{clear:true}')
      }
      return { tx: (d) => setSlideBackground(d, slide.id, bg), out: { background: bg?.type ?? "none" } }
    }
    case "set_notes": {
      const { slide } = slideRef(ctx, args)
      const text = args.text ?? args.notes
      need(typeof text === "string", "set_notes needs {text}")
      return { tx: (d) => setSlideNotes(d, slide.id, text), out: { notes: (text as string).length } }
    }
    case "set_deck": {
      /* deck-level fields — document meta + stage size. Resizing does
       * NOT rescale elements unless {scale:true} (proportional) */
      const meta: Record<string, unknown> = {}
      if (str(args.title) != null) meta.title = args.title
      if (str(args.author) != null) meta.author = args.author
      const w = num(args.w), h = num(args.h)
      need(Object.keys(meta).length || (w != null && h != null),
        "set_deck needs {title}|{author}|{w,h}")
      return {
        tx: (d) => {
          let nd = { ...d }
          if (Object.keys(meta).length) nd.meta = { ...d.meta, ...meta }
          if (w != null && h != null) {
            const sx = w / d.size.w, sy = h / d.size.h
            nd.size = { w, h }
            if (args.scale)
              nd.slides = nd.slides.map((s) => ({
                ...s,
                elements: s.elements.map((e) => ({
                  ...e,
                  left: e.left * sx, top: e.top * sy,
                  width: e.width * sx, height: e.height * sy,
                })),
              }))
          }
          return nd
        },
        out: { ...meta, ...(w != null && h != null
          ? { size: { w, h }, scaled: args.scale === true } : {}) },
      }
    }

    /* ---- create ------------------------------------------------------ */
    case "add_text": {
      const { slide } = slideRef(ctx, args)
      const variant = enumArg(str(args.variant) ?? "body", Object.keys(TEXT_VARIANTS))
      need(variant, `unknown variant ${JSON.stringify(args.variant)} — ${Object.keys(TEXT_VARIANTS).join(", ")}`)
      const preset = TEXT_VARIANTS[variant]
      const w = num(args.w, 520)!
      const h = num(args.h, variant === "body" ? 120 : 64)!
      const c = centered(ctx, w, h)
      const el = makeText(num(args.x, c.left)!, num(args.y, c.top)!, w, h)
      const text = str(args.text) ?? ""
      el.paragraphs = toParagraphs(text, {
        bold: typeof args.bold === "boolean" ? args.bold : preset.bold,
        italic: args.italic === true,
        underline: args.underline === true,
      })
      el.fontSize = num(args.fontSize, preset.fontSize)!
      if (str(args.color)) el.color = args.color as string
      if (str(args.fontFamily)) el.fontFamily = args.fontFamily as string
      const align = args.align != null ? enumArg(str(args.align), ALIGNS) : null
      need(args.align == null || align, `bad align ${JSON.stringify(args.align)} — ${ALIGNS.join(", ")}`)
      if (align) el.align = align as TextParagraph["align"]
      const valign = args.valign != null ? enumArg(str(args.valign), VALIGNS) : null
      need(args.valign == null || valign, `bad valign ${JSON.stringify(args.valign)} — ${VALIGNS.join(", ")}`)
      if (valign) el.valign = valign as "top" | "middle" | "bottom"
      const fill = toFill(args.fill)
      if (fill) el.fill = fill
      if (str(args.link)) el.link = resolveLink(args.link as string, ctx)
      if (args.padding != null) el.padding = num(args.padding)
      if (args.autoFit != null) el.autoFit = args.autoFit === true
      if (args.bullet === true)
        for (const p of el.paragraphs) p.bullet = true
      if (str(args.name)) el.name = args.name as string
      return {
        tx: (d) => addElement(d, slide.id, el),
        fx: () => deps.selectEls([el.id]),
        out: { id: el.id, box: { x: el.left, y: el.top, w, h } },
      }
    }
    case "add_shape": {
      const { slide } = slideRef(ctx, args)
      const kind = enumArg(str(args.shape) ?? "rect", SHAPE_KINDS)
      need(kind, `unknown shape ${JSON.stringify(args.shape)}${didYouMean(String(args.shape ?? ""), SHAPE_KINDS)} — options: ${SHAPE_KINDS.join(", ")}`)
      const w = num(args.w, 200)!
      const h = num(args.h, 120)!
      const c = centered(ctx, w, h)
      const el = makeShape(kind as (typeof SHAPE_KINDS)[number], num(args.x, c.left)!, num(args.y, c.top)!, w, h)
      const fill = toFill(args.fill)
      if (fill) el.fill = fill
      const outline = toOutline(args.outline)
      if (outline) el.outline = outline
      const shadow = toShadow(args.shadow)
      if (shadow) el.shadow = shadow
      const text = str(args.text)
      if (text != null) el.paragraphs = toParagraphs(text, {})
      if (kind === "custom" && str(args.path)) el.path = args.path as string
      el.fontSize = num(args.fontSize, el.fontSize)
      if (str(args.color)) el.color = args.color as string
      if (str(args.fontFamily)) el.fontFamily = args.fontFamily as string
      if (args.align != null) {
        const a = enumArg(str(args.align), ALIGNS)
        need(a, `bad align ${JSON.stringify(args.align)} — ${ALIGNS.join(", ")}`)
        el.align = a as TextParagraph["align"]
      }
      if (args.valign != null) {
        const v = enumArg(str(args.valign), VALIGNS)
        need(v, `bad valign ${JSON.stringify(args.valign)} — ${VALIGNS.join(", ")}`)
        el.valign = v as "top" | "middle" | "bottom"
      }
      if (args.padding != null) el.padding = num(args.padding)
      if (str(args.link)) el.link = resolveLink(args.link as string, ctx)
      if (str(args.name)) el.name = args.name as string
      return {
        tx: (d) => addElement(d, slide.id, el),
        fx: () => deps.selectEls([el.id]),
        out: { id: el.id, box: { x: el.left, y: el.top, w, h } },
      }
    }
    case "add_image": {
      const { slide } = slideRef(ctx, args)
      const src = str(args.src) ?? str(args.data) ?? str(args.path)
      need(src, "add_image needs {src} — a data: URI, URL, or workspace path")
      const w = num(args.w, 400)!
      const h = num(args.h, 300)!
      const c = centered(ctx, w, h)
      const el = makeImage(src, num(args.x, c.left)!, num(args.y, c.top)!, w, h)
      const sizing = args.sizing != null ? enumArg(str(args.sizing), SIZINGS) : null
      need(args.sizing == null || sizing,
        `bad sizing ${JSON.stringify(args.sizing)} — ${SIZINGS.join(", ")}`)
      if (sizing) (el as { sizing: string }).sizing = sizing
      const crop = toCrop(args.crop)
      if (crop) (el as { crop?: unknown }).crop = crop
      if (str(args.name)) el.name = args.name as string
      return {
        tx: (d) => addElement(d, slide.id, el),
        fx: () => deps.selectEls([el.id]),
        out: { id: el.id, box: { x: el.left, y: el.top, w, h } },
      }
    }
    case "add_table": {
      const { slide } = slideRef(ctx, args)
      const data = Array.isArray(args.data) ? args.data as unknown[][] : null
      const rows = data ? data.length : Math.max(1, num(args.rows, 3)!)
      const cols = data ? Math.max(1, ...data.map((r) => (Array.isArray(r) ? r.length : 0)))
        : Math.max(1, num(args.cols, 3)!)
      const w = num(args.w, 480)!
      const el = makeTable(
        num(args.x, centered(ctx, w, 40 * rows + 10).left)!,
        num(args.y, centered(ctx, w, 40 * rows + 10).top)!,
        w, rows, cols) as TableEl
      if (data)
        for (const [r, row] of data.entries())
          if (el.rows[r])
            for (const [c, v] of row.entries())
              if (el.rows[r][c]) el.rows[r][c] = { ...el.rows[r][c], text: String(v ?? "") }
      el.fontSize = num(args.fontSize, el.fontSize)
      if (str(args.name)) el.name = args.name as string
      const theme = args.theme != null ? enumArg(str(args.theme), TABLE_THEMES) : null
      need(args.theme == null || theme,
        `unknown theme ${JSON.stringify(args.theme)} — ${TABLE_THEMES.join(", ")}`)
      return {
        tx: (d) => {
          let nd = addElement(d, slide.id, el)
          if (theme) nd = tableEdit(nd, slide.id, el.id, { kind: "theme", theme: theme as TableTheme })
          return nd
        },
        fx: () => deps.selectEls([el.id]),
        out: { id: el.id, rows, cols, ...(theme ? { theme } : {}) },
      }
    }
    case "add_line": {
      const { slide } = slideRef(ctx, args)
      const { w, h } = deck.size
      const el = makeLine(
        num(args.x1, w * 0.25)!, num(args.y1, h * 0.5)!,
        num(args.x2, w * 0.75)!, num(args.y2, h * 0.5)!)
      const e = el as { color?: string; lineWidth?: number; style?: string;
        arrowStart?: string; arrowEnd?: string }
      if (str(args.color)) e.color = args.color as string
      if (args.width != null) e.lineWidth = num(args.width)
      if (args.style != null) {
        const s = enumArg(str(args.style), LINE_STYLES)
        need(s, `bad style ${JSON.stringify(args.style)} — ${LINE_STYLES.join(", ")}`)
        e.style = s
      }
      for (const [k, f] of [["arrowStart", "arrowStart"], ["arrowEnd", "arrowEnd"]] as const) {
        if (args[k] == null) continue
        const a = enumArg(str(args[k]), ARROWS)
        need(a, `bad ${k} ${JSON.stringify(args[k])} — ${ARROWS.join(", ")}`)
        e[f] = a
      }
      if (str(args.name)) el.name = args.name as string
      return {
        tx: (d) => addElement(d, slide.id, el),
        fx: () => deps.selectEls([el.id]),
        out: { id: el.id, box: { x: el.left, y: el.top, w: el.width, h: el.height } },
      }
    }
    case "add_video":
    case "add_audio": {
      const { slide } = slideRef(ctx, args)
      const src = str(args.src) ?? str(args.path)
      need(src, `${op} needs {src} — a data: URI, URL, or workspace path`)
      const isVideo = op === "add_video"
      const w = num(args.w, isVideo ? 480 : 320)!
      const h = num(args.h, isVideo ? 270 : 48)!
      const c = centered(ctx, w, h)
      const el = {
        id: uid(), type: isVideo ? "video" : "audio",
        src, left: num(args.x, c.left)!, top: num(args.y, c.top)!,
        width: w, height: h, rotate: 0,
        ...(isVideo && str(args.poster) ? { poster: args.poster as string } : {}),
        ...(str(args.name) ? { name: args.name as string } : {}),
      } as SlideElement
      return {
        tx: (d) => addElement(d, slide.id, el),
        fx: () => deps.selectEls([el.id]),
        out: { id: el.id },
      }
    }

    /* ---- edit --------------------------------------------------------- */
    case "set": {
      const { slide } = slideRef(ctx, args)
      const { el } = elRef(slide, args, doc.elIds)
      const allowed = new Set([...BASE_FIELDS, ...EL_FIELDS[el.type]])
      const patch: Record<string, unknown> = {}
      const skip = new Set(["el", "element", "slide", "index", "op"])
      for (const [k, v] of Object.entries(args)) {
        if (skip.has(k)) continue
        need(allowed.has(k),
          `can't set "${k}" on a ${el.type} element — settable: ${[...allowed].join(", ")}`)
        if (k === "fill") patch.fill = toFill(v)
        else if (k === "outline" || k === "border") patch[k] = toOutline(v)
        else if (k === "shadow") patch.shadow = toShadow(v)
        else if (k === "crop") patch.crop = toCrop(v)
        else if (k === "link") {
          /* null clears the link; "slide:N" resolves index → id */
          patch.link = v == null ? undefined : resolveLink(String(v), ctx)
        } else if (k === "text" && typeof v === "string")
          patch.paragraphs = toParagraphs(v, {})
        else if (k === "style" && el.type === "line") {
          need(enumArg(str(v), LINE_STYLES),
            `bad style ${JSON.stringify(v)} — ${LINE_STYLES.join(", ")}`)
          patch.style = v
        } else if ((k === "arrowStart" || k === "arrowEnd") && el.type === "line") {
          need(enumArg(str(v), ARROWS),
            `bad ${k} ${JSON.stringify(v)} — ${ARROWS.join(", ")}`)
          patch[k] = v
        } else if (k === "sizing") {
          need(enumArg(str(v), SIZINGS),
            `bad sizing ${JSON.stringify(v)} — ${SIZINGS.join(", ")}`)
          patch.sizing = v
        } else if (k === "shape") {
          need(enumArg(str(v), SHAPE_KINDS),
            `bad shape ${JSON.stringify(v)}${didYouMean(String(v), SHAPE_KINDS)}`)
          patch.shape = v
        } else if (k === "align") {
          need(enumArg(str(v), ALIGNS), `bad align ${JSON.stringify(v)}`)
          patch.align = v
        } else if (k === "valign") {
          need(enumArg(str(v), VALIGNS), `bad valign ${JSON.stringify(v)}`)
          patch.valign = v
        } else patch[k] = v
      }
      need(Object.keys(patch).length, "set needs at least one field to change")
      return {
        tx: (d) => updateElement(d, slide.id, el.id, patch as Partial<SlideElement>),
        out: { id: el.id, set: Object.keys(patch) },
      }
    }
    case "set_text": {
      const { slide } = slideRef(ctx, args)
      const { el } = elRef(slide, args, doc.elIds)
      need(el.type === "text" || el.type === "shape" || el.type === "table",
        `set_text on a ${el.type} — use 'table' for cells`)
      if (el.type === "table") {
        /* convenience: fill cells row-major from a 2D array or \n/\t text */
        const t = el
        if (Array.isArray(args.data)) {
          const data = args.data as unknown[][]
          return {
            tx: (d) => updateElement(d, slide.id, t.id, {
              rows: t.rows.map((row, r) => row.map((cell, c) =>
                ({ ...cell, text: String(data[r]?.[c] ?? cell.text) }))),
            } as Partial<SlideElement>),
            out: { id: t.id, cells: t.rows.length * t.colWidths.length },
          }
        }
        throw new Error("set_text on a table needs {data:[[..]]} — or the 'table' op for one cell")
      }
      const paragraphs = Array.isArray(args.paragraphs)
        ? args.paragraphs as TextParagraph[]
        : toParagraphs(str(args.text) ?? "", {
            bold: args.bold === true, italic: args.italic === true,
            underline: args.underline === true,
          })
      return {
        tx: (d) => updateElement(d, slide.id, el.id, { paragraphs } as Partial<SlideElement>),
        out: { id: el.id, paragraphs: paragraphs.length },
      }
    }
    case "move": {
      const { slide } = slideRef(ctx, args)
      const { el } = elRef(slide, args, doc.elIds)
      /* nudgeElements silently skips locked els — a silent no-op is the
       * worst possible tool result; make it explicit and actionable */
      need(!el.locked,
        `element ${el.id} is locked — set {locked:false} first`)
      if (args.center) {
        return {
          tx: (d) => updateElement(d, slide.id, el.id, {
            left: (d.size.w - el.width) / 2,
            top: (d.size.h - el.height) / 2,
          }),
          out: { id: el.id, centered: true },
        }
      }
      const dx = num(args.dx)
      const dy = num(args.dy)
      const x = num(args.x)
      const y = num(args.y)
      need(dx != null || dy != null || x != null || y != null,
        "move needs {x}|{y}|{dx}|{dy}|{center:true}")
      return {
        tx: (d) => x != null || y != null
          ? updateElement(d, slide.id, el.id, {
              left: x ?? el.left, top: y ?? el.top })
          : nudgeElements(d, slide.id, [el.id], dx ?? 0, dy ?? 0),
        out: { id: el.id },
      }
    }
    case "resize": {
      const { slide } = slideRef(ctx, args)
      const { el } = elRef(slide, args, doc.elIds)
      need(!el.locked,
        `element ${el.id} is locked — set {locked:false} first`)
      const w = num(args.w)
      const h = num(args.h)
      need(w != null || h != null, "resize needs {w}|{h} in stage px")
      return {
        tx: (d) => updateElement(d, slide.id, el.id,
          { width: w ?? el.width, height: h ?? el.height }),
        out: { id: el.id, box: { w: w ?? el.width, h: h ?? el.height } },
      }
    }
    case "duplicate": {
      const { slide } = slideRef(ctx, args)
      const { el } = elRef(slide, args, doc.elIds)
      const copy = {
        ...JSON.parse(JSON.stringify(el)), id: uid(),
        left: el.left + 16, top: el.top + 16,
      } as SlideElement
      return {
        tx: (d) => addElement(d, slide.id, copy),
        fx: () => deps.selectEls([copy.id]),
        out: { id: copy.id, from: el.id },
      }
    }
    case "delete": {
      const { slide } = slideRef(ctx, args)
      const ids = args.el != null || args.element != null
        ? [elRef(slide, args).el.id]
        : elIdsRef(slide, args, doc.elIds)
      return { tx: (d) => deleteElements(d, slide.id, ids), out: { deleted: ids } }
    }
    case "reorder": {
      const { slide } = slideRef(ctx, args)
      const ids = args.el != null ? [elRef(slide, args).el.id]
        : elIdsRef(slide, args, doc.elIds)
      const to = enumArg(str(args.to), Z_OPS)
      need(to, `reorder needs {to:${Z_OPS.join("|")}}`)
      return {
        tx: (d) => reorderElements(d, slide.id, ids, to as (typeof Z_OPS)[number]),
        out: { ids, to },
      }
    }
    case "align": {
      const { slide } = slideRef(ctx, args)
      const ids = elIdsRef(slide, args, doc.elIds)
      const to = enumArg(str(args.to), ALIGN_OPS)
      need(to, `align needs {to:${ALIGN_OPS.join("|")}}`)
      return {
        tx: (d) => alignElements(d, slide.id, ids, to as (typeof ALIGN_OPS)[number]),
        out: { ids, to },
      }
    }
    case "distribute": {
      const { slide } = slideRef(ctx, args)
      const ids = elIdsRef(slide, args, doc.elIds)
      const axis = enumArg(str(args.axis) ?? "x", ["x", "y"])
      need(axis, 'distribute needs {axis:"x"|"y"}')
      return {
        tx: (d) => distributeElements(d, slide.id, ids, axis as "x" | "y"),
        out: { ids, axis },
      }
    }
    case "table": {
      const { slide } = slideRef(ctx, args)
      const { el } = elRef(slide, args, doc.elIds)
      need(el.type === "table", `element ${el.id} is a ${el.type}, not a table`)
      const subRaw = String(args.op ?? "")
      /* per-cell styling — not a TableOp kind (tableEdit has no such
       * op); patch the rows array directly, same as the inspector */
      if (subRaw === "cell_style" || subRaw === "style_cell") {
        const r = num(args.r), c = num(args.c)
        need(r != null && c != null, "cell_style needs {r,c,…}")
        need(el.rows[r]?.[c], `no cell at ${r},${c} — table is ${el.rows.length}x${el.colWidths.length}`)
        const patch: Record<string, unknown> = {}
        for (const k of ["fill", "color", "bold", "italic", "align",
          "fontSize", "colspan", "rowspan", "covered"])
          if (args[k] !== undefined) patch[k] = args[k]
        need(Object.keys(patch).length,
          "cell_style needs one of fill|color|bold|italic|align|fontSize|colspan|rowspan|covered")
        if (patch.align != null)
          need(enumArg(str(patch.align), ALIGNS),
            `bad align ${JSON.stringify(patch.align)} — ${ALIGNS.join(", ")}`)
        return {
          tx: (d) => updateElement(d, slide.id, el.id, {
            rows: el.rows.map((row, ri) => row.map((cell, ci) =>
              ri === r && ci === c
                ? ({ ...cell, ...patch } as TableCell) : cell)),
          } as Partial<SlideElement>),
          out: { id: el.id, cell: [r, c], set: Object.keys(patch) },
        }
      }
      const sub = TABLE_SUBOPS[subRaw]
      need(sub, `table needs {op:${Object.keys(TABLE_SUBOPS).join("|")}}`)
      let top: TableOp
      switch (sub) {
        case "cell": {
          const r = num(args.r), c = num(args.c), text = args.text
          need(r != null && c != null && typeof text === "string",
            "table cell needs {r,c,text}")
          top = { kind: "cell", r, c, text: text as string }
          break
        }
        case "insRow": case "delRow": case "insCol": case "delCol": {
          const at = num(args.at, sub.endsWith("Row") ? el.rows.length : el.colWidths.length)!
          top = { kind: sub, at }
          break
        }
        case "rowSize": case "colSize": case "rowBorder": case "colBorder": {
          const px = num(args.px)
          const idx = num(args.r ?? args.c ?? args.index)
          need(px != null && idx != null, `table ${args.op} needs {r|c,px}`)
          top = sub.startsWith("row")
            ? { kind: sub, r: idx, px } as TableOp
            : { kind: sub, c: idx, px } as TableOp
          break
        }
        case "theme": {
          const theme = enumArg(str(args.theme), TABLE_THEMES)
          need(theme, `table theme needs {theme:${TABLE_THEMES.join("|")}}`)
          top = { kind: "theme", theme: theme as TableTheme }
          break
        }
        default: throw new Error(`unhandled table op ${sub}`)
      }
      return {
        tx: (d) => tableEdit(d, slide.id, el.id, top),
        out: { id: el.id, op: sub },
      }
    }
    case "copy_to": {
      /* straight to another slide — the element clipboard's cross-slide
       * behavior without detouring through selection state */
      const { slide } = slideRef(ctx, args)
      const { el } = elRef(slide, args, doc.elIds)
      const into = args.into ?? args.to ?? args.target
      need(into != null, "copy_to needs {into:<slide index|id>}")
      const dest = slideRef(ctx, { slide: into }).slide
      const copy = { ...JSON.parse(JSON.stringify(el)), id: uid() } as SlideElement
      return {
        tx: (d) => addElement(d, dest.id, copy),
        out: { id: copy.id, from: el.id, to_slide: dest.id },
      }
    }

    /* ---- clipboard / file ---------------------------------------------- */
    case "copy": {
      const { slide } = slideRef(ctx, args)
      const ids = args.el != null
        ? [elRef(slide, args).el.id]
        : elIdsRef(slide, args, doc.elIds)
      clipSet(slide.elements.filter((e) => ids.includes(e.id)), slide.id)
      return { out: { copied: ids.length } }
    }
    case "cut": {
      const { slide } = slideRef(ctx, args)
      const ids = args.el != null
        ? [elRef(slide, args).el.id]
        : elIdsRef(slide, args, doc.elIds)
      clipSet(slide.elements.filter((e) => ids.includes(e.id)), slide.id)
      return {
        tx: (d) => deleteElements(d, slide.id, ids),
        out: { cut: ids.length },
      }
    }
    case "paste": {
      const clip = clipGet()
      need(clip?.els.length, "clipboard is empty — copy elements first")
      const { slide } = slideRef(ctx, args)
      /* same-slide pastes offset like duplicate; cross-slide keeps the
       * original position (matches the Cmd+V keyboard path) */
      const same = clip.fromSlide === slide.id
      const copies = clip.els.map((x) => ({
        ...x, id: uid(),
        left: x.left + (same ? 16 : 0), top: x.top + (same ? 16 : 0),
      }))
      return {
        tx: (d) => ({
          ...d,
          slides: d.slides.map((s) => s.id !== slide.id ? s
            : { ...s, elements: [...s.elements, ...copies] }),
        }),
        fx: () => deps.selectEls(copies.map((c) => c.id)),
        out: { pasted: copies.length, ids: copies.map((c) => c.id) },
      }
    }
    case "save": {
      need(deps.save, "save unavailable — no workbench writer on this surface")
      return { afx: deps.save, out: { saved: true, path: deps.meta().path ?? null } }
    }

    /* ---- history / compose -------------------------------------------- */
    case "undo": return { fx: () => deps.undo(), out: { undone: true } }
    case "redo": return { fx: () => deps.redo(), out: { redone: true } }
    case "batch": {
      const ops = args.ops
      need(Array.isArray(ops) && ops.length, "batch needs {ops:[{op,…},…]}")
      let working = deck
      const fxs: (() => void)[] = []
      const afxs: (() => Promise<unknown>)[] = []
      const results: unknown[] = []
      for (const [i, item] of ops.entries()) {
        const it = item as Record<string, unknown>
        const sub = String(it.op ?? "")
        need(OPS.includes(sub as (typeof OPS)[number]) && sub !== "batch",
          `batch op ${i}: unknown op ${JSON.stringify(sub)}${didYouMean(sub, OPS)}`)
        const res = await dispatch(
          { deps, deck: working, doc },
          sub,
          normalizeArgs(it),
        )
        if (res.tx) working = res.tx(working)
        if (res.fx) fxs.push(res.fx)
        if (res.afx) afxs.push(res.afx)
        results.push({ op: sub, ...(res.out ?? {}) })
      }
      return {
        tx: () => working,
        fx: () => fxs.forEach((f) => f()),
        afx: afxs.length
          ? async () => { for (const f of afxs) await f() }
          : undefined,
        out: { applied: ops.length, results },
      }
    }
    default:
      throw new Error(
        `unknown op ${JSON.stringify(op)}${didYouMean(op, OPS)} — ops: ${OPS.join(", ")}`)
  }
}

/** the one arg worth echoing in `did` for a glanceable summary */
const DID_KEY: Record<string, string> = {
  add_text: "text", add_shape: "shape", add_image: "src",
  add_table: "theme", goto: "slide", move_slide: "to",
  reorder: "to", align: "to", table: "op", set_bg: "color",
  zoom: "to", present: "on", set: "el", delete: "el",
  find: "q", copy_to: "into", set_deck: "title",
}

function didArgs(op: string, args: Record<string, unknown>): string {
  const key = DID_KEY[op]
  const v = key ? args[key] : undefined
  if (v === undefined) return ""
  const s = JSON.stringify(v)
  return ` ${s.length > 40 ? s.slice(0, 37) + "…" : s}`
}

export async function slidesAgentCall(
  deps: SlidesAgentDeps,
  op: string,
  rawArgs: Record<string, unknown>
): Promise<unknown> {
  const doc = deps.doc()
  if (!doc) throw new Error("deck not loaded — the file is still parsing")
  const args = normalizeArgs(rawArgs)
  const res = await dispatch({ deps, deck: doc.deck, doc }, op, args)
  if (res.tx) deps.mutate(res.tx)
  res.fx?.()
  if (res.afx) await res.afx()
  /* result contract — every op reports `did` (what happened) and, for
   * writes, `changed` (which knobs moved) */
  return {
    did: op + didArgs(op, args),
    ...(READ_OPS.has(op) ? {} : { changed: [op] }),
    ...(res.out ?? {}),
  }
}
