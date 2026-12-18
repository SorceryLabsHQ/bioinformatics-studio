/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* DeckDoc → .pptx via pptxgenjs. Stage px → inches at 96dpi. Text runs
 * map to pptxgenjs' text-object arrays so inline formatting survives
 * the round trip.
 *
 * pptxgenjs can't express everything in our model — its `sizing`
 * option rewrites the pic extent to the crop window (we need srcRect +
 * fixed frame), and it has no element hidden/locked channels. So
 * writePptx runs a JSZip post-pass over the generated package that:
 *   - injects <a:srcRect> computed from sizing+crop+image aspect
 *   - stamps cNvPr hidden="1" and an <a:sorceryEl> extLst marker
 *     carrying locked / image sizing+crop / placeholder+media kinds
 *   - writes real <a:gradFill> slide backgrounds
 * readPptx reads the same markers, so our own files round-trip
 * losslessly while foreign files still import via OOXML semantics. */

import JSZip from "jszip"
import PptxGenJS from "pptxgenjs"
import type {
  DeckDoc, SlideElement, TextParagraph, TextRun, Fill, Outline,
  Slide, ShapeKind, LineEl, ImageEl, Shadow,
} from "./types"
import { child, byLocal } from "./units"

const PX_IN = 96
const px = (v: number): number => v / PX_IN
const pt = (pxSize: number): number => pxSize * 0.75 // 1pt = 1.333px

const A_NS = "http://schemas.openxmlformats.org/drawingml/2006/main"
/* cNvPr extLst marker — anything OOXML can't say about our model. */
const SL_URI = "urn:sorcery:slides:v1"

const SHAPE_MAP: Partial<Record<ShapeKind, string>> = {
  rect: "rect", roundRect: "roundRect", round1Rect: "round1Rect",
  round2SameRect: "round2SameRect", ellipse: "ellipse",
  triangle: "triangle", rtTriangle: "rtTriangle", diamond: "diamond",
  parallelogram: "parallelogram", trapezoid: "trapezoid",
  pentagon: "pentagon", hexagon: "hexagon", octagon: "octagon",
  star5: "star5", chevron: "chevron", arrow: "rightArrow",
  arrowLeft: "leftArrow", arrowUp: "upArrow", arrowDown: "downArrow",
  arrowBoth: "leftRightArrow", donut: "donut", pie: "pie", plus: "plus",
  heart: "heart", cloud: "cloud", can: "can", cube: "cube",
}

function fillOpt(f?: Fill): Record<string, unknown> | undefined {
  if (!f || f.type === "none") return { fill: { type: "none" } }
  if (f.type === "solid" && f.color)
    return { fill: { color: f.color.replace("#", "") } }
  if (f.type === "gradient" && f.stops?.length)
    return { fill: { color: f.stops[0].color.replace("#", "") } }
  return undefined
}

function lineOpt(o?: Outline): Record<string, unknown> {
  if (!o || !o.color) return { line: { type: "none" } }
  return {
    line: {
      color: o.color.replace("#", ""),
      width: o.width ? pt(o.width) : 1,
      dashType: o.style === "dashed" ? "dash" : o.style === "dotted" ? "dot" : "solid",
    },
  }
}

function shadowOpt(s?: Shadow): Record<string, unknown> {
  if (!s) return {}
  const angle = ((Math.atan2(s.offsetY, s.offsetX) * 180) / Math.PI + 360) % 360
  /* #rrggbbaa → split the alpha byte into pptxgenjs opacity */
  const a = s.color.length === 9 ? parseInt(s.color.slice(7), 16) / 255 : undefined
  return {
    shadow: {
      type: "outer",
      color: s.color.slice(0, 7).replace("#", ""),
      blur: pt(s.blur), offset: pt(Math.hypot(s.offsetX, s.offsetY)),
      angle, opacity: a ?? 0.75,
    },
  }
}

const ALIGN = { left: "left", center: "center", right: "right", justify: "justify" } as const
const VALIGN = { top: "top", middle: "middle", bottom: "bottom" } as const

interface TxtObj { text: string; options: Record<string, unknown> }
type LinkOf = (link?: string) => Record<string, unknown> | undefined

