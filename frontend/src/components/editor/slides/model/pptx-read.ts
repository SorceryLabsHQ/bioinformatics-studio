/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* .pptx → DeckDoc. Parses the OOXML package directly with JSZip +
 * DOMParser: presentation size, slide order via rels, shapes/text,
 * pictures, connectors, tables, slide backgrounds, speaker notes.
 * Anything we can't map becomes a PlaceholderEl instead of data loss. */

import JSZip from "jszip"
import type {
  DeckDoc, Slide, SlideElement, Fill, Outline, TextParagraph,
  TextRun, ShapeKind, Shadow, LineEl,
} from "./types"
import {
  emuToPx, degFromEmu, ptFromHundreths, parseXml, child, children,
  ooxmlColor, num, dataUri, mimeFor, byLocal, alphaOf, attr,
} from "./units"
import { uid } from "./ops"

/* cNvPr extLst marker written by pptx-write for model facts OOXML
 * can't express (locked, image sizing intent, placeholder/media kinds). */
const SL_URI = "urn:sorcery:slides:v1"

/* OOXML preset geometry → our ShapeKind (subset; fallback "rect"). */
const PRST: Record<string, ShapeKind> = {
  rect: "rect", roundRect: "roundRect", round1Rect: "round1Rect",
  round2SameRect: "round2SameRect", ellipse: "ellipse",
  triangle: "triangle", rtTriangle: "rtTriangle", diamond: "diamond",
  parallelogram: "parallelogram", trapezoid: "trapezoid",
  pentagon: "pentagon", hexagon: "hexagon", octagon: "octagon",
  star5: "star5", chevron: "chevron", rightArrow: "arrow",
  leftArrow: "arrowLeft", upArrow: "arrowUp", downArrow: "arrowDown",
  leftRightArrow: "arrowBoth", donut: "donut", pie: "pie",
  plus: "plus", heart: "heart", cloud: "cloud", can: "can", cube: "cube",
}

interface Ctx {
  zip: JSZip
  /** rels for the current slide part: rId → target path */
  rels: Map<string, string>
  /** resolved media bytes keyed by part path */
  media: Map<string, Promise<string>>
  /** slide part path → deck slide id (for internal slide: links) */
  slideMap: Map<string, string>
  /** a pic marked phsrc attaches its bytes to the previous placeholder */
  attachSrc?: string
}

const ALIGN: Record<string, "left" | "center" | "right" | "justify"> = {
  l: "left", ctr: "center", r: "right", just: "justify",
}

export async function readPptx(buf: ArrayBuffer): Promise<DeckDoc> {
  const zip = await JSZip.loadAsync(buf)
  const presFile = zip.file("ppt/presentation.xml")
  if (!presFile) throw new Error("not a .pptx package (missing presentation.xml)")
  const pres = parseXml(await presFile.async("text"))

  // stage size
  const sldSz = pres.getElementsByTagName("p:sldSz")[0]
  const w = sldSz ? emuToPx(num(sldSz.getAttribute("cx")) ?? 12192000) : 1280
  const h = sldSz ? emuToPx(num(sldSz.getAttribute("cy")) ?? 6858000) : 720
  const deck: DeckDoc = { v: 1, size: { w, h }, slides: [] }

  // slide order: presentation.xml sldIdLst → rels → slideN.xml
  const presRels = await loadRels(zip, "ppt/_rels/presentation.xml.rels")
  const slideIds = Array.from(
    pres.getElementsByTagName("p:sldIdLst")[0]?.children ?? []
  )
  const slideParts = slideIds
    .map((n) => {
      const rid = attr(n, "r:id")
      return rid ? presRels.get(rid) : undefined
    })
    .filter((x): x is string => !!x)
    .map((t) => resolvePart("ppt/", t))

  /* pre-assign slide ids so internal links can resolve to them */
  const slideMap = new Map(slideParts.map((p) => [p, uid()]))

  for (const part of slideParts) {
    const file = zip.file(part)
    if (!file) continue
    const ctx: Ctx = {
      zip,
      rels: await loadRels(zip, relsPathOf(part)),
      media: new Map(),
      slideMap,
    }
    deck.slides.push(await readSlide(ctx, await file.async("text"), slideMap.get(part)!))
  }
  if (deck.slides.length === 0)
    deck.slides.push({ id: uid(), elements: [] })
  return deck
}

