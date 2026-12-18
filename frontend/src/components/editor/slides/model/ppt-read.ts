/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* .ppt (legacy OLE2 binary) → DeckDoc, best-effort.
 *
 * The format is a CFB compound file: the "PowerPoint Document" stream is a
 * tree of typed records (MS-PPT) and embedded pictures live in the
 * "Pictures" stream as OfficeArtBlip records. We read:
 *   - DocumentAtom            → slide size (points → px at 96dpi)
 *   - Slide containers        → Escher shapes: position, fill, line,
 *                             rotation, text runs, picture refs
 *   - Notes containers        → speaker notes
 *   - SlideListWithText       → text-only fallback when a file carries
 *                             no per-slide drawing tree
 *
 * What we deliberately do NOT reconstruct: master/layout inheritance,
 * placeholder positions (unanchored shapes get stacked instead), theme
 * colors (scheme refs fall back to defaults), charts/tables/wordart —
 * those degrade to text or a placeholder. Saving writes .pptx, so a
 * legacy file converts on first save. */

import * as CFB from "cfb"
import type {
  DeckDoc, Slide, SlideElement, ShapeKind, TextParagraph, Fill, Outline,
} from "./types"
import { dataUri } from "./units"
import { uid } from "./ops"

/* ---- binary helpers ------------------------------------------------------ */