function runObj(r: TextRun, defSize: number | undefined, linkOf: LinkOf): TxtObj {
  return {
    text: r.text,
    options: {
      bold: !!r.bold, italic: !!r.italic, underline: r.underline ? { style: "sng" } : undefined,
      strike: r.strike ? "sngStrike" : undefined,
      color: r.color?.replace("#", ""),
      fontSize: r.fontSize ?? defSize,
      fontFace: r.fontFamily,
      hyperlink: linkOf(r.link),
    },
  }
}

function paraObjs(
  paragraphs: TextParagraph[],
  defaults: { fontSize?: number; color?: string; align?: string },
  linkOf: LinkOf
): TxtObj[] {
  const out: TxtObj[] = []
  paragraphs.forEach((p, i) => {
    const opts: Record<string, unknown> = {
      breakLine: i < paragraphs.length - 1,
      align: p.align ? ALIGN[p.align] : defaults.align,
      color: undefined,
      bullet: p.bullet ? { code: "2022" } : undefined,
      lineSpacingMultiple: p.lineHeight,
      paraSpaceAfter: p.spaceAfter,
      fontSize: undefined,
    }
    p.runs.forEach((r, j) => {
      const o = runObj(r, defaults.fontSize, linkOf)
      // paragraph-level options attach to the LAST run of the paragraph
      if (j === p.runs.length - 1) Object.assign(o.options, opts)
      else if (j === 0) o.options.breakLine = false
      out.push(o)
    })
  })
  return out
}

/* ---- image src resolution + dimension sniffing ---------------------------- */

/** workspace images keep src=/api/files/… (or http) — pptxgenjs
 * `data:` needs base64 bytes, not a URL string, so resolve it first */
async function toDataUri(src: string): Promise<string> {
  const res = await fetch(src)
  const blob = await res.blob()
  return await new Promise((res2, rej) => {
    const r = new FileReader()
    r.onload = () => res2(String(r.result))
    r.onerror = rej
    r.readAsDataURL(blob)
  })
}

/** natural pixel dims of a data: URI — header sniffing, no DOM needed
 *  (keeps writePptx testable and works before <img> decode). */
function sniffDims(uri: string): { w: number; h: number } | undefined {
  if (uri.startsWith("data:image/svg+xml")) {
    const txt = uri.includes(";base64,")
      ? atob(uri.slice(uri.indexOf(",") + 1))
      : decodeURIComponent(uri.slice(uri.indexOf(",") + 1))
    const w = /width="([\d.]+)/.exec(txt)?.[1]
    const h = /height="([\d.]+)/.exec(txt)?.[1]
    if (w && h) return { w: +w, h: +h }
    const vb = /viewBox="[\d.\-\s]+?([\d.]+)\s+([\d.]+)"/.exec(txt)
    if (vb) return { w: +vb[1], h: +vb[2] }
    return undefined
  }
  if (!uri.startsWith("data:") || !uri.includes(";base64,")) return undefined
  let b: Uint8Array
  try {
    /* header fields all live in the first ~1KB — no full decode */
    const raw = atob(uri.slice(uri.indexOf(",") + 1, uri.indexOf(",") + 1400))
    b = new Uint8Array(raw.length)
    for (let i = 0; i < raw.length; i++) b[i] = raw.charCodeAt(i)
  } catch { return undefined }
  const dv = new DataView(b.buffer)
  const u16 = (o: number) => dv.getUint16(o)
  const u32 = (o: number) => dv.getUint32(o)
  /* PNG: 8-byte sig, IHDR w/h big-endian at 16/20 */
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47)
    return { w: u32(16), h: u32(20) }
  /* GIF: logical screen dims LE at 6/8 */
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46)
    return { w: dv.getUint16(6, true), h: dv.getUint16(8, true) }
  /* BMP: DIB w/h LE at 18/22 */
  if (b[0] === 0x42 && b[1] === 0x4d)
    return { w: dv.getUint32(18, true), h: dv.getUint32(22, true) }
  /* JPEG: walk markers to a start-of-frame segment */
  if (b[0] === 0xff && b[1] === 0xd8) {
    let o = 2
    while (o + 9 < b.length && b[o] === 0xff) {
      const m = b[o + 1]
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc)
        return { w: u16(o + 7), h: u16(o + 5) }
      o += 2 + u16(o + 2)
    }
  }
  /* WebP: RIFF….WEBP + VP8X canvas size (24-bit, minus 1) */
  if (b[0] === 0x52 && b[8] === 0x57 && b[12] === 0x56) {
    if (b[15] === 0x58 /* "X" of VP8X */)
      return {
        w: 1 + b[24] + (b[25] << 8) + (b[26] << 16),
        h: 1 + b[27] + (b[28] << 8) + (b[29] << 16),
      }
  }
  return undefined
}

