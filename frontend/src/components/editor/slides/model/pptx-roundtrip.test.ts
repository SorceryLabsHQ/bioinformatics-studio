/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment jsdom
import { describe, expect, it } from "vitest"
import { writePptx } from "./pptx-write"
import { readPptx } from "./pptx-read"
import type {
  DeckDoc, ImageEl, LineEl, PlaceholderEl, ShapeEl, TableEl,
  TextEl, VideoEl,
} from "./types"
import { uid } from "./ops"

/* write → read round trip: every model fact that survives OOXML (plus
 * our cNvPr marker for the rest) must come back. The 1x1 red PNG has
 * real header bytes so dimension sniffing exercises the srcRect math. */
const PNG_1x1 =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
/* 4x1 wide PNG (only dims matter) */
const PNG_4x1 =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAQAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="

const base = {
  id: uid(), left: 100, top: 100, width: 200, height: 100, rotate: 0,
}

function deck(): DeckDoc {
  return {
    v: 1,
    size: { w: 1280, h: 720 },
    slides: [
      {
        id: "s1",
        background: {
          type: "gradient", gradientType: "linear", angle: 90,
          stops: [
            { pos: 0, color: "#ff0000" },
            { pos: 1, color: "#0000ff" },
          ],
        },
        notes: "speaker notes",
        elements: [
          { ...base, type: "image", src: PNG_4x1, sizing: "contain", name: "img-fit" },
          { ...base, type: "image", src: PNG_1x1, sizing: "cover", left: 400 },
          {
            ...base, type: "image", src: PNG_1x1, sizing: "stretch", left: 700,
            crop: { l: 0.1, t: 0.2, r: 0.1, b: 0.2 },
          },
          {
            ...base, type: "text", top: 300, hidden: true, locked: true,
            paragraphs: [{ runs: [{ text: "hello", bold: true, link: "https://x.dev" }] }],
            fontSize: 24, color: "#111111", align: "left", valign: "top",
            padding: 8, name: "tb",
          },
          {
            ...base, type: "line", top: 400,
            /* direction-reversed: start at bottom-right — the old writer
             * lost arrow ends here */
            x1: 300, y1: 500, x2: 100, y2: 400,
            color: "#ff0000", lineWidth: 3, arrowStart: "oval", arrowEnd: "arrow",
          } as LineEl,
          {
            ...base, type: "table", top: 520, width: 300, height: 90,
            rows: [
              [{ text: "a", colspan: 2 }, { text: "", covered: true }, { text: "b" }],
              [{ text: "c" }, { text: "d" }, { text: "e" }],
            ],
            colWidths: [1 / 3, 1 / 3, 1 / 3], rowHeights: [0.5, 0.5],
            fontSize: 12,
          } as TableEl,
          {
            ...base, type: "placeholder", kind: "chart", label: "Chart (not editable)",
            left: 500, top: 400, src: PNG_1x1,
          } as PlaceholderEl,
          {
            ...base, type: "video", left: 800, top: 400, src: "movie.mp4",
          } as VideoEl,
          {
            ...base, type: "shape", shape: "ellipse", left: 800,
            fill: { type: "solid", color: "#00ff00" },
            outline: { color: "#003300", width: 2 },
          } as ShapeEl,
        ],
      },
      {
        id: "s2",
        elements: [
          {
            ...base, type: "text",
            paragraphs: [{ runs: [{ text: "jump", link: "slide:s1" }] }],
          },
        ],
      },
    ],
  }
}

describe("pptx write→read round trip", () => {
  it("preserves image sizing (fit/fill/stretch) and crop", async () => {
    const d = await readPptx(await writePptx(deck()))
    const els = d.slides[0].elements as ImageEl[]
    expect(els[0].sizing).toBe("contain")
    expect(els[1].sizing).toBe("cover")
    expect(els[2].sizing).toBe("stretch")
    expect(els[2].crop).toEqual({ l: 0.1, t: 0.2, r: 0.1, b: 0.2 })
    expect(els[0].name).toBe("img-fit")
  })

  it("preserves hidden/locked and text-box type", async () => {
    const d = await readPptx(await writePptx(deck()))
    const t = d.slides[0].elements[3] as TextEl
    expect(t.type).toBe("text")
    expect(t.hidden).toBe(true)
    expect(t.locked).toBe(true)
    expect(t.padding).toBe(8)
    expect(t.paragraphs[0].runs[0].text).toBe("hello")
    expect(t.paragraphs[0].runs[0].bold).toBe(true)
    expect(t.paragraphs[0].runs[0].link).toBe("https://x.dev")
  })

  it("preserves line direction and arrowheads", async () => {
    const d = await readPptx(await writePptx(deck()))
    const l = d.slides[0].elements[4] as LineEl
    expect(l.type).toBe("line")
    expect([l.x1, l.y1, l.x2, l.y2]).toEqual([300, 500, 100, 400])
    expect(l.arrowStart).toBe("oval")
    expect(l.arrowEnd).toBe("arrow")
    expect(l.color).toBe("#ff0000")
  })

  it("preserves merged table cells (covered cells stay covered)", async () => {
    const d = await readPptx(await writePptx(deck()))
    const t = d.slides[0].elements[5] as TableEl
    expect(t.type).toBe("table")
    expect(t.rows).toHaveLength(2)
    expect(t.rows[0][0].colspan).toBe(2)
    expect(t.rows[0].some((c) => c.covered)).toBe(true)
    expect(t.rows[1].map((c) => c.text)).toEqual(["c", "d", "e"])
  })

  it("preserves placeholder and media element kinds", async () => {
    const d = await readPptx(await writePptx(deck()))
    const ph = d.slides[0].elements[6] as PlaceholderEl
    expect(ph.type).toBe("placeholder")
    expect(ph.kind).toBe("chart")
    expect(ph.label).toBe("Chart (not editable)")
    expect(ph.src).toMatch(/^data:/)
    const v = d.slides[0].elements[7] as VideoEl
    expect(v.type).toBe("video")
    expect(v.src).toBe("movie.mp4")
  })

  it("preserves gradient slide background and notes", async () => {
    const d = await readPptx(await writePptx(deck()))
    const bg = d.slides[0].background
    expect(bg?.type).toBe("gradient")
    if (bg?.type === "gradient") {
      expect(bg.stops[0].color).toBe("#ff0000")
      expect(bg.stops[1].color).toBe("#0000ff")
    }
    expect(d.slides[0].notes).toBe("speaker notes")
  })

  it("resolves internal slide links", async () => {
    const d = await readPptx(await writePptx(deck()))
    const t = d.slides[1].elements[0] as TextEl
    expect(t.paragraphs[0].runs[0].link).toBe(`slide:${d.slides[0].id}`)
  })

  it("emits srcRect for cover/contain sized images", async () => {
    const JSZip = (await import("jszip")).default
    const buf = await writePptx(deck())
    const zip = await JSZip.loadAsync(buf)
    const xml = await zip.file("ppt/slides/slide1.xml")!.async("text")
    /* contain on a 4x1 image in a 2:1 box → fit by width → negative t/b
     * pad; cover on a 1x1 image in a 2:1 box → positive t/b crop */
    const rects = [...xml.matchAll(/<a:srcRect\b[^>]*>/g)].map((m) => m[0])
    expect(rects.length).toBeGreaterThanOrEqual(3)
    expect(rects[0]).toMatch(/t="-/)
    expect(rects[1]).toMatch(/t="\d+/)
  })
})
