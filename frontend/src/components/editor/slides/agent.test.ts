/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
import { describe, expect, it } from "vitest"
import {
  slidesAgentCall, slidesAgentState, normalizeArgs,
  type SlidesAgentDeps,
} from "./agent"
import { canonical } from "./model/ops"
import type { DeckDoc, SlideElement, TableEl, TextEl } from "./model/types"
import type { SlidesDoc } from "./store"

/* ── fakes ── */

function mkDeck(): DeckDoc {
  return {
    v: 1,
    size: { w: 1280, h: 720 },
    slides: [
      { id: "s1", elements: [] },
      { id: "s2", elements: [] },
    ],
  }
}

function mkDeps(deck: DeckDoc) {
  const doc: SlidesDoc = {
    deck, savedJson: canonical(deck), history: [canonical(deck)],
    hIdx: 0, slideId: "s1", elIds: [], zoom: 0,
  }
  const calls = {
    mutate: 0, select: [] as unknown[][], selectEls: [] as string[][],
    editing: [] as (string | undefined)[], zoom: [] as number[],
    present: [] as unknown[][], undo: 0, redo: 0,
  }
  const deps: SlidesAgentDeps = {
    meta: () => ({ path: "decks/demo.pptx", title: "demo", ws: "w1" }),
    doc: () => doc,
    mutate: (fn) => { calls.mutate++; doc.deck = fn(doc.deck) },
    select: (slideId, elIds) => {
      doc.slideId = slideId
      doc.elIds = elIds ?? []
      calls.select.push([slideId, elIds])
    },
    selectEls: (elIds) => { doc.elIds = elIds; calls.selectEls.push(elIds) },
    setEditing: (elId) => { doc.editingElId = elId; calls.editing.push(elId) },
    setZoom: (z) => { doc.zoom = z; calls.zoom.push(z) },
    setPresenting: (on, idx) => {
      doc.presenting = on
      doc.presentIdx = idx
      calls.present.push([on, idx])
    },
    undo: () => calls.undo++,
    redo: () => calls.redo++,
  }
  return { deps, doc, calls }
}

const call = (deps: SlidesAgentDeps, op: string, args: Record<string, unknown> = {}) =>
  slidesAgentCall(deps, op, args)

const els = (doc: SlidesDoc, slide = 0) => doc.deck.slides[slide].elements

/* ── state ── */

describe("slidesAgentState", () => {
  it("reports the deck outline + op vocabulary", () => {
    const { deps } = mkDeps(mkDeck())
    const st = slidesAgentState(deps)
    expect(st.kind).toBe("slides")
    expect(st.ready).toBe(true)
    expect(st.slide_count).toBe(2)
    expect(st.current_slide).toBe(0)
    expect((st.slides as unknown[]).length).toBe(2)
    expect((st.ops as string[]).length).toBeGreaterThan(20)
    expect(st.read_ops).toEqual(
      ["describe", "slide", "element", "find", "snapshot"])
    expect((st.shapes as string[])).toContain("chevron")
    expect((st.table_themes as string[])).toContain("indigo")
  })

  it("reports unmounted decks as not ready", () => {
    const { deps } = mkDeps(mkDeck())
    deps.doc = () => undefined
    const st = slidesAgentState(deps)
    expect(st.ready).toBe(false)
    expect(st.ops).toBeTruthy() // vocabulary still advertised
  })
})

/* ── reads ── */

describe("read ops", () => {
  it("describe outlines slides with text previews", async () => {
    const { deps } = mkDeps(mkDeck())
    await call(deps, "add_text", { text: "Quarterly results", variant: "title" })
    const r = await call(deps, "describe") as Record<string, any>
    expect(r.slide_count).toBe(2)
    expect(r.outline[0].texts).toContain("Quarterly results")
    expect(r.dirty).toBe(true)
  })

  it("slide lists element geometry; element returns full JSON", async () => {
    const { deps, doc } = mkDeps(mkDeck())
    const { id } = await call(deps, "add_shape", {
      shape: "chevron", x: 10, y: 20, w: 100, h: 50, name: "flow-1",
    }) as Record<string, any>
    const sl = await call(deps, "slide", { slide: 0 }) as Record<string, any>
    expect(sl.elements[0]).toMatchObject({
      index: 0, type: "shape", name: "flow-1",
      box: { x: 10, y: 20, w: 100, h: 50 },
    })
    const det = await call(deps, "element", { el: id }) as Record<string, any>
    expect(det.element.shape).toBe("chevron")
    expect(det.element.fill.color).toBe("#4f8ff7")
    // element resolved by name too
    const byName = await call(deps, "element", { el: "flow-1" }) as Record<string, any>
    expect(byName.element.id).toBe(id)
    void doc
  })

  it("truncates data: URIs in element detail", async () => {
    const { deps } = mkDeps(mkDeck())
    const big = "data:image/png;base64," + "A".repeat(300000)
    const { id } = await call(deps, "add_image", { src: big }) as Record<string, any>
    const det = await call(deps, "element", { el: id }) as Record<string, any>
    expect(String(det.element.src)).toMatch(/^data:image\/png \(\d+ KB\)$/)
  })
})