const u16 = (b: Uint8Array, o: number): number => b[o] | (b[o + 1] << 8)
const u32 = (b: Uint8Array, o: number): number =>
  (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0
const i32 = (b: Uint8Array, o: number): number => u32(b, o) | 0

/** PPT record header: 8 bytes — verInst (low nibble = version, 0xF marks a
 *  container; high 12 bits = instance), type, body length. */
interface Rec { type: number; inst: number; ver: number; off: number; len: number }

function* walk(b: Uint8Array, start: number, end: number): Generator<Rec> {
  let o = start
  while (o + 8 <= end) {
    const vi = u16(b, o)
    const len = u32(b, o + 4)
    const stop = Math.min(o + 8 + len, end)
    yield { type: u16(b, o + 2), inst: vi >>> 4, ver: vi & 0xf, off: o + 8, len: stop - (o + 8) }
    o = stop
  }
}

/* ---- record type ids ----------------------------------------------------- */

const RT = {
  DocumentAtom: 0x03e9, Slide: 0x03ee, Notes: 0x03f0,
  SlidePersist: 0x03f3, SlideListWithText: 0x0ff0,
  TextHeader: 0x0f9f, TextChars: 0x0fa0, TextBytes: 0x0fa8,
  PPDrawing: 0x040c,
} as const

/* Escher (MS-ODRAW) */
const ES = {
  DgContainer: 0xf002, SpgrContainer: 0xf003, SpContainer: 0xf004,
  Spgr: 0xf009, Sp: 0xf00a, OPT: 0xf00b, ClientTextbox: 0xf00d,
  Anchor: 0xf00e, ChildAnchor: 0xf00f, ClientAnchor: 0xf010,
} as const

/* OPT property ids we care about */
const P = {
  rotation: 0x0004, pib: 0x0104,
  fillType: 0x0180, fillColor: 0x0181, fillBools: 0x01bf,
  lineColor: 0x01c0, lineWidth: 0x01cb, lineBools: 0x01ff,
} as const

/* msofbtSp flag bits */
const F_PATRIARCH = 0x04, F_DELETED = 0x08, F_OLE = 0x10,
  F_FLIPH = 0x40, F_FLIPV = 0x80

/* MSOSPT → our ShapeKind (subset; unknown → rect) */
const SHAPES: Record<number, ShapeKind> = {
  1: "rect", 2: "roundRect", 3: "ellipse", 4: "diamond", 5: "triangle",
  6: "rtTriangle", 7: "parallelogram", 8: "trapezoid", 9: "hexagon",
  10: "octagon", 11: "plus", 12: "star5", 13: "arrow", 15: "pentagon",
  16: "cube", 22: "can", 23: "donut", 55: "chevron", 74: "heart",
  175: "pie", 179: "cloud",
}
const LINE_TYPES = new Set([20, 32, 33, 34, 35, 36, 37, 38]) // line + connectors
const TEXT_TYPES = new Set([24, 25, 26, 27, 28, 29, 30, 31]) // textSimple…textOnRing

/* TextHeaderAtom instance → default run size (pt) */
const TEXT_SIZE: Record<number, number> = { 0: 32, 1: 18, 4: 14, 5: 18, 6: 32, 7: 18, 8: 14 }

/* Coordinates are in 1/576 inch units → px = /6 at 96dpi. */
const toPx = (v: number): number => v / 6

const dec16 = new TextDecoder("utf-16le")
const dec8 = new TextDecoder("latin1")

/** OfficeArtCOLORREF: 0x00bbggrr; a set high byte means scheme/system
 *  color we can't resolve → undefined → caller uses its default. */
function colorref(v: number | undefined): string | undefined {
  if (v == null || (v & 0xff000000) !== 0) return undefined
  const h = (n: number) => n.toString(16).padStart(2, "0")
  return `#${h(v & 0xff)}${h((v >> 8) & 0xff)}${h((v >> 16) & 0xff)}`
}

/* ---- pictures ------------------------------------------------------------ */

const MAGIC: [number[], string][] = [
  [[0x89, 0x50, 0x4e, 0x47], "image/png"],
  [[0xff, 0xd8, 0xff], "image/jpeg"],
  [[0x47, 0x49, 0x46, 0x38], "image/gif"],
  [[0x42, 0x4d], "image/bmp"],
]

/** "Pictures" stream = a flat sequence of blip records in blip-store
 *  order; OPT pib indexes them 1-based. Each record is rec-header +
 *  16-byte uid + tag byte + data for raster formats (metafiles carry a
 *  compressed header we can't use — scan for a magic signature instead
 *  of trusting offsets). */
function readPictures(b: Uint8Array): string[] {
  const pics: string[] = []
  for (const r of walk(b, 0, b.length)) {
    const end = Math.min(r.off + r.len, r.off + 64)
    let src: string | undefined
    for (let o = r.off; o < end && !src; o++) {
      for (const [magic, mime] of MAGIC) {
        if (magic.every((m, i) => b[o + i] === m))
          src = dataUri(mime, b.subarray(o, r.off + r.len))
      }
    }
    pics.push(src ?? "")
  }
  return pics
}

/* ---- escher shapes -------------------------------------------------------- */

/** child-coordinate → slide-coordinate affine map (group transform) */
interface Xf { sx: number; sy: number; dx: number; dy: number }
const IDENT: Xf = { sx: 1, sy: 1, dx: 0, dy: 0 }
const xfRect = (xf: Xf, a: [number, number, number, number]): [number, number, number, number] =>
  [a[0] * xf.sx + xf.dx, a[1] * xf.sy + xf.dy, a[2] * xf.sx + xf.dx, a[3] * xf.sy + xf.dy]

interface TextBit { kind: number; text: string }
interface ShapeInfo {
  spType: number; flags: number
  opt: Map<number, number>
  anchor?: [number, number, number, number]
  patriarch: boolean
  groupFrame?: [number, number, number, number] // msofbtSpgr rcSpMaster
  texts: TextBit[]
  group?: Rec
}

function parseSp(b: Uint8Array, rec: Rec): ShapeInfo {
  const s: ShapeInfo = { spType: 0, flags: 0, opt: new Map(), patriarch: false, texts: [] }
  for (const c of walk(b, rec.off, rec.off + rec.len)) {
    if (c.type === ES.Sp) {
      s.spType = c.inst
      s.flags = u32(b, c.off + 4)
      s.patriarch = (s.flags & F_PATRIARCH) !== 0
    } else if (c.type === ES.Spgr) {
      s.groupFrame = [i32(b, c.off), i32(b, c.off + 4), i32(b, c.off + 8), i32(b, c.off + 12)]
    } else if (c.type === ES.OPT) {
      for (let o = c.off; o + 6 <= c.off + c.len; o += 6)
        if (!(u16(b, o) & 0x8000)) s.opt.set(u16(b, o) & 0x3fff, u32(b, o + 2))
    } else if (c.type === ES.ClientAnchor || c.type === ES.Anchor || c.type === ES.ChildAnchor) {
      const a: [number, number, number, number] =
        [i32(b, c.off), i32(b, c.off + 4), i32(b, c.off + 8), i32(b, c.off + 12)]
      // prefer client anchor, but take whatever exists
      if (c.type === ES.ClientAnchor || !s.anchor) s.anchor = a
    } else if (c.type === ES.ClientTextbox) {
      let kind = 4
      for (const t of walk(b, c.off, c.off + c.len)) {
        if (t.type === RT.TextHeader) kind = t.inst
        else if (t.type === RT.TextChars)
          s.texts.push({ kind, text: dec16.decode(b.subarray(t.off, t.off + (t.len & ~1))) })
        else if (t.type === RT.TextBytes)
          s.texts.push({ kind, text: dec8.decode(b.subarray(t.off, t.off + t.len)) })
      }
    } else if (c.type === ES.SpgrContainer) {
      s.group = c
    }
  }
  return s
}

function paragraphs(bits: TextBit[]): { paras: TextParagraph[]; size: number } {
  const paras: TextParagraph[] = []
  let size = 18
  for (const bit of bits) {
    size = TEXT_SIZE[bit.kind] ?? 18
    // 0x0d/0x0b are ppt's hard/soft paragraph breaks; text atoms are
    // null-padded at the end.
    // oxlint-disable-next-line no-control-regex
    const lines = bit.text.split(/[\r\x0b]/).filter((l) => l.length > 0)
    // oxlint-disable-next-line no-control-regex
    for (const l of lines) paras.push({ runs: [{ text: l.replace(/\x00+$/, "") }] })
  }
  return { paras, size }
}

/** flow position for shapes that carry no anchor (placeholders resolve
 *  their position on the master, which we don't parse — stack them so
 *  they don't all pile up at 0,0). */
function emitShape(
  s: ShapeInfo, xf: Xf, pics: string[],
  flow: { y: number }, deckW: number
): SlideElement | null {
  if (s.flags & F_OLE && !s.opt.get(P.pib))
    return {
      id: uid(), type: "placeholder", kind: "ole", label: "embedded object",
      left: 40, top: flow.y += 60, width: 200, height: 60, rotate: 0,
    }

  const a = s.anchor ? xfRect(xf, s.anchor) : undefined
  const left = a ? toPx(a[0]) : 40
  const top = a ? toPx(a[1]) : (flow.y += 60)
  const width = a ? Math.max(1, toPx(a[2] - a[0])) : Math.min(400, deckW - 80)
  const height = a ? Math.max(1, toPx(a[3] - a[1])) : 40
  const rotRaw = s.opt.get(P.rotation) ?? 0
  const base = {
    id: uid(), left, top, width, height,
    rotate: rotRaw ? (rotRaw | 0) / 65536 : 0,
    hidden: (s.flags & F_DELETED) !== 0 || undefined,
    flipH: (s.flags & F_FLIPH) !== 0 || undefined,
    flipV: (s.flags & F_FLIPV) !== 0 || undefined,
  }

  const pib = s.opt.get(P.pib)
  if (pib && pics[pib - 1])
    return { ...base, type: "image", src: pics[pib - 1], sizing: "stretch" } as SlideElement

  /* OPT bool props: low 16 bits = flag values, high 16 = "use" bits.
   * fNoLineDrawDash = value 0x08 / use 0x80000 → no outline only when
   * the use bit is set AND the value bit is set. */
  const lineBools = s.opt.get(P.lineBools)
  const noLine = lineBools != null && (lineBools & 0x80008) === 0x80008
  const outline: Outline | undefined = noLine ? undefined : {
    color: colorref(s.opt.get(P.lineColor)) ?? "#1f1f1f",
    width: s.opt.get(P.lineWidth) != null ? Math.max(0.5, s.opt.get(P.lineWidth)! / 9525) : 1,
  }

  if (LINE_TYPES.has(s.spType))
    return {
      ...base, type: "line",
      x1: base.flipH ? left + width : left, y1: base.flipV ? top + height : top,
      x2: base.flipH ? left : left + width, y2: base.flipV ? top : top + height,
      color: outline?.color ?? "#1f1f1f", lineWidth: outline?.width ?? 1,
      arrowStart: "none", arrowEnd: "none",
    } as SlideElement

  const { paras, size } = paragraphs(s.texts)
  /* fFilled = value 0x10 / use 0x100000 → unfilled iff use set and value
   * clear (default is filled). */
  const fillBools = s.opt.get(P.fillBools)
  const fill: Fill =
    fillBools != null && (fillBools & 0x100010) === 0x100000 ? { type: "none" }
    : { type: "solid", color: colorref(s.opt.get(P.fillColor)) ?? "#4f8ff7" }

  if (TEXT_TYPES.has(s.spType) || (s.spType === 0 && paras.length))
    return {
      ...base, type: "text", paragraphs: paras,
      fontSize: size, color: "#1f1f1f", align: "left", valign: "top", padding: 4,
    } as SlideElement

  if (s.spType === 0 && !paras.length) return null // nothing to show
  return {
    ...base, type: "shape", shape: SHAPES[s.spType] ?? "rect",
    fill, outline, paragraphs: paras.length ? paras : undefined,
    fontSize: size, color: "#1f1f1f", align: "center", valign: "middle", padding: 6,
  } as SlideElement
}

/** Emit elements from a spgrContainer, recursing into nested groups. */
function shapesFrom(
  b: Uint8Array, spgr: Rec, xf: Xf,
  pics: string[], els: SlideElement[], flow: { y: number }, deckW: number
): void {
  for (const c of walk(b, spgr.off, spgr.off + spgr.len)) {
    if (c.type !== ES.SpContainer) continue
    const s = parseSp(b, c)
    if (s.patriarch) continue
    if (s.group) {
      // nested group: its anchor is the frame in parent space, its
      // SpgrContainer's Spgr gives the children coordinate space.
      const inner = [...walk(b, s.group.off, s.group.off + s.group.len)].find(r => r.type === ES.Spgr)
      let gxf = xf
      if (inner && s.anchor) {
        const fa = xfRect(xf, s.anchor)
        const [fl, ft, fr, fb] = [i32(b, inner.off), i32(b, inner.off + 4), i32(b, inner.off + 8), i32(b, inner.off + 12)]
        const sx = (fa[2] - fa[0]) / ((fr - fl) || 1)
        const sy = (fa[3] - fa[1]) / ((fb - ft) || 1)
        gxf = { sx, sy, dx: fa[0] - fl * sx, dy: fa[1] - ft * sy }
      }
      shapesFrom(b, s.group, gxf, pics, els, flow, deckW)
      continue
    }
    const el = emitShape(s, xf, pics, flow, deckW)
    if (el) els.push(el)
  }
}

/* ---- slides --------------------------------------------------------------- */

function readSlide(
  b: Uint8Array, rec: Rec, pics: string[], deckW: number
): Slide {
  const slide: Slide = { id: uid(), elements: [] }
  const flow = { y: 20 }
  let notes = ""
  for (const c of walk(b, rec.off, rec.off + rec.len)) {
    if (c.type === RT.PPDrawing) {
      for (const d of walk(b, c.off, c.off + c.len)) {
        if (d.type !== ES.DgContainer) continue
        for (const s of walk(b, d.off, d.off + d.len))
          if (s.type === ES.SpgrContainer)
            shapesFrom(b, s, IDENT, pics, slide.elements, flow, deckW)
      }
    } else if (c.type === RT.Notes) {
      const bits: string[] = []
      const probe: Slide = { id: "n", elements: [] }
      for (const d of walk(b, c.off, c.off + c.len)) {
        if (d.type !== RT.PPDrawing) continue
        for (const g of walk(b, d.off, d.off + d.len))
          if (g.type === ES.DgContainer)
            for (const s of walk(b, g.off, g.off + g.len))
              if (s.type === ES.SpgrContainer)
                shapesFrom(b, s, IDENT, pics, probe.elements, { y: 0 }, deckW)
      }
      for (const el of probe.elements)
        if (el.type === "text" || el.type === "shape")
          for (const p of ("paragraphs" in el ? el.paragraphs : []) ?? [])
            bits.push(p.runs.map((r) => r.text).join(""))
      notes = bits.join("\n")
    }
  }
  if (notes) slide.notes = notes
  return slide
}

/* ---- entry ---------------------------------------------------------------- */

function findStream(cfb: CFB.CFB$Container, name: string): Uint8Array | undefined {
  const e = cfb.FileIndex.find((f) => f.name.toLowerCase() === name.toLowerCase())
  const c = e?.content
  if (c == null) return undefined
  // cfb returns Uint8Array in the browser but may hand back a plain
  // number[] or Buffer elsewhere — normalize before indexing.
  return c instanceof Uint8Array ? c : new Uint8Array(c as ArrayLike<number>)
}

/** Text-only fallback for files with no per-slide drawing (very old
 *  exporters): SlideListWithText is a flat run of
 *  [SlidePersistAtom, text records…] per slide. */
function slidesFromTextList(b: Uint8Array, slwt: Rec): Slide[] {
  const slides: Slide[] = []
  let cur: Slide | undefined
  let kind = 4, flowY = 20
  for (const c of walk(b, slwt.off, slwt.off + slwt.len)) {
    if (c.type === RT.SlidePersist) {
      cur = { id: uid(), elements: [] }
      slides.push(cur)
      flowY = 20
    } else if (c.type === RT.TextHeader) {
      kind = c.inst
    } else if ((c.type === RT.TextChars || c.type === RT.TextBytes) && cur) {
      const decoded = c.type === RT.TextChars
        ? dec16.decode(b.subarray(c.off, c.off + (c.len & ~1)))
        : dec8.decode(b.subarray(c.off, c.off + c.len))
      // oxlint-disable-next-line no-control-regex
      const text = decoded.replace(/\x00+$/, "")
      if (!text.trim()) continue
      const { paras, size } = paragraphs([{ kind, text }])
      if (!paras.length) continue
      cur.elements.push({
        id: uid(), type: "text", paragraphs: paras, left: 60, top: flowY,
        width: 1080, height: 60 + paras.length * size, rotate: 0,
        fontSize: size, color: "#1f1f1f", align: "left", valign: "top", padding: 4,
      })
      flowY += 80 + paras.length * size
    }
  }
  return slides
}

export function readPpt(buf: ArrayBuffer): DeckDoc {
  const cfb = CFB.read(new Uint8Array(buf), { type: "array" })
  const stream = findStream(cfb, "PowerPoint Document")
  if (!stream) throw new Error("not a PowerPoint 97-2003 file")

  const pics = readPictures(findStream(cfb, "Pictures") ?? new Uint8Array(0))
  const b = stream
  let size = { w: 1280, h: 720 }
  const slides: Slide[] = []
  const fallbacks: Slide[] = []

  for (const top of walk(b, 0, b.length)) {
    if (top.type !== 0x03e8) continue // Document container
    for (const c of walk(b, top.off, top.off + top.len)) {
      if (c.type === RT.DocumentAtom && c.len >= 8) {
        size = { w: Math.round((i32(b, c.off) * 4) / 3), h: Math.round((i32(b, c.off + 4) * 4) / 3) }
      } else if (c.type === RT.Slide) {
        slides.push(readSlide(b, c, pics, size.w))
      } else if (c.type === RT.SlideListWithText) {
        fallbacks.push(...slidesFromTextList(b, c))
      }
    }
  }

  const out = slides.length ? slides : fallbacks
  if (!out.length) throw new Error("no slides found in this .ppt")
  return { v: 1, size, slides: out }
}
