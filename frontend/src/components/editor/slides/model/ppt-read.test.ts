/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
import { describe, expect, it } from "vitest"
import * as CFB from "cfb"
import { readPpt } from "./ppt-read"
import type { ImageEl, ShapeEl, TextEl } from "./types"

/* Build a minimal .ppt binary: a CFB container whose "PowerPoint
 * Document" stream carries a DocumentAtom + Slide containers with an
 * Escher drawing tree. Record format: [verInst u16][type u16][len u32][body]. */

const b32 = (v: number): Uint8Array => {
  const b = new Uint8Array(4)
  new DataView(b.buffer).setUint32(0, v, true)
  return b
}
const cat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let o = 0
  for (const p of parts) { out.set(p, o); o += p.length }
  return out
}
const rec = (type: number, inst: number, ver: number, body: Uint8Array): Uint8Array => {
  const h = new Uint8Array(8)
  const dv = new DataView(h.buffer)
  dv.setUint16(0, (inst << 4) | ver, true)
  dv.setUint16(2, type, true)
  dv.setUint32(4, body.length, true)
  return cat(h, body)
}
const atom = (type: number, inst: number, ...parts: Uint8Array[]) =>
  rec(type, inst, 0, cat(...parts))
const box = (type: number, ...kids: Uint8Array[]) =>
  rec(type, 0, 0xf, cat(...kids))

const utf16 = (s: string): Uint8Array => {
  const b = new Uint8Array(s.length * 2)
  for (let i = 0; i < s.length; i++) { b[i * 2] = s.charCodeAt(i) & 0xff; b[i * 2 + 1] = s.charCodeAt(i) >> 8 }
  return b
}
const opt = (pid: number, v: number): Uint8Array => {
  const b = new Uint8Array(6)
  const dv = new DataView(b.buffer)
  dv.setUint16(0, pid, true); dv.setUint32(2, v, true)
  return b
}

const DOC = 0x03e8, DOC_ATOM = 0x03e9, SLIDE = 0x03ee, SLWT = 0x0ff0,
  SLIDE_PERSIST = 0x03f3, TEXT_HEADER = 0x0f9f, TEXT_CHARS = 0x0fa0,
  PPDRAW = 0x040c,
  DG_CONT = 0xf002, SPGR_CONT = 0xf003, SP_CONT = 0xf004, SPGR = 0xf009,
  SP = 0xf00a, OPT = 0xf00b, TEXTBOX = 0xf00d, CLIENT_ANCHOR = 0xf010

/** rect shape: 200x100px at (96,96), red fill, black outline, text. */
const shapeSp = box(SP_CONT,
  atom(SP, 1, b32(2), b32(0x200)),                    // spid=2, fHaveAnchor
  atom(OPT, 0, opt(0x0181, 0x0000ff), opt(0x01c0, 0)), // fill red, line black
  atom(CLIENT_ANCHOR, 0, b32(576), b32(576), b32(576 + 1200), b32(576 + 600)),
  box(TEXTBOX,
    atom(TEXT_HEADER, 1, new Uint8Array(4)),
    atom(TEXT_CHARS, 0, utf16("Hello\rWorld"))),
)

const textSp = box(SP_CONT,
  atom(SP, 24, b32(3), b32(0x200)),                   // spType 24 = textSimple
  atom(CLIENT_ANCHOR, 0, b32(96), b32(96), b32(96 + 2400), b32(96 + 960)),
  box(TEXTBOX,
    atom(TEXT_HEADER, 0, new Uint8Array(4)),
    atom(TEXT_CHARS, 0, utf16("Title text"))),
)

const picShapeSp = box(SP_CONT,
  atom(SP, 75, b32(4), b32(0x200)),                    // spType 75 = picture frame
  atom(OPT, 0, opt(0x0104, 1)),                        // pib = 1
  atom(CLIENT_ANCHOR, 0, b32(0), b32(0), b32(2400), b32(1200)),
)

const patriarch = box(SP_CONT, atom(SP, 0, b32(1), b32(0x05))) // fGroup|fPatriarch
const spgrBody = (kids: Uint8Array[]) =>
  cat(atom(SPGR, 0, cat(b32(0), b32(0), b32(7680), b32(4320))), patriarch, ...kids)

const slideRec = (shapes: Uint8Array[]) =>
  box(SLIDE, box(PPDRAW, box(DG_CONT, box(SPGR_CONT, spgrBody(shapes)))))

const docStream = (slides: Uint8Array[], extras: Uint8Array[] = []) =>
  box(DOC,
    atom(DOC_ATOM, 0, cat(b32(960), b32(540))), // 960x540 pt → 1280x720 px
    ...slides, ...extras)

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
const picStream = cat(rec(0xf01e, 1, 0, cat(new Uint8Array(17), PNG)))

const toPpt = (streams: Record<string, Uint8Array>): ArrayBuffer => {
  const cfb = CFB.utils.cfb_new()
  for (const [name, data] of Object.entries(streams))
    CFB.utils.cfb_add(cfb, name, data)
  const out = CFB.write(cfb, { type: "array" }) as Uint8Array
  return out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength) as ArrayBuffer
}

describe("readPpt", () => {
  it("parses slide size, shapes, positions, fill and text", () => {
    const deck = readPpt(toPpt({
      "PowerPoint Document": docStream([slideRec([shapeSp]), slideRec([textSp])]),
    }))
    expect(deck.size).toEqual({ w: 1280, h: 720 })
    expect(deck.slides).toHaveLength(2)

    const sh = deck.slides[0].elements[0] as ShapeEl
    expect(sh.type).toBe("shape")
    expect(sh.shape).toBe("rect")
    expect(sh.left).toBeCloseTo(96)
    expect(sh.top).toBeCloseTo(96)
    expect(sh.width).toBeCloseTo(200)
    expect(sh.height).toBeCloseTo(100)
    expect(sh.fill).toEqual({ type: "solid", color: "#ff0000" })
    expect(sh.outline?.color).toBe("#000000")
    expect(sh.paragraphs?.map((p) => p.runs[0].text)).toEqual(["Hello", "World"])

    const tx = deck.slides[1].elements[0] as TextEl
    expect(tx.type).toBe("text")
    expect(tx.paragraphs[0].runs[0].text).toBe("Title text")
    expect(tx.fontSize).toBe(32) // title kind
  })

  it("links pictures from the Pictures stream via pib", () => {
    const deck = readPpt(toPpt({
      "PowerPoint Document": docStream([slideRec([picShapeSp])]),
      "Pictures": picStream,
    }))
    const img = deck.slides[0].elements[0] as ImageEl
    expect(img.type).toBe("image")
    expect(img.src.startsWith("data:image/png;base64,")).toBe(true)
    expect(img.width).toBeCloseTo(400)
  })

  it("falls back to SlideListWithText when no slide drawings exist", () => {
    const slwt = box(SLWT,
      atom(SLIDE_PERSIST, 0, new Uint8Array(20)),
      atom(TEXT_HEADER, 1, new Uint8Array(4)),
      atom(TEXT_CHARS, 0, utf16("fallback body")),
    )
    const deck = readPpt(toPpt({ "PowerPoint Document": docStream([], [slwt]) }))
    expect(deck.slides).toHaveLength(1)
    const tx = deck.slides[0].elements[0] as TextEl
    expect(tx.paragraphs[0].runs[0].text).toBe("fallback body")
  })

  it("throws on non-PowerPoint OLE files", () => {
    expect(() => readPpt(toPpt({ "PowerPoint Document": new Uint8Array(16) }))).toThrow()
    expect(() => readPpt(new ArrayBuffer(64))).toThrow()
  })
})