/** DOM fallback for srcs the sniffer can't read (rare formats). */
function loadDims(src: string): Promise<{ w: number; h: number } | undefined> {
  if (typeof Image === "undefined") return Promise.resolve(undefined)
  return new Promise((res) => {
    const img = new Image()
    const t = setTimeout(() => res(undefined), 4000)
    img.onload = () => { clearTimeout(t); res({ w: img.naturalWidth, h: img.naturalHeight }) }
    img.onerror = () => { clearTimeout(t); res(undefined) }
    img.src = src
  })
}

/* ---- srcRect composition --------------------------------------------------- */

type Frac = { l: number; t: number; r: number; b: number }

/** model → OOXML srcRect fractions. OOXML pictures are always
 * "crop region stretched into the frame": our sizing modes fold into
 * the srcRect (cover = extra symmetric crop, contain = negative pad),
 * so the emitted pic keeps ext = element box. */
function srcRectOf(
  el: ImageEl, nat: { w: number; h: number } | undefined
): Frac | undefined {
  const C = el.crop ?? { l: 0, t: 0, r: 0, b: 0 }
  const rw = Math.max(0.001, 1 - C.l - C.r)
  const rh = Math.max(0.001, 1 - C.t - C.b)
  const boxAR = el.width / Math.max(1, el.height)
  /* regAR = aspect of the cropped source region */
  const regAR = nat ? (rw * nat.w) / (rh * nat.h) : undefined

  if (el.sizing === "cover" && regAR) {
    if (regAR > boxAR) {
      /* region wider than box — crop l/r symmetrically */
      const vw = (rh * nat!.h * boxAR) / nat!.w
      const d = (rw - vw) / 2
      return { l: C.l + d, t: C.t, r: C.r + d, b: C.b }
    }
    const vh = (rw * nat!.w) / (boxAR * nat!.h)
    const d = (rh - vh) / 2
    return { l: C.l, t: C.t + d, r: C.r, b: C.b + d }
  }
  if (el.sizing === "contain" && regAR) {
    if (regAR < boxAR) {
      /* region narrower than box — pad l/r past the edges (negative) */
      const vw = (rh * nat!.h * boxAR) / nat!.w
      const d = (vw - rw) / 2
      return { l: C.l - d, t: C.t, r: C.r - d, b: C.b }
    }
    const vh = (rw * nat!.w) / (boxAR * nat!.h)
    const d = (vh - rh) / 2
    return { l: C.l, t: C.t - d, r: C.r, b: C.b - d }
  }
  /* stretch, or sizing we can't compute without dims — plain crop */
  return C.l || C.t || C.r || C.b ? C : undefined
}

/* ---- post-pass patch plan -------------------------------------------------- */

interface NodePatch {
  /** spTree child node type this entry patches */
  node: "sp" | "pic" | "graphicFrame"
  hidden?: boolean
  /** attributes for the <a:sorceryEl> marker (locked / sizing / kinds) */
  ext?: Record<string, string>
  srcRect?: Frac
  /** element opacity applied to sp fill/line alpha (pics use native) */
  alpha?: number
}
interface SlidePlan { nodes: NodePatch[]; gradient?: Fill }