const relsPathOf = (part: string): string => {
  const dir = part.slice(0, part.lastIndexOf("/"))
  return `${dir}/_rels/${part.slice(part.lastIndexOf("/") + 1)}.rels`
}
const resolvePart = (base: string, target: string): string => {
  if (target.startsWith("/")) return target.slice(1)
  const parts = (base + target).split("/")
  const out: string[] = []
  for (const p of parts) {
    if (p === "..") out.pop()
    else if (p !== ".") out.push(p)
  }
  return out.join("/")
}

async function loadRels(zip: JSZip, path: string): Promise<Map<string, string>> {
  const m = new Map<string, string>()
  const f = zip.file(path)
  if (!f) return m
  const doc = parseXml(await f.async("text"))
  for (const r of Array.from(doc.getElementsByTagName("Relationship"))) {
    const id = r.getAttribute("Id")
    const t = r.getAttribute("Target")
    if (id && t) m.set(id, t)
  }
  return m
}

async function mediaUri(ctx: Ctx, rid: string): Promise<string | undefined> {
  const target = ctx.rels.get(rid)
  if (!target) return undefined
  const part = resolvePart("ppt/slides/", target)
  if (!ctx.media.has(part)) {
    ctx.media.set(part, (async () => {
      const f = ctx.zip.file(part)
      if (!f) return ""
      return dataUri(mimeFor(part), await f.async("uint8array"))
    })())
  }
  const uri = await ctx.media.get(part)!
  return uri || undefined
}

/* ---- slide -------------------------------------------------------------- */

async function readSlide(ctx: Ctx, xml: string, id: string): Promise<Slide> {
  const doc = parseXml(xml)
  const slide: Slide = { id, elements: [] }

  // background
  const bg = doc.getElementsByTagName("p:bg")[0]
  if (bg) {
    const bgPr = child(bg, "bgPr")
    const fill = bgPr ? readFill(bgPr) : undefined
    if (fill?.type === "solid") slide.background = { type: "color", color: fill.color! }
    else if (fill?.type === "gradient")
      slide.background = {
        type: "gradient",
        gradientType: "linear",
        angle: fill.angle,
        stops: fill.stops ?? [],
      }
    else {
      const blip = bg.getElementsByTagName("a:blip")[0]
      const rid = attr(blip, "r:embed")
      const uri = rid ? await mediaUri(ctx, rid) : undefined
      if (uri) slide.background = { type: "image", src: uri }
    }
  }
  if (!slide.background) slide.background = { type: "color", color: "#ffffff" }

  // notes
  const notesRid = findRelType(ctx, "notesSlide")
  if (notesRid) {
    const part = resolvePart("ppt/slides/", notesRid)
    const f = ctx.zip.file(part)
    if (f) {
      const ndoc = parseXml(await f.async("text"))
      /* only the body placeholder carries speaker notes — the others
       * on a notes page are the slide image, slide-number field,
       * header/date placeholders */
      const sps = Array.from(ndoc.getElementsByTagName("p:sp"))
      const body = sps.find((sp) => {
        const ph = child(child(byLocal(sp, "nvSpPr")!, "nvPr")!, "ph")
        return ph && (ph.getAttribute("type") ?? "body") === "body"
      })
      const texts = Array.from((body ?? ndoc.documentElement!).getElementsByTagName("a:t"))
        .filter((t) => {
          for (let p = t.parentElement; p; p = p.parentElement)
            if (p.localName === "fld") return false
          return true
        })
        .map((t) => t.textContent ?? "").join("")
      if (texts.trim()) slide.notes = texts
    }
  }

  const tree = doc.getElementsByTagName("p:spTree")[0]
  if (tree) {
    for (const node of Array.from(tree.children)) {
      const el = await readNode(ctx, node)
      if (el) slide.elements.push(el)
      /* a phsrc pic returns null and stashes its bytes — they belong
       * to the placeholder written just before it */
      if (ctx.attachSrc) {
        const prev = slide.elements[slide.elements.length - 1]
        if (prev?.type === "placeholder") prev.src = ctx.attachSrc
        ctx.attachSrc = undefined
      }
    }
  }
  return slide
}

