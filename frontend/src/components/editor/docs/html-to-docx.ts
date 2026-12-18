/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Tiptap-HTML → .docx via the `docx` package (browser-safe — pure JS).
 * Covers what the editor emits: p/h1-6, strong/em/u/strike, styled
 * spans (color/size/font), links, ul/ol, tables, data-URI images,
 * blockquotes, br. Unknown elements flatten into their children. */

import {
  AlignmentType, Document, ExternalHyperlink, HeadingLevel, ImageRun,
  Packer, PageBreak, Paragraph, Table, TableCell, TableRow, TextRun,
  WidthType,
} from "docx"

type HeadingT = (typeof HeadingLevel)[keyof typeof HeadingLevel]

type Inline = TextRun | ExternalHyperlink | ImageRun

interface Flags {
  bold?: boolean; italics?: boolean; underline?: object
  strike?: boolean; color?: string; size?: number; font?: string
}

const HEADINGS: Record<string, HeadingT> = {
  h1: HeadingLevel.HEADING_1, h2: HeadingLevel.HEADING_2,
  h3: HeadingLevel.HEADING_3, h4: HeadingLevel.HEADING_4,
  h5: HeadingLevel.HEADING_5, h6: HeadingLevel.HEADING_6,
}
const NUM_REF = "ol"

function b64Bytes(uri: string): Uint8Array | null {
  const i = uri.indexOf(",")
  if (i < 0) return null
  const bin = atob(uri.slice(i + 1))
  const out = new Uint8Array(bin.length)
  for (let k = 0; k < bin.length; k++) out[k] = bin.charCodeAt(k)
  return out
}

/** `docx` only accepts 6-digit hex — el.style.color arrives as
 * "red"/"rgb(r,g,b)"/"#rgb". Canvas fillStyle normalizes everything
 * (names, rgb, 3-digit) → #rrggbb; fall back to dropping the color. */