export async function writePptx(deck: DeckDoc): Promise<ArrayBuffer> {
  /* resolve non-data image srcs (workspace paths, http) to data URIs
   * and learn their natural dims for srcRect math */
  const srcs = new Map<string, string>()
  const dims = new Map<string, { w: number; h: number }>()
  const want = new Set<string>()
  for (const s of deck.slides) {
    for (const el of s.elements) {
      if (el.type === "image") want.add(el.src)
      if (el.type === "placeholder" && el.src) want.add(el.src)
    }
    if (s.background?.type === "image") want.add(s.background.src)
  }
  for (const src of want) {
    const uri = src.startsWith("data:") ? src : srcs.get(src)
    if (!uri) {
      try { srcs.set(src, await toDataUri(src)) } catch { /* keep raw */ }
    }
    const data = srcs.get(src) ?? src
    const d = sniffDims(data) ?? (await loadDims(data).catch(() => undefined))
    if (d?.w && d?.h) dims.set(src, d)
  }

  const slideNo = new Map(deck.slides.map((s, i) => [s.id, i + 1]))
  const linkOf: LinkOf = (l) =>
    l?.startsWith("http") ? { url: l }
      : l?.startsWith("slide:") ? { slide: slideNo.get(l.slice(6)) ?? 1 }
      : undefined

  const pptx = new PptxGenJS()
  pptx.defineLayout({ name: "DECK", width: px(deck.size.w), height: px(deck.size.h) })
  pptx.layout = "DECK"
  if (deck.meta?.title) pptx.title = deck.meta.title
  if (deck.meta?.author) pptx.author = deck.meta.author

  const plans: SlidePlan[] = []
  for (const slide of deck.slides)
    plans.push(writeSlide(pptx, slide, srcs, dims, linkOf))

  const buf = (await pptx.write({ outputType: "arraybuffer" })) as ArrayBuffer
  return postProcess(buf, deck, plans)
}

function writeSlide(
  pptx: PptxGenJS, slide: Slide, srcs: Map<string, string>,
  dims: Map<string, { w: number; h: number }>, linkOf: LinkOf
): SlidePlan {
  const s = pptx.addSlide()
  const plan: SlidePlan = { nodes: [] }
  const bg = slide.background
  if (bg?.type === "color") s.background = { color: bg.color.replace("#", "") }
  else if (bg?.type === "gradient" && bg.stops?.length) {
    /* flattened for pptxgenjs — the real gradFill lands in postProcess */
    s.background = { color: bg.stops[0].color.replace("#", "") }
    plan.gradient = bg
  } else if (bg?.type === "image" && (srcs.get(bg.src) ?? bg.src).startsWith("data:"))
    s.background = { data: srcs.get(bg.src) ?? bg.src }
  else s.background = { color: "FFFFFF" }

  for (const el of slide.elements) writeElement(s, el, srcs, dims, linkOf, plan.nodes)
  if (slide.notes) s.addNotes(slide.notes)
  return plan
}

function boxOf(el: SlideElement, linkOf: LinkOf): Record<string, unknown> {
  return {
    x: px(el.left), y: px(el.top), w: px(el.width), h: px(el.height),
    rotate: el.rotate || undefined,
    flipH: el.flipH || undefined, flipV: el.flipV || undefined,
    transparency: el.opacity != null ? Math.round((1 - el.opacity) * 100) : undefined,
    hyperlink: linkOf(el.link),
    objectName: el.name,
  }
}