/* ── create ── */

describe("create ops", () => {
  it("add_text builds styled paragraphs from plain text", async () => {
    const { deps, doc } = mkDeps(mkDeck())
    const r = await call(deps, "add_text", {
      text: "Line one\nLine two", variant: "header", color: "#123456",
      align: "center", x: 0, y: 0,
    }) as Record<string, any>
    const el = els(doc)[0] as TextEl
    expect(el.type).toBe("text")
    expect(el.paragraphs).toHaveLength(2)
    expect(el.paragraphs[0].runs[0].bold).toBe(true)
    expect(el.fontSize).toBe(28)
    expect(el.color).toBe("#123456")
    expect(el.align).toBe("center")
    expect(r.id).toBe(el.id)
  })

  it("add_table takes data + theme in one shot", async () => {
    const { deps, doc } = mkDeps(mkDeck())
    const r = await call(deps, "add_table", {
      data: [["Name", "Value"], ["alpha", "1"], ["beta", "2"]],
      theme: "emerald", x: 40, y: 40,
    }) as Record<string, any>
    const t = els(doc)[0] as TableEl
    expect(t.rows).toHaveLength(3)
    expect(t.colWidths).toHaveLength(2)
    expect(t.rows[1][0].text).toBe("alpha")
    expect(t.rows[0][0].fill).toBe("#059669") // emerald header
    expect(t.rows[0][0].color).toBe("#ffffff")
    expect(r.rows).toBe(3)
    expect(r.cols).toBe(2)
  })

  it("add_image carries sizing + crop through to the model", async () => {
    const { deps, doc } = mkDeps(mkDeck())
    await call(deps, "add_image", {
      src: "data:image/png;base64,xyz", sizing: "contain",
      crop: { l: 0.1, t: 0, r: 0.1, b: 0 },
    })
    const img = els(doc)[0] as SlideElement & { sizing: string; crop: { l: number } }
    expect(img.sizing).toBe("contain")
    expect(img.crop.l).toBeCloseTo(0.1)
  })

  it("rejects bad enums with did-you-mean", async () => {
    const { deps } = mkDeps(mkDeck())
    await expect(call(deps, "add_shape", { shape: "chevro" }))
      .rejects.toThrow(/did you mean "chevron"/)
    await expect(call(deps, "add_text", { variant: "huge" }))
      .rejects.toThrow(/variant/)
    await expect(call(deps, "add_table", { theme: "nope" }))
      .rejects.toThrow(/theme/)
  })
})

/* ── edit ── */