function findRelType(ctx: Ctx, endsWith: string): string | undefined {
  // find the rId of a rel whose type ends with `endsWith` by scanning
  // rels — simpler than re-fetching rels XML types
  for (const [rid] of ctx.rels) {
    const t = ctx.rels.get(rid) ?? ""
    if (t.includes(endsWith)) return t
  }
  return undefined
}

/* ---- per-shape nodes ------------------------------------------------------ */

async function readNode(ctx: Ctx, node: Element): Promise<SlideElement | null> {
  const name = node.localName
  if (name === "sp") return readSp(ctx, node)
  if (name === "pic") return readPic(ctx, node)
  if (name === "cxnSp") return readCxn(ctx, node)
  if (name === "graphicFrame") return readGraphicFrame(ctx, node)
  if (name === "grpSp") {
    // flatten groups: children inherit the group's box transform
    const x = readXfrm(node)
    const els: SlideElement[] = []
    for (const c of Array.from(node.children)) {
      const el = await readNode(ctx, c)
      if (el) els.push(applyGroupXfrm(el, node, x))
    }
    if (els.length === 1) return els[0]
    if (els.length) {
      const bx = Math.min(...els.map((e) => e.left))
      const by = Math.min(...els.map((e) => e.top))
      return {
        id: uid(), type: "placeholder", kind: "group",
        label: `${els.length}-element group`,
        left: bx, top: by,
        width: Math.max(...els.map((e) => e.left + e.width)) - bx,
        height: Math.max(...els.map((e) => e.top + e.height)) - by,
        rotate: 0, name: `group of ${els.length}`,
      }
    }
    return null
  }
  return null
}

interface Xfrm { x: number; y: number; cx: number; cy: number; rot: number; flipH: boolean; flipV: boolean }

function readXfrm(node: Element): Xfrm {
  const spPr = child(node, "spPr") ?? child(node, "grpSpPr") ?? child(node, "xfrm")
  const xfrm = spPr ? child(spPr, "xfrm") ?? (spPr.localName === "xfrm" ? spPr : null) : null
  const xf = xfrm ?? child(node, "xfrm")
  if (!xf) return { x: 0, y: 0, cx: 0, cy: 0, rot: 0, flipH: false, flipV: false }
  const off = child(xf, "off")
  const ext = child(xf, "ext")
  return {
    x: emuToPx(num(off?.getAttribute("x")) ?? 0),
    y: emuToPx(num(off?.getAttribute("y")) ?? 0),
    cx: emuToPx(num(ext?.getAttribute("cx")) ?? 0),
    cy: emuToPx(num(ext?.getAttribute("cy")) ?? 0),
    rot: degFromEmu(num(xf.getAttribute("rot")) ?? 0),
    flipH: xf.getAttribute("flipH") === "1",
    flipV: xf.getAttribute("flipV") === "1",
  }
}

/** grpSp children are positioned in child-space (chOff/chExt) scaled
 *  into the group's ext — apply that affine map. */
function applyGroupXfrm(el: SlideElement, grp: Element, gx: Xfrm): SlideElement {
  const spPr = child(grp, "grpSpPr")
  const xfrm = spPr ? child(spPr, "xfrm") : null
  const chOff = xfrm ? child(xfrm, "chOff") : null
  const chExt = xfrm ? child(xfrm, "chExt") : null
  if (!chOff || !chExt || gx.cx === 0 || gx.cy === 0) return el
  const sx = gx.cx / emuToPx(num(chExt.getAttribute("cx")) ?? 1)
  const sy = gx.cy / emuToPx(num(chExt.getAttribute("cy")) ?? 1)
  const ox = emuToPx(num(chOff.getAttribute("x")) ?? 0)
  const oy = emuToPx(num(chOff.getAttribute("y")) ?? 0)
  return {
    ...el,
    left: gx.x + (el.left - ox) * sx,
    top: gx.y + (el.top - oy) * sy,
    width: el.width * sx,
    height: el.height * sy,
  }
}