function writeElement(
  s: PptxGenJS.Slide, el: SlideElement, srcs: Map<string, string>,
  dims: Map<string, { w: number; h: number }>, linkOf: LinkOf,
  nodes: NodePatch[]
): void {
  const ext = (extra?: Record<string, string>) =>
    el.locked || extra ? { ...(el.locked ? { locked: "1" } : {}), ...extra } : undefined
  const push = (node: NodePatch["node"], extra?: Record<string, string>, srcRect?: Frac) =>
    nodes.push({
      node, hidden: el.hidden || undefined,
      ext: ext(extra), srcRect,
      /* pics get alpha natively (transparency opt); sp fill/line get
       * a post-pass alpha on their srgbClr */
      alpha: el.opacity != null && el.opacity < 1 && node !== "pic" ? el.opacity : undefined,
    })

  switch (el.type) {
    case "text": {
      const opts = {
        ...boxOf(el, linkOf), ...fillOpt(el.fill), ...lineOpt(el.outline),
        ...shadowOpt(el.shadow),
        valign: VALIGN[el.valign ?? "top"], margin: pt(el.padding ?? 4),
        fit: el.autoFit ? "shrink" : "none",
        isTextBox: true,
        fontSize: el.fontSize ?? 18,
        color: el.color?.replace("#", ""),
        align: el.align ? ALIGN[el.align] : "left",
        fontFace: el.fontFamily,
      }
      s.addText(
        paraObjs(el.paragraphs, {
          fontSize: el.fontSize, color: el.color?.replace("#", ""),
          align: el.align,
        }, linkOf) as PptxGenJS.TextProps[],
        opts as PptxGenJS.TextPropsOptions
      )
      push("sp")
      break
    }
    case "shape": {
      const shape = SHAPE_MAP[el.shape] ?? "rect"
      const text = el.paragraphs?.length
        ? (paraObjs(el.paragraphs, {
            fontSize: el.fontSize, color: el.color?.replace("#", ""),
            align: el.align,
          }, linkOf) as PptxGenJS.TextProps[])
        : ""
      s.addText(text, {
        ...boxOf(el, linkOf), shape: shape as PptxGenJS.SHAPE_NAME,
        ...fillOpt(el.fill), ...lineOpt(el.outline), ...shadowOpt(el.shadow),
        valign: VALIGN[el.valign ?? "middle"],
        align: el.align ? ALIGN[el.align] : "center",
        fontSize: el.fontSize, fontFace: el.fontFamily,
        color: el.color?.replace("#", ""),
        margin: pt(el.padding ?? 6),
      } as PptxGenJS.ShapeProps)
      push("sp")
      break
    }
    case "image": {
      const data = srcs.get(el.src) ?? el.src
      const o: Record<string, unknown> = { ...boxOf(el, linkOf), data }
      s.addImage(o as PptxGenJS.ImageProps)
      push("pic", {
        sizing: el.sizing,
        ...(el.crop ? { crop: `${el.crop.l},${el.crop.t},${el.crop.r},${el.crop.b}` } : {}),
      }, srcRectOf(el, dims.get(el.src)))
      break
    }
    case "line": {
      const le = el as LineEl
      /* a <a:lnTo>-style line lives in a box TL→BR; flip flags mirror it
       * so the rendered start stays at (x1,y1) — keeps arrows on the
       * right ends. (The old `rising` check only fixed one diagonal
       * and silently swapped arrow ends for the rest.) */
      s.addShape("line", {
        x: px(Math.min(le.x1, le.x2)), y: px(Math.min(le.y1, le.y2)),
        w: px(Math.max(0.01, Math.abs(le.x2 - le.x1))),
        h: px(Math.max(0.01, Math.abs(le.y2 - le.y1))),
        flipH: le.x2 < le.x1 || undefined,
        flipV: le.y2 < le.y1 || undefined,
        rotate: le.rotate || undefined,
        objectName: le.name,
        hyperlink: linkOf(le.link),
        line: {
          color: le.color.replace("#", ""),
          width: pt(le.lineWidth),
          dashType: le.style === "dashed" ? "dash" : le.style === "dotted" ? "dot" : "solid",
          beginArrowType: le.arrowStart === "arrow" ? "arrow" : le.arrowStart === "triangle" ? "triangle" : le.arrowStart === "oval" ? "oval" : "none",
          endArrowType: le.arrowEnd === "arrow" ? "arrow" : le.arrowEnd === "triangle" ? "triangle" : le.arrowEnd === "oval" ? "oval" : "none",
        },
      } as PptxGenJS.ShapeProps)
      push("sp")
      break
    }
    case "table": {
      /* pptxgenjs auto-inserts hMerge/vMerge grid cells for colspan/
       * rowspan — covered cells must be FILTERED OUT or the grid gains
       * phantom columns/rows */
      const rows = el.rows.map((r) =>
        r.filter((c) => !c.covered).map((c) => ({
          text: c.text,
          options: {
            bold: c.bold, italic: c.italic, color: c.color?.replace("#", ""),
            fontSize: c.fontSize ?? el.fontSize ?? 14,
            align: c.align ? ALIGN[c.align] : "left",
            fill: c.fill ? { color: c.fill.replace("#", "") } : undefined,
            colspan: c.colspan, rowspan: c.rowspan,
          },
        }))
      )
      s.addTable(rows as PptxGenJS.TableRow[], {
        ...boxOf(el, linkOf),
        colW: el.colWidths.map((w) => px(el.width) * w),
        rowH: el.rowHeights.map((h) => px(el.height) * h),
        border: el.border?.color
          ? { type: "solid", color: el.border.color.replace("#", ""), pt: el.border.width ?? 1 }
          : { type: "none" },
        fontSize: el.fontSize ?? 14,
        fontFace: el.fontFamily,
        color: el.color?.replace("#", ""),
      })
      push("graphicFrame")
      break
    }
    case "video":
    case "audio":
    case "placeholder": {
      // render an informative stub so the slide isn't silently empty —
      // the sl:el marker restores the real element type on re-import
      const label = el.type === "placeholder" ? el.label : el.type
      s.addText(label, {
        ...boxOf(el, linkOf), shape: "rect",
        fill: { color: "F3F4F6" }, line: { color: "D1D5DB", width: 0.75 },
        color: "6B7280", fontSize: 10, align: "center", valign: "middle",
        italic: true,
      } as PptxGenJS.ShapeProps)
      push("sp", el.type === "placeholder"
        ? { ph: el.kind, label }
        : { av: el.type, src: el.src })
      if (el.type === "placeholder" && el.src) {
        const data = srcs.get(el.src) ?? el.src
        if (data.startsWith("data:")) {
          s.addImage({ data, ...boxOf(el, linkOf) } as PptxGenJS.ImageProps)
          nodes.push({ node: "pic", hidden: el.hidden || undefined, ext: { phsrc: "1" } })
        }
      }
      break
    }
  }
}