function normalizeColor(v: string): string | undefined {
  if (!v) return undefined
  if (/^#[0-9a-fA-F]{6}$/.test(v)) return v
  try {
    const ctx = document.createElement("canvas").getContext("2d")
    if (!ctx) return undefined
    ctx.fillStyle = v
    const hex = ctx.fillStyle
    return /^#[0-9a-fA-F]{6}$/.test(hex) ? hex : undefined
  } catch {
    return undefined
  }
}

function styleFlags(el: HTMLElement, f: Flags): Flags {
  const out = { ...f }
  if (el.style.fontWeight === "bold" || Number(el.style.fontWeight) >= 600)
    out.bold = true
  if (el.style.fontStyle === "italic") out.italics = true
  if (el.style.textDecoration.includes("underline")) out.underline = {}
  if (el.style.textDecoration.includes("line-through")) out.strike = true
  const c = normalizeColor(el.style.color)
  if (c) out.color = c
  if (el.style.fontSize) {
    const pt = parseFloat(el.style.fontSize) *
      (el.style.fontSize.endsWith("px") ? 0.75 : 1)
    if (pt > 0) out.size = Math.round(pt * 2) // docx uses half-points
  }
  if (el.style.fontFamily)
    out.font = el.style.fontFamily.replace(/^["']|["']$/g, "")
  return out
}

function walkInline(n: Node, f: Flags): Inline[] {
  if (n.nodeType === Node.TEXT_NODE)
    return [new TextRun({ text: n.textContent ?? "", ...f })]
  if (!(n instanceof HTMLElement)) return []
  const tag = n.tagName.toLowerCase()
  if (tag === "br") return [new TextRun({ break: 1 })]
  if (tag === "img") {
    const src = n.getAttribute("src") ?? ""
    if (!src.startsWith("data:")) return [] // external images: skip
    const mime = /^data:image\/(\w+)/.exec(src)?.[1]?.toLowerCase()
    const type = mime === "jpeg" ? "jpg" : mime
    if (type !== "jpg" && type !== "png" && type !== "gif" && type !== "bmp")
      return [] // docx only embeds raster formats
    const data = b64Bytes(src)
    if (!data) return []
    const w = n.getAttribute("width")
    const h = n.getAttribute("height")
    const dims = w && h
      ? { width: Number(w), height: Number(h) }
      : { width: 480, height: 320 }
    return [new ImageRun({ type, data, transformation: dims })]
  }
  const nf = styleFlags(n, f)
  if (tag === "b" || tag === "strong") nf.bold = true
  if (tag === "i" || tag === "em") nf.italics = true
  if (tag === "u") nf.underline = {}
  if (tag === "s" || tag === "strike" || tag === "del") nf.strike = true
  const kids = [...n.childNodes].flatMap((c) => walkInline(c, nf))
  if (tag === "a") {
    const href = n.getAttribute("href") ?? ""
    if (href.startsWith("http"))
      return [new ExternalHyperlink({ link: href, children: kids.filter(
        (k): k is TextRun => k instanceof TextRun) })]
  }
  return kids
}

function listItems(el: HTMLElement, numbered: boolean, level: number): Paragraph[] {
  const out: Paragraph[] = []
  for (const li of Array.from(el.children)) {
    if (li.tagName.toLowerCase() !== "li") continue
    const own = [...li.childNodes].filter(
      (c) => !(c instanceof HTMLElement &&
        (c.tagName === "UL" || c.tagName === "OL")))
    const span = document.createElement("span")
    own.forEach((c) => span.appendChild(c.cloneNode(true)))
    out.push(new Paragraph({
      children: [...span.childNodes].flatMap((c) => walkInline(c, {})),
      ...(numbered
        ? { numbering: { reference: NUM_REF, level } }
        : { bullet: { level } }),
    }))
    for (const sub of Array.from(li.children)) {
      const t = sub.tagName.toLowerCase()
      if (t === "ul") out.push(...listItems(sub as HTMLElement, false, level + 1))
      if (t === "ol") out.push(...listItems(sub as HTMLElement, true, level + 1))
    }
  }
  return out
}

function tableOf(el: HTMLElement): Table {
  const rows = [...el.querySelectorAll(":scope tr")].map(
    (tr) => new TableRow({
      children: [...tr.children].map(
        (td) => new TableCell({
          width: { size: 100 / Math.max(1, tr.children.length), type: WidthType.PERCENTAGE },
          children: [...td.childNodes].flatMap(blockOf).length
            ? [...td.childNodes].flatMap(blockOf)
            : [new Paragraph({})],
        })
      ),
    })
  )
  return new Table({ rows, width: { size: 100, type: WidthType.PERCENTAGE } })
}

function blockOf(n: Node): Array<Paragraph | Table> {
  if (n.nodeType === Node.TEXT_NODE) {
    const t = (n.textContent ?? "").trim()
    return t ? [new Paragraph({ children: [new TextRun(t)] })] : []
  }
  if (!(n instanceof HTMLElement)) return []
  const tag = n.tagName.toLowerCase()
  /* explicit page breaks — the PageBreak node renders a data-attr hr */
  if (tag === "hr" && n.dataset?.pagebreak === "")
    return [new Paragraph({ children: [new PageBreak()] })]
  if (tag === "table") return [tableOf(n)]
  if (tag === "ul") return listItems(n, false, 0)
  if (tag === "ol") return listItems(n, true, 0)
  const kids = [...n.childNodes].flatMap((c) => walkInline(c, {}))
  if (HEADINGS[tag])
    return [new Paragraph({ children: kids, heading: HEADINGS[tag] })]
  if (tag === "blockquote")
    return [new Paragraph({ children: kids, indent: { left: 720 } })]
  if (tag === "hr")
    return [new Paragraph({
      border: { bottom: { color: "auto", space: 1, style: "single", size: 6 } },
    })]
  if (tag === "pre")
    return [new Paragraph({
      children: [new TextRun({ text: n.textContent ?? "", font: "Courier New" })],
    })]
  if (tag === "div" || tag === "section" || tag === "article")
    return [...n.childNodes].flatMap(blockOf)
  return [new Paragraph({ children: kids })]
}

/** editor HTML → real .docx Blob (Word/LibreOffice/Google Docs open it) */
export async function htmlToDocxBlob(html: string): Promise<Blob> {
  const dom = new DOMParser().parseFromString(`<div>${html}</div>`, "text/html")
  const root = dom.body.firstElementChild as HTMLElement | null
  const children = root ? [...root.childNodes].flatMap(blockOf) : []
  const doc = new Document({
    numbering: {
      config: [{
        reference: NUM_REF,
        levels: Array.from({ length: 9 }, (_, level) => ({
          level, format: "decimal" as const, text: `%${level + 1}.`,
          alignment: AlignmentType.START,
          style: { paragraph: { indent: { left: 720 * (level + 1), hanging: 360 } } },
        })),
      }],
    },
    sections: [{ children: children.length ? children : [new Paragraph({})] }],
  })
  return Packer.toBlob(doc)
}