function readFill(spPr: Element): Fill | undefined {
  if (child(spPr, "noFill")) return { type: "none" }
  const solid = child(spPr, "solidFill")
  if (solid) {
    const color = ooxmlColor(solid)
    return color ? { type: "solid", color } : undefined
  }
  const grad = child(spPr, "gradFill")
  if (grad) {
    const stops = Array.from(grad.getElementsByTagName("a:gs")).map((gs) => ({
      pos: (num(gs.getAttribute("pos")) ?? 0) / 100000,
      color: ooxmlColor(gs) ?? "#000000",
    }))
    const lin = child(grad, "lin")
    return {
      type: "gradient", gradientType: "linear",
      angle: degFromEmu(num(lin?.getAttribute("ang")) ?? 0),
      stops,
    }
  }
  return undefined
}

function readOutline(spPr: Element): Outline | undefined {
  const ln = child(spPr, "ln")
  if (!ln) return undefined
  if (child(ln, "noFill")) return undefined
  const dash = child(ln, "prstDash")?.getAttribute("val")
  return {
    color: ooxmlColor(ln),
    width: ln.getAttribute("w") ? emuToPx(num(ln.getAttribute("w")) ?? 0) : undefined,
    style: dash === "dash" || dash === "sysDash" ? "dashed"
      : dash === "dot" || dash === "sysDot" ? "dotted" : "solid",
  }
}

/* ---- shared non-visual props (name/hidden/locked/link/marker) -------------- */

interface NvPr {
  name?: string
  hidden?: boolean
  locked?: boolean
  link?: string
  /** attributes of our <a:sorceryEl> marker, if present */
  sl?: Record<string, string>
}

function ridLink(ctx: Ctx, rid: string | null | undefined): string | undefined {
  if (!rid) return undefined
  const t = ctx.rels.get(rid)
  if (!t) return undefined
  if (t.startsWith("http")) return t
  /* internal slide jumps target "slideN.xml" */
  const id = ctx.slideMap.get(resolvePart("ppt/slides/", t))
  return id ? `slide:${id}` : undefined
}

function readSlExt(cn: Element | null): Record<string, string> | undefined {
  const extLst = cn ? byLocal(cn, "extLst") : null
  if (!extLst) return undefined
  for (const ext of Array.from(extLst.children)) {
    if (ext.localName === "ext" && ext.getAttribute("uri") === SL_URI && ext.firstElementChild) {
      const out: Record<string, string> = {}
      for (const a of Array.from(ext.firstElementChild.attributes)) out[a.name] = a.value
      return out
    }
  }
  return undefined
}

function readNvPr(ctx: Ctx, node: Element): NvPr {
  const cn = node.getElementsByTagName("p:cNvPr")[0]
  if (!cn) return {}
  const sl = readSlExt(cn)
  return {
    name: cn.getAttribute("name") ?? undefined,
    hidden: cn.getAttribute("hidden") === "1" || undefined,
    locked: sl?.locked === "1" || undefined,
    link: ridLink(ctx, attr(child(cn, "hlinkClick"), "r:id")),
    sl,
  }
}

/** <a:effectLst><a:outerShdw> → Shadow (color may carry alpha hex8). */
function readShadow(node: Element): Shadow | undefined {
  const sh = byLocal(node, "outerShdw")
  if (!sh) return undefined
  const blur = emuToPx(num(sh.getAttribute("blurRad")) ?? 0)
  const dist = emuToPx(num(sh.getAttribute("dist")) ?? 0)
  const dir = (degFromEmu(num(sh.getAttribute("dir")) ?? 0) * Math.PI) / 180
  const color = ooxmlColor(sh) ?? "#000000"
  const a = alphaOf(sh)
  return {
    offsetX: dist * Math.cos(dir), offsetY: dist * Math.sin(dir), blur,
    color: a != null && a < 1
      ? color + Math.round(a * 255).toString(16).padStart(2, "0")
      : color,
  }
}