/* ---- OOXML post-pass -------------------------------------------------------- */

/** Walk the generated package: inject srcRect into pics, stamp
 *  hidden/locked/model markers on cNvPr, upgrade flattened gradient
 *  slide backgrounds, and fold element opacity into sp fill alpha. */
async function postProcess(
  buf: ArrayBuffer, deck: DeckDoc, plans: SlidePlan[]
): Promise<ArrayBuffer> {
  const zip = await JSZip.loadAsync(buf)
  const slideFiles = Object.keys(zip.files)
    .filter((f) => /^ppt\/slides\/slide\d+\.xml$/.test(f))
    .sort((a, b) => Number(a.match(/\d+/)![0]) - Number(b.match(/\d+/)![0]))

  const parser = new DOMParser()
  /* XMLSerializer is missing in some DOM impls (jsdom) — outerHTML on
   * the documentElement serializes XML docs identically there */
  const ser: { serializeToString(d: Document): string } =
    typeof XMLSerializer !== "undefined"
      ? new XMLSerializer()
      : { serializeToString: (d) => d.documentElement.outerHTML }

  for (let i = 0; i < deck.slides.length && i < slideFiles.length; i++) {
    const plan = plans[i]
    const needsWork =
      plan.gradient ||
      plan.nodes.some((n) => n.hidden || n.ext || n.srcRect || n.alpha != null)
    if (!needsWork) continue

    const doc = parser.parseFromString(
      await zip.file(slideFiles[i])!.async("text"), "application/xml"
    )

    /* gradient slide background — pptxgenjs flattened it to the first
     * stop; replace the bgPr fill with the real gradFill */
    if (plan.gradient?.stops?.length) {
      const bgPr = doc.getElementsByTagName("p:bgPr")[0]
      if (bgPr) {
        while (bgPr.firstChild) bgPr.firstChild.remove()
        bgPr.appendChild(gradFillXml(doc, plan.gradient))
        bgPr.appendChild(ael(doc, "a:effectLst"))
      }
    }

    const spTree = doc.getElementsByTagName("p:spTree")[0]
    if (spTree) {
      const shapeNodes = Array.from(spTree.children).filter(
        (n) => n.localName === "sp" || n.localName === "pic" || n.localName === "graphicFrame"
      )
      let pi = 0
      for (const node of shapeNodes) {
        const p = plan.nodes[pi]
        if (!p) break
        /* plans mirror emission order exactly; a mismatch means the
         * generator surprised us — skip rather than corrupt */
        if (node.localName !== p.node) continue
        pi++
        applyPatch(doc, node, p)
      }
    }
    const xmlOut = ser.serializeToString(doc)
    zip.file(slideFiles[i], xmlOut.startsWith("<?xml")
      ? xmlOut
      : `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n${xmlOut}`)
  }
  return (await zip.generateAsync({ type: "arraybuffer" })) as ArrayBuffer
}