describe("edit ops", () => {
  it("set patches inspector fields and rejects foreign ones", async () => {
    const { deps, doc } = mkDeps(mkDeck())
    const { id } = await call(deps, "add_shape", { shape: "rect" }) as Record<string, any>
    await call(deps, "set", {
      el: id, fill: "#ff0000", rotate: 45, hidden: true,
      outline: { color: "#00ff00", width: 2, style: "dashed" },
      name: "hero",
    })
    const el = els(doc)[0] as SlideElement & { fill: { color: string }; outline: { style: string } }
    expect(el.fill.color).toBe("#ff0000")
    expect(el.rotate).toBe(45)
    expect(el.hidden).toBe(true)
    expect(el.outline.style).toBe("dashed")
    expect(el.name).toBe("hero")
    await expect(call(deps, "set", { el: id, sizing: "cover" }))
      .rejects.toThrow(/can't set "sizing" on a shape/)
  })

  it("set resolves slide:N links to slide ids", async () => {
    const { deps, doc } = mkDeps(mkDeck())
    const { id } = await call(deps, "add_text", { text: "next" }) as Record<string, any>
    await call(deps, "set", { el: id, link: "slide:1" })
    expect(els(doc)[0].link).toBe("slide:s2")
  })

  it("set falls back to a single-element selection", async () => {
    const { deps, doc } = mkDeps(mkDeck())
    const { id } = await call(deps, "add_text", { text: "hi" }) as Record<string, any>
    // add_text selects the new element — set without {el} targets it
    expect(doc.elIds).toEqual([id])
    await call(deps, "set", { opacity: 0.5 })
    expect(els(doc)[0].opacity).toBe(0.5)
  })

  it("move/resize/reorder/align/distribute mutate geometry", async () => {
    const { deps, doc } = mkDeps(mkDeck())
    const a = await call(deps, "add_shape", { shape: "rect", x: 0, y: 0, w: 100, h: 100 }) as Record<string, any>
    const b = await call(deps, "add_shape", { shape: "rect", x: 400, y: 0, w: 100, h: 100 }) as Record<string, any>
    await call(deps, "move", { el: a.id, dx: 10, dy: 5 })
    expect(els(doc)[0].left).toBe(10)
    await call(deps, "move", { el: a.id, center: true })
    expect(els(doc)[0].left).toBe((1280 - 100) / 2)
    await call(deps, "resize", { el: a.id, w: 200 })
    expect(els(doc)[0].width).toBe(200)
    await call(deps, "reorder", { el: a.id, to: "front" })
    expect(els(doc)[1].id).toBe(a.id)
    await call(deps, "align", { els: [a.id, b.id], to: "top" })
    expect(els(doc)[0].top).toBe(els(doc)[1].top)
    await call(deps, "delete", { el: b.id })
    expect(els(doc)).toHaveLength(1)
  })

  it("table op routes to tableEdit", async () => {
    const { deps, doc } = mkDeps(mkDeck())
    const { id } = await call(deps, "add_table", {
      data: [["h1", "h2"], ["a", "b"]],
    }) as Record<string, any>
    await call(deps, "table", { el: id, op: "set_cell", r: 1, c: 0, text: "ALPHA" })
    let t = els(doc)[0] as TableEl
    expect(t.rows[1][0].text).toBe("ALPHA")
    await call(deps, "table", { el: id, op: "ins_row", at: 2 })
    t = els(doc)[0] as TableEl
    expect(t.rows).toHaveLength(3)
    await call(deps, "table", { el: id, op: "theme", theme: "rose" })
    t = els(doc)[0] as TableEl
    expect(t.rows[0][0].fill).toBe("#e11d48")
    await expect(call(deps, "table", { el: id, op: "explode" }))
      .rejects.toThrow(/table needs {op:/)
  })

  it("set_bg and set_notes write slide-level data", async () => {
    const { deps, doc } = mkDeps(mkDeck())
    await call(deps, "set_bg", {
      slide: 1,
      gradient: { stops: [{ pos: 0, color: "#000" }, { pos: 1, color: "#fff" }] },
    })
    expect(doc.deck.slides[1].background).toMatchObject({
      type: "gradient", gradientType: "linear",
    })
    await call(deps, "set_notes", { slide: 1, text: "talk track" })
    expect(doc.deck.slides[1].notes).toBe("talk track")
    await call(deps, "set_bg", { slide: 1, clear: true })
    expect(doc.deck.slides[1].background).toBeUndefined()
  })

  it("slide ops add/duplicate/move/delete", async () => {
    const { deps, doc } = mkDeps(mkDeck())
    const { id } = await call(deps, "add_slide", { after: 0 }) as Record<string, any>
    expect(doc.deck.slides).toHaveLength(3)
    expect(doc.deck.slides[1].id).toBe(id)
    const { id: dup } = await call(deps, "duplicate_slide", { slide: 0 }) as Record<string, any>
    expect(doc.deck.slides).toHaveLength(4)
    expect(doc.deck.slides[1].id).toBe(dup)
    await call(deps, "move_slide", { slide: 3, to: 0 })
    expect(doc.deck.slides[0].id).toBe("s2")
    await call(deps, "delete_slide", { slide: 0 })
    expect(doc.deck.slides).toHaveLength(3)
    // last-slide safety: deleting the final slide clears it instead
    // of producing an empty deck
    await call(deps, "delete_slide", { slide: 0 })
    await call(deps, "delete_slide", { slide: 0 })
    expect(doc.deck.slides).toHaveLength(1)
    await call(deps, "delete_slide", { slide: 0 })
    expect(doc.deck.slides[0].elements).toHaveLength(0)
  })
})

/* ── ui / history ── */

describe("ui + history ops", () => {
  it("goto/select/zoom/present/edit hit the store, not the deck", async () => {
    const { deps, doc, calls } = mkDeps(mkDeck())
    const before = calls.mutate
    const { id } = await call(deps, "add_text", { text: "x" }) as Record<string, any>
    await call(deps, "goto", { slide: 1 })
    expect(doc.slideId).toBe("s2")
    await call(deps, "goto", { slide: 0 })
    await call(deps, "zoom", { to: "fit" })
    expect(calls.zoom.at(-1)).toBe(0)
    await call(deps, "present", { on: true, slide: 1 })
    expect(calls.present.at(-1)).toEqual([true, 1])
    await call(deps, "edit", { el: id })
    expect(doc.editingElId).toBe(id)
    await call(deps, "undo")
    expect(calls.undo).toBe(1)
    // none of the ui ops touched the deck
    expect(calls.mutate).toBe(before + 1) // only the add_text committed
  })
})

/* ── clipboard / file / deck ── */

describe("clipboard + file ops", () => {
  it("copy → paste clones with fresh ids; same-slide offsets", async () => {
    const { deps, doc } = mkDeps(mkDeck())
    const { id } = await call(deps, "add_shape", {
      shape: "rect", x: 10, y: 10, name: "src",
    }) as Record<string, any>
    await call(deps, "copy", { el: id })
    const r = await call(deps, "paste") as Record<string, any>
    expect(r.pasted).toBe(1)
    const copy = els(doc).find((e) => e.id === r.ids[0])!
    expect(copy.id).not.toBe(id)
    expect(copy.left).toBe(26) // +16 same-slide offset
    expect(copy.name).toBe("src")
  })

  it("cross-slide paste keeps position; copy_to goes direct", async () => {
    const { deps, doc } = mkDeps(mkDeck())
    const { id } = await call(deps, "add_shape", {
      shape: "rect", x: 10, y: 10,
    }) as Record<string, any>
    await call(deps, "copy", { el: id })
    await call(deps, "paste", { slide: 1 })
    const pasted = els(doc, 1).find((e) => e.id !== id)!
    expect(pasted.left).toBe(10) // position preserved cross-slide
    const r = await call(deps, "copy_to", { el: id, into: 1 }) as Record<string, any>
    expect(els(doc, 1).some((e) => e.id === r.id)).toBe(true)
  })

  it("cut copies then deletes", async () => {
    const { deps, doc } = mkDeps(mkDeck())
    const { id } = await call(deps, "add_text", { text: "gone" }) as Record<string, any>
    await call(deps, "cut", { el: id })
    expect(els(doc)).toHaveLength(0)
    await call(deps, "paste")
    expect(els(doc)).toHaveLength(1)
    expect(els(doc)[0].id).not.toBe(id)
  })

  it("save routes through deps.save; absent save errors", async () => {
    const { deps } = mkDeps(mkDeck())
    const saved: boolean[] = []
    deps.save = async () => { saved.push(true) }
    await call(deps, "save")
    expect(saved).toEqual([true])
    const { deps: noSave } = mkDeps(mkDeck())
    await expect(call(noSave, "save")).rejects.toThrow(/save unavailable/)
  })

  it("set_deck writes meta and scales elements on resize", async () => {
    const { deps, doc } = mkDeps(mkDeck())
    await call(deps, "add_shape", { shape: "rect", x: 100, y: 100, w: 100, h: 100 })
    await call(deps, "set_deck", { title: "Q3 deck", w: 640, h: 360, scale: true })
    expect(doc.deck.meta?.title).toBe("Q3 deck")
    expect(doc.deck.size).toEqual({ w: 640, h: 360 })
    expect(els(doc)[0].left).toBe(50)
    expect(els(doc)[0].width).toBe(50)
  })
})

/* ── bug-fix regressions ── */

describe("regressions", () => {
  it("find locates text across runs, cells, names and notes", async () => {
    const { deps, doc } = mkDeps(mkDeck())
    await call(deps, "add_text", { text: "Quarterly revenue", name: "kpi" })
    await call(deps, "add_table", { data: [["Region", "EMEA growth"]] })
    await call(deps, "set_notes", { text: "mention revenue forecast" })
    const r = await call(deps, "find", { q: "revenue" }) as Record<string, any>
    expect(r.count).toBe(2) // paragraph + notes
    const cells = await call(deps, "find", { q: "emea" }) as Record<string, any>
    expect(cells.hits[0].where).toBe("cell 0,1")
    const names = await call(deps, "find", { q: "kpi" }) as Record<string, any>
    expect(names.hits.some((h: any) => h.where === "name")).toBe(true)
    void doc
  })

  it("select {els:[]} clears instead of throwing", async () => {
    const { deps, doc } = mkDeps(mkDeck())
    await call(deps, "add_text", { text: "x" })
    expect(doc.elIds).toHaveLength(1)
    await call(deps, "select", { els: [] })
    expect(doc.elIds).toEqual([])
  })

  it("move/resize refuse locked elements with an actionable error", async () => {
    const { deps, doc } = mkDeps(mkDeck())
    const { id } = await call(deps, "add_shape", { shape: "rect" }) as Record<string, any>
    await call(deps, "set", { el: id, locked: true })
    await expect(call(deps, "move", { el: id, dx: 5 }))
      .rejects.toThrow(/locked:false/)
    await expect(call(deps, "resize", { el: id, w: 50 }))
      .rejects.toThrow(/locked:false/)
    expect(els(doc)[0].left).not.toBeNaN()
  })

  it("set validates line enums and clears link on null", async () => {
    const { deps, doc } = mkDeps(mkDeck())
    const { id } = await call(deps, "add_line", {}) as Record<string, any>
    await call(deps, "set", { el: id, style: "dashed", arrowEnd: "oval" })
    const el = els(doc)[0] as SlideElement & { style: string; arrowEnd: string }
    expect(el.style).toBe("dashed")
    expect(el.arrowEnd).toBe("oval")
    await expect(call(deps, "set", { el: id, style: "wavy" }))
      .rejects.toThrow(/bad style/)
    await call(deps, "set", { el: id, link: "slide:1" })
    expect(els(doc)[0].link).toBe("slide:s2")
    await call(deps, "set", { el: id, link: null })
    expect(els(doc)[0].link).toBeUndefined()
  })

  it("cell_style patches one cell; els on the wrong slide errors", async () => {
    const { deps, doc } = mkDeps(mkDeck())
    const { id } = await call(deps, "add_table", {
      data: [["a", "b"]],
    }) as Record<string, any>
    await call(deps, "table", {
      el: id, op: "cell_style", r: 0, c: 0, fill: "#123456", bold: true,
    })
    const t = els(doc)[0] as TableEl
    expect(t.rows[0][0].fill).toBe("#123456")
    expect(t.rows[0][0].bold).toBe(true)
    expect(t.rows[0][1].fill).toBe("#2f5fb3") // neighbor untouched
    // selection on slide 0, op targets slide 1 → honest error
    await call(deps, "goto", { slide: 0 })
    doc.elIds = [id]
    await expect(call(deps, "delete", { slide: 1 }))
      .rejects.toThrow(/different slide/)
  })

  it("batch can set on an element added earlier in the same batch", async () => {
    const { deps, doc, calls } = mkDeps(mkDeck())
    await call(deps, "batch", {
      ops: [
        { op: "add_text", text: "batch-styled", name: "t1" },
        { op: "set", el: "t1", fill: "#ffee00", rotate: 10 },
      ],
    })
    expect(calls.mutate).toBe(1)
    const el = els(doc)[0] as SlideElement & { fill: { color: string } }
    expect(el.fill.color).toBe("#ffee00")
    expect(el.rotate).toBe(10)
  })
})

/* ── batch ── */

describe("batch", () => {
  it("composes ops into one commit against the evolving deck", async () => {
    const { deps, doc, calls } = mkDeps(mkDeck())
    const r = await call(deps, "batch", {
      ops: [
        { op: "add_slide" },
        { op: "add_text", slide: 2, text: "title", variant: "title" },
        { op: "add_table", slide: 2, data: [["k", "v"]], theme: "mono" },
        { op: "set_bg", slide: 2, color: "#101418" },
      ],
    }) as Record<string, any>
    expect(r.applied).toBe(4)
    expect(calls.mutate).toBe(1)
    const s = doc.deck.slides[2]
    expect(s.elements).toHaveLength(3) // brand + text + table
    expect(s.background).toEqual({ type: "color", color: "#101418" })
    expect(r.results[1].id).toBeTruthy()
  })

  it("fails atomically — nothing lands when an op throws", async () => {
    const { deps, doc, calls } = mkDeps(mkDeck())
    await expect(call(deps, "batch", {
      ops: [
        { op: "add_text", text: "ok" },
        { op: "add_shape", shape: "bogus-shape" },
      ],
    })).rejects.toThrow(/bogus-shape/)
    expect(calls.mutate).toBe(0)
    expect(els(doc)).toHaveLength(0)
  })
})

/* ── errors / normalization ── */

describe("errors + normalization", () => {
  it("unknown ops suggest near matches", async () => {
    const { deps } = mkDeps(mkDeck())
    await expect(call(deps, "add_txt", {})).rejects.toThrow(/did you mean "add_text"/)
  })

  it("resolveSlide/el errors are actionable", async () => {
    const { deps } = mkDeps(mkDeck())
    await call(deps, "add_text", { text: "only", name: "lonely" })
    await expect(call(deps, "element", { el: "missing" }))
      .rejects.toThrow(/no element "missing"/)
    await expect(call(deps, "slide", { slide: 9 }))
      .rejects.toThrow(/deck has 2/)
    await expect(call(deps, "set", { el: 0, locked: true, slide: 5 }))
      .rejects.toThrow(/deck has 2/)
  })

  it("normalizeArgs coerces wire-speak", () => {
    const a = normalizeArgs({
      x: "10", hidden: "false", locked: "yes", els: "e1, e2", note: "plain",
    })
    expect(a.x).toBe(10)
    expect(a.hidden).toBe(false)
    expect(a.locked).toBe(true)
    expect(a.els).toEqual(["e1", "e2"])
    expect(a.note).toBe("plain")
  })
})

/* ── snapshot ── */

describe("snapshot", () => {
  const withSnap = (deps: SlidesAgentDeps) => {
    deps.snapshotPng = async () => new Blob(["png-bytes"], { type: "image/png" })
    deps.uploadImage = async (blob, name) => {
      expect(name).toMatch(/^slide-\d+-\d+\.png$/)
      expect(blob.size).toBeGreaterThan(0)
      return { path: `uploads/${name}` }
    }
    return deps
  }

  it("captures the current slide and returns an artifact path", async () => {
    const { deps, calls } = mkDeps(mkDeck())
    const r = await call(withSnap(deps), "snapshot", {}) as {
      image: { path: string; slide: number; bytes: number }
      switched?: number
    }
    expect(r.image.path).toMatch(/^uploads\/slide-1-\d+\.png$/)
    expect(r.image.slide).toBe(0)
    expect(r.image.bytes).toBeGreaterThan(0)
    expect(r.switched).toBeUndefined()
    expect(calls.select).toHaveLength(0) // no goto needed — already there
  })

  it("switches slides before capturing a non-current slide", async () => {
    const { deps, doc, calls } = mkDeps(mkDeck())
    const r = await call(withSnap(deps), "snapshot", { slide: 1 }) as {
      image: { path: string; slide: number }
      switched: number
    }
    expect(r.image.slide).toBe(1)
    expect(r.switched).toBe(1)
    expect(calls.select).toEqual([["s2", []]])
    expect(doc.slideId).toBe("s2")
  })

  it("errors honestly when the stage or uploader isn't mounted", async () => {
    const { deps } = mkDeps(mkDeck())
    await expect(call(deps, "snapshot", {}))
      .rejects.toThrow(/snapshot unavailable/)
    deps.snapshotPng = async () => new Blob(["x"])
    await expect(call(deps, "snapshot", {}))
      .rejects.toThrow(/no artifact uploader/)
  })

  it("clamps the output factor", async () => {
    const { deps } = mkDeps(mkDeck())
    const r = await call(withSnap(deps), "snapshot", { factor: 99 }) as {
      image: { factor: number }
    }
    expect(r.image.factor).toBe(4)
  })
})