function readTextBody(txBody: Element | null, ctx?: Ctx): {
  paragraphs: TextParagraph[]
  defaults: { align?: "left" | "center" | "right" | "justify"; fontSize?: number; color?: string }
  valign?: "top" | "middle" | "bottom"
  autoFit?: boolean
  padding?: number
} {
  const out: TextParagraph[] = []
  const defaults: { align?: "left" | "center" | "right" | "justify"; fontSize?: number; color?: string } = {}
  if (!txBody) return { paragraphs: out, defaults }
  const bodyPr = child(txBody, "bodyPr")
  const valign = bodyPr?.getAttribute("anchor") === "ctr" ? "middle"
    : bodyPr?.getAttribute("anchor") === "b" ? "bottom" : "top"
  const autoFit = !!(bodyPr && (child(bodyPr, "spAutoFit") || child(bodyPr, "normAutofit")))
  const lIns = num(bodyPr?.getAttribute("lIns"))
  const padding = lIns != null ? Math.round(emuToPx(lIns)) : undefined
  for (const p of children(txBody, "p")) {
    const pPr = child(p, "pPr")
    const para: TextParagraph = { runs: [] }
    const algn = pPr?.getAttribute("algn")
    if (algn && ALIGN[algn]) para.align = ALIGN[algn]
    if (pPr && (child(pPr, "buChar") || child(pPr, "buAutoNum") || child(pPr, "buBlip"))) para.bullet = true
    for (const r of children(p, "r")) {
      const t = child(r, "t")?.textContent ?? ""
      const rPr = child(r, "rPr")
      const run: TextRun = { text: t }
      if (rPr) {
        if (rPr.getAttribute("b") === "1") run.bold = true
        if (rPr.getAttribute("i") === "1") run.italic = true
        if (rPr.getAttribute("u") === "sng") run.underline = true
        if (rPr.getAttribute("strike") === "sngStrike") run.strike = true
        const sz = num(rPr.getAttribute("sz"))
        if (sz) run.fontSize = ptFromHundreths(sz)
        run.color = ooxmlColor(child(rPr, "solidFill") ?? rPr)
        const latin = child(rPr, "latin")
        // typeface is attacker-controlled XML — quotes/angles would break
        // out of attribute/selector contexts it lands in downstream
        const typeface = latin?.getAttribute("typeface")
        if (typeface && !/["'<>;{}]/.test(typeface)) run.fontFamily = typeface
        if (ctx) run.link = ridLink(ctx, attr(child(rPr, "hlinkClick"), "r:id"))
      }
      para.runs.push(run)
    }
    // endParaRPr also carries run text? no — but bare <a:fld> / <a:br> need handling
    for (const fld of children(p, "fld")) {
      const t = child(fld, "t")?.textContent ?? ""
      if (t) para.runs.push({ text: t })
    }
    if (para.runs.length === 0) para.runs.push({ text: "" })
    out.push(para)
  }
  const defRPr = child(child(txBody, "lstStyle") ?? txBody, "defRPr")
  if (defRPr) {
    const sz = num(defRPr.getAttribute("sz"))
    if (sz) defaults.fontSize = ptFromHundreths(sz)
    defaults.color = ooxmlColor(child(defRPr, "solidFill") ?? defRPr)
  }
  return { paragraphs: out, defaults, valign, autoFit, padding }
}

/* preset geometries that are LINES, not shapes — our own writer emits
 * <p:sp prst="line">, so without this our exported lines re-import as
 * rectangles */
const LINE_PRST = new Set([
  "line", "straightConnector1",
  "bentConnector2", "bentConnector3", "bentConnector4", "bentConnector5",
  "curvedConnector2", "curvedConnector3", "curvedConnector4", "curvedConnector5",
])

async function readSp(ctx: Ctx, node: Element): Promise<SlideElement> {
  const x = readXfrm(node)
  const spPr = child(node, "spPr")
  const nv = readNvPr(ctx, node)
  const geom = spPr ? child(spPr, "prstGeom") : null
  const prst = geom?.getAttribute("prst") ?? "rect"

  const base = {
    id: uid(), left: x.x, top: x.y,
    width: Math.max(1, x.cx), height: Math.max(1, x.cy),
    rotate: x.rot, flipH: x.flipH || undefined, flipV: x.flipV || undefined,
    name: nv.name, link: nv.link,
    hidden: nv.hidden, locked: nv.locked,
    opacity: spPr ? alphaOf(child(spPr, "solidFill")) : undefined,
  }

  /* our marker restores element kinds OOXML can't express */
  if (nv.sl?.ph)
    return {
      ...base, type: "placeholder",
      kind: (nv.sl.ph as "chart" | "ole" | "group" | "unknown") ?? "unknown",
      label: nv.sl.label ?? "Unsupported content",
    }
  if (nv.sl?.av === "video" || nv.sl?.av === "audio")
    return { ...base, type: nv.sl.av, src: nv.sl.src ?? "" } as SlideElement

  /* line-geometry shapes → LineEl (our writer emits these) */
  if (LINE_PRST.has(prst)) {
    const line = lineEl(x, spPr, prst, {
      name: nv.name, link: nv.link, hidden: nv.hidden, locked: nv.locked,
    })
    if (line) return line
  }

  const txBody = child(node, "txBody")
  const { paragraphs, defaults, valign, autoFit, padding } = readTextBody(txBody ?? null, ctx)
  const hasText = paragraphs.some((p) => p.runs.some((r) => r.text.trim() !== ""))
  const txBox = node.getElementsByTagName("p:cNvSpPr")[0]?.getAttribute("txBox") === "1"
  const shadow = readShadow(spPr ?? node)

  // text-only boxes (no preset geom or explicit txBody-only shapes)
  if (txBox || (prst === "rect" && !spPr) || (geom === null && hasText)) {
    return {
      ...base, type: "text", paragraphs,
      fontSize: defaults.fontSize ?? firstRun(paragraphs)?.fontSize ?? 18,
      fontFamily: firstRun(paragraphs)?.fontFamily,
      color: defaults.color ?? firstRun(paragraphs)?.color,
      align: paragraphs.find((p) => p.align)?.align,
      valign: valign ?? "top", autoFit, padding: padding ?? 4,
      fill: spPr ? readFill(spPr) : undefined,
      outline: spPr ? readOutline(spPr) : undefined,
      shadow,
    }
  }
  return {
    ...base, type: "shape",
    shape: PRST[prst] ?? "rect",
    path: prst in PRST ? undefined : customPath(geom),
    fill: spPr ? readFill(spPr) : undefined,
    outline: spPr ? readOutline(spPr) : undefined,
    paragraphs: hasText ? paragraphs : undefined,
    fontSize: defaults.fontSize ?? firstRun(paragraphs)?.fontSize,
    fontFamily: firstRun(paragraphs)?.fontFamily,
    color: defaults.color ?? firstRun(paragraphs)?.color,
    align: paragraphs.find((p) => p.align)?.align,
    valign: valign ?? "middle", padding: padding ?? 6,
    shadow,
  }
}

function firstRun(paragraphs: TextParagraph[]): TextRun | undefined {
  for (const p of paragraphs) for (const r of p.runs) if (r.text) return r
  return paragraphs[0]?.runs[0]
}

/** shared line-element builder — sp prstGeom "line" AND cxnSp
 *  connectors both land here. xfrm flips put the start at (x1,y1) so
 *  arrowheads stay on the right ends. */
function lineEl(
  x: Xfrm, spPr: Element | null, prst: string,
  base: { name?: string; link?: string; hidden?: boolean; locked?: boolean }
): LineEl | null {
  const ln = spPr ? child(spPr, "ln") : null
  if (!ln) return null // a connector without line props is invisible
  const headEnd = child(ln, "headEnd")?.getAttribute("type")
  const tailEnd = child(ln, "tailEnd")?.getAttribute("type")
  const dash = child(ln, "prstDash")?.getAttribute("val")
  const x1 = x.x, y1 = x.y, x2 = x.x + x.cx, y2 = x.y + x.cy
  return {
    ...base, id: uid(), type: "line",
    x1: x.flipH ? x2 : x1, y1: x.flipV ? y2 : y1,
    x2: x.flipH ? x1 : x2, y2: x.flipV ? y1 : y2,
    points: prst === "line" || prst === "straightConnector1" ? undefined : [],
    left: Math.min(x.x, x.x + x.cx), top: Math.min(x.y, x.y + x.cy),
    width: Math.max(1, Math.abs(x.cx)), height: Math.max(1, Math.abs(x.cy)),
    rotate: x.rot,
    opacity: alphaOf(child(ln, "solidFill")),
    color: ooxmlColor(ln) ?? "#1f1f1f",
    lineWidth: ln.getAttribute("w") ? Math.max(1, emuToPx(num(ln.getAttribute("w")) ?? 0)) : 2,
    style: dash === "dash" ? "dashed" : dash === "dot" ? "dotted" : "solid",
    arrowStart: headEnd === "arrow" || headEnd === "triangle" ? "arrow" : headEnd === "oval" ? "oval" : "none",
    arrowEnd: tailEnd === "arrow" || tailEnd === "triangle" ? "arrow" : tailEnd === "oval" ? "oval" : "none",
  }
}

function customPath(geom: Element | null): string | undefined {
  // custGeom: <a:custGeom><a:pathLst><a:path> — build an approximate
  // path from moveTo/lnTo. Arcs/curves degrade to line joins.
  if (!geom) return undefined
  const cust = geom.localName === "custGeom" ? geom : child(geom, "custGeom")
  if (!cust) return undefined
  const w = num(child(cust, "pathLst")?.getAttribute("w")) ?? 100
  const h = num(child(cust, "pathLst")?.getAttribute("h")) ?? 100
  const p = cust.getElementsByTagName("a:path")[0]
  if (!p) return undefined
  const seg = (n: Element, cmd: string) => {
    const pt = n.getElementsByTagName("a:pt")[0]
    return pt ? `${cmd}${((num(pt.getAttribute("x")) ?? 0) / w * 100).toFixed(1)} ${((num(pt.getAttribute("y")) ?? 0) / h * 100).toFixed(1)}` : ""
  }
  let d = ""
  for (const n of Array.from(p.children)) {
    if (n.localName === "moveTo") d += seg(n, "M")
    else if (n.localName === "lnTo") d += seg(n, "L")
    else if (n.localName === "close") d += "Z"
  }
  return d || undefined
}

async function readPic(ctx: Ctx, node: Element): Promise<SlideElement | null> {
  const x = readXfrm(node)
  const blip = node.getElementsByTagName("a:blip")[0]
  const rid = attr(blip, "r:embed")
  const src = rid ? await mediaUri(ctx, rid) : undefined
  if (!src) return null
  const nv = readNvPr(ctx, node)
  /* thumbnail paired to the placeholder stub just written before it */
  if (nv.sl?.phsrc) { ctx.attachSrc = src; return null }

  const srcRect = byLocal(node, "srcRect")
  const frac = srcRect
    ? {
        l: (num(srcRect.getAttribute("l")) ?? 0) / 100000,
        t: (num(srcRect.getAttribute("t")) ?? 0) / 100000,
        r: (num(srcRect.getAttribute("r")) ?? 0) / 100000,
        b: (num(srcRect.getAttribute("b")) ?? 0) / 100000,
      }
    : undefined
  const hasCrop = frac && (frac.l !== 0 || frac.t !== 0 || frac.r !== 0 || frac.b !== 0)
  const neg = frac && (frac.l < 0 || frac.t < 0 || frac.r < 0 || frac.b < 0)
  /* our marker carries the original sizing+crop verbatim; without it,
   * OOXML semantics apply: negative srcRect = letterbox (contain),
   * positive = crop region stretched into the frame */
  const mkSizing = nv.sl?.sizing
  const mkCrop = nv.sl?.crop?.split(",").map(Number)
  const sizing: "cover" | "contain" | "stretch" =
    mkSizing === "cover" || mkSizing === "contain" || mkSizing === "stretch"
      ? mkSizing
      : neg ? "contain" : "stretch"
  const crop =
    mkCrop?.length === 4 && mkCrop.every(Number.isFinite)
      ? { l: mkCrop[0], t: mkCrop[1], r: mkCrop[2], b: mkCrop[3] }
      : !neg && hasCrop ? frac : undefined
  const alpha = byLocal(blip!, "alphaModFix")
  return {
    id: uid(), type: "image", src, sizing, crop,
    left: x.x, top: x.y, width: Math.max(1, x.cx), height: Math.max(1, x.cy),
    rotate: x.rot, flipH: x.flipH || undefined, flipV: x.flipV || undefined,
    opacity: alpha ? (num(alpha.getAttribute("amt")) ?? 100000) / 100000 : undefined,
    name: nv.name, link: nv.link, hidden: nv.hidden, locked: nv.locked,
  }
}

async function readCxn(ctx: Ctx, node: Element): Promise<SlideElement | null> {
  const x = readXfrm(node)
  const spPr = child(node, "spPr")
  const nv = readNvPr(ctx, node)
  const geom = spPr ? child(spPr, "prstGeom") : null
  const prst = geom?.getAttribute("prst") ?? "line"
  return lineEl(x, spPr, prst, {
    name: nv.name, link: nv.link, hidden: nv.hidden, locked: nv.locked,
  })
}

async function readGraphicFrame(ctx: Ctx, node: Element): Promise<SlideElement | null> {
  const x = readXfrm(node)
  const nv = readNvPr(ctx, node)
  const base = {
    id: uid(), left: x.x, top: x.y,
    width: Math.max(1, x.cx), height: Math.max(1, x.cy), rotate: x.rot,
    name: nv.name, link: nv.link, hidden: nv.hidden, locked: nv.locked,
  }
  // table: <a:tbl>
  const tbl = node.getElementsByTagName("a:tbl")[0]
  if (tbl) {
    const grid = Array.from(tbl.getElementsByTagName("a:gridCol"))
      .map((c) => num(c.getAttribute("w")) ?? 0)
    const gsum = grid.reduce((a, b) => a + b, 0) || 1
    const trs = Array.from(tbl.getElementsByTagName("a:tr"))
    const hsum = trs.reduce((a, tr) => a + (num(tr.getAttribute("h")) ?? 0), 0) || 1
    const rows = trs.map((tr) =>
      Array.from(tr.getElementsByTagName("a:tc")).map((tc) => {
        const { paragraphs } = readTextBody(child(tc, "txBody"), ctx)
        const text = paragraphs.map((p) => p.runs.map((r) => r.text).join("")).join("\n")
        const first = paragraphs[0]?.runs[0]
        return {
          text,
          bold: first?.bold, italic: first?.italic,
          color: first?.color, fontSize: first?.fontSize,
          align: paragraphs[0]?.align,
          fill: ooxmlColor(child(tc, "tcPr") ? child(child(tc, "tcPr")!, "solidFill") : null),
          colspan: num(tc.getAttribute("gridSpan")),
          rowspan: num(tc.getAttribute("rowSpan")),
          covered: tc.getAttribute("hMerge") === "1" || tc.getAttribute("vMerge") === "1" || undefined,
        }
      })
    )
    return {
      ...base, type: "table", rows,
      colWidths: grid.map((g) => g / gsum),
      rowHeights: trs.map((tr) => (num(tr.getAttribute("h")) ?? 0) / hsum),
      border: { color: "#9ca3af", width: 1 },
      fontSize: 14,
    }
  }
  // chart / ole / smartart → placeholder (preserve box, note kind)
  const chart = node.getElementsByTagName("c:chart")[0] ??
    node.getElementsByTagNameNS("*", "chart")[0]
  if (chart) {
    return { ...base, type: "placeholder", kind: "chart", label: "Chart (not editable)" }
  }
  const uri = child(child(node, "graphic") ?? node, "graphicData")?.getAttribute("uri") ?? ""
  if (uri.includes("oleObject") || uri.includes("ole2")) {
    return { ...base, type: "placeholder", kind: "ole", label: "Embedded object" }
  }
  return { ...base, type: "placeholder", kind: "unknown", label: "Unsupported content" }
}