const ael = (doc: Document, q: string): Element => doc.createElementNS(A_NS, q)

function applyPatch(doc: Document, node: Element, p: NodePatch): void {
  const cn = node.getElementsByTagName("p:cNvPr")[0]
  if (cn) {
    if (p.hidden) cn.setAttribute("hidden", "1")
    if (p.ext) {
      let extLst = child(cn, "extLst")
      if (!extLst) {
        extLst = ael(doc, "a:extLst")
        cn.appendChild(extLst)
      }
      const ext = ael(doc, "a:ext")
      ext.setAttribute("uri", SL_URI)
      /* marker lives in the a: namespace (a:sorceryEl) — ext children
       * may be any well-formed element, and this dodges serializers
       * that drop fresh namespace prefixes */
      const marker = ael(doc, "a:sorceryEl")
      for (const [k, v] of Object.entries(p.ext)) marker.setAttribute(k, v)
      ext.appendChild(marker)
      extLst.appendChild(ext)
    }
  }
  if (p.srcRect && node.localName === "pic") {
    const bf = child(node, "blipFill")
    if (bf) {
      byLocal(bf, "srcRect")?.remove()
      const q = (v: number) => String(Math.round(v * 100000))
      const sr = ael(doc, "a:srcRect")
      sr.setAttribute("l", q(p.srcRect.l))
      sr.setAttribute("t", q(p.srcRect.t))
      sr.setAttribute("r", q(p.srcRect.r))
      sr.setAttribute("b", q(p.srcRect.b))
      /* schema order: blip, srcRect?, (tile|stretch)? */
      const stretch = byLocal(bf, "stretch") ?? byLocal(bf, "tile")
      bf.insertBefore(sr, stretch)
    }
  }
  /* element opacity → alpha on the sp's fill + outline colors */
  if (p.alpha != null && node.localName === "sp") {
    const spPr = byLocal(node, "spPr")
    const ln = spPr ? child(spPr, "ln") : null
    for (const parent of [spPr ? child(spPr, "solidFill") : null, ln ? child(ln, "solidFill") : null]) {
      const clr = parent ? byLocal(parent, "srgbClr") : null
      if (clr && !byLocal(clr, "alpha")) {
        const a = ael(doc, "a:alpha")
        a.setAttribute("val", String(Math.round(p.alpha * 100000)))
        clr.appendChild(a)
      }
    }
  }
}

function gradFillXml(doc: Document, g: Fill): Element {
  const gf = ael(doc, "a:gradFill")
  const gsLst = ael(doc, "a:gsLst")
  for (const st of g.stops ?? []) {
    const gs = ael(doc, "a:gs")
    gs.setAttribute("pos", String(Math.round(st.pos * 100000)))
    const c = ael(doc, "a:srgbClr")
    c.setAttribute("val", st.color.replace("#", ""))
    gs.appendChild(c)
    gsLst.appendChild(gs)
  }
  gf.appendChild(gsLst)
  if (g.gradientType === "radial") {
    const path = ael(doc, "a:path")
    path.setAttribute("path", "circle")
    const fr = ael(doc, "a:fillToRect")
    for (const k of ["l", "t", "r", "b"]) fr.setAttribute(k, "50000")
    path.appendChild(fr)
    gf.appendChild(path)
  } else {
    const lin = ael(doc, "a:lin")
    lin.setAttribute("ang", String(Math.round((g.angle ?? 0) * 60000)))
    lin.setAttribute("scaled", "1")
    gf.appendChild(lin)
  }
  return gf
}
