/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { describe, expect, it } from "vitest"
import {
  addElement, addSlide, alignElements, canonical, deleteElements,
  deleteSlide, distributeElements, duplicateSlide, makeShape, makeTable,
  makeText, moveSlide, newDeck, reorderElements, slideAt, tableEdit,
  updateElement,
} from "./ops"
import type { TableEl } from "./types"
import type { DeckDoc } from "./types"
import { boundsOf, hitTest, normalizeRect, rectsIntersect, resizeRect, snapDelta } from "../view/geometry"

const deck1 = (): DeckDoc => ({
  v: 1, size: { w: 1280, h: 720 },
  slides: [{ id: "s1", elements: [
    { id: "a", type: "text", left: 10, top: 10, width: 100, height: 40, rotate: 0,
      paragraphs: [{ runs: [{ text: "hi" }] }] },
    { id: "b", type: "shape", shape: "rect", left: 200, top: 10, width: 100, height: 100,
      rotate: 0, fill: { type: "solid", color: "#112233" } },
  ] }],
})

describe("deck ops", () => {
  it("addSlide inserts after the given slide", () => {
    const d = deck1()
    const { deck, id } = addSlide(d, "s1")
    expect(deck.slides).toHaveLength(2)
    expect(deck.slides[1].id).toBe(id)
    expect(d.slides).toHaveLength(1) // no mutation
  })

  it("duplicateSlide deep-copies with fresh ids", () => {
    const { deck, id } = duplicateSlide(deck1(), "s1")
    const copy = slideAt(deck, id)!
    expect(copy.id).not.toBe("s1")
    expect(copy.elements).toHaveLength(2)
    expect(copy.elements[0].id).not.toBe("a")
    expect(copy.elements[0]).toMatchObject({ type: "text", left: 10 })
  })

  it("deleteSlide clears rather than empties the last slide", () => {
    const deck = deleteSlide(deck1(), "s1")
    expect(deck.slides).toHaveLength(1)
    expect(deck.slides[0].elements).toHaveLength(0)
  })

  it("moveSlide reorders", () => {
    const { deck } = addSlide(addSlide(deck1(), "s1").deck, "s1")
    const moved = moveSlide(deck, deck.slides[2].id, 0)
    expect(moved.slides[0].id).toBe(deck.slides[2].id)
  })

  it("add/update/delete elements", () => {
    const d = addElement(deck1(), "s1", makeText(50, 50, 100, 30))
    const id = slideAt(d, "s1")!.elements[2].id
    const u = updateElement(d, "s1", id, { left: 999 })
    expect(slideAt(u, "s1")!.elements[2].left).toBe(999)
    const del = deleteElements(u, "s1", [id])
    expect(slideAt(del, "s1")!.elements).toHaveLength(2)
  })

  it("reorderElements front/back/forward", () => {
    const front = reorderElements(deck1(), "s1", ["a"], "front")
    expect(slideAt(front, "s1")!.elements[1].id).toBe("a")
    const back = reorderElements(deck1(), "s1", ["b"], "back")
    expect(slideAt(back, "s1")!.elements[0].id).toBe("b")
    const fwd = reorderElements(deck1(), "s1", ["a"], "forward")
    expect(slideAt(fwd, "s1")!.elements[1].id).toBe("a")
  })

  it("alignElements to selection bounds", () => {
    const d = alignElements(deck1(), "s1", ["a", "b"], "left")
    const els = slideAt(d, "s1")!.elements
    expect(els[0].left).toBe(10)
    expect(els[1].left).toBe(10)
  })

  it("distributeElements evens the gaps", () => {
    let d = addElement(deck1(), "s1", { ...makeShape("rect", 400, 0, 50, 50), id: "c" })
    d = addElement(d, "s1", { ...makeShape("rect", 700, 0, 50, 50), id: "d" })
    const out = distributeElements(d, "s1", ["b", "c", "d"], "x")
    const xs = slideAt(out, "s1")!.elements.filter((e) => ["b", "c", "d"].includes(e.id))
      .sort((a, b) => a.left - b.left)
    const g1 = xs[1].left - (xs[0].left + xs[0].width)
    const g2 = xs[2].left - (xs[1].left + xs[1].width)
    expect(g1).toBeCloseTo(g2, 4)
  })

  it("tableEdit writes cells + keeps size fractions normalized", () => {
    const tbl = makeTable(0, 0, 300) as TableEl
    let d = addElement(deck1(), "s1", tbl)
    const id = tbl.id
    d = tableEdit(d, "s1", id, { kind: "cell", r: 0, c: 1, text: "hdr" })
    d = tableEdit(d, "s1", id, { kind: "insRow", at: 1 })
    d = tableEdit(d, "s1", id, { kind: "insCol", at: 0 })
    let t = slideAt(d, "s1")!.elements.find((e) => e.id === id) as TableEl
    expect(t.rows).toHaveLength(4)
    expect(t.rows[0]).toHaveLength(4)
    expect(t.rows[0][2].text).toBe("hdr") // shifted right by the new col
    expect(t.rowHeights.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 5)
    expect(t.colWidths.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 5)
    d = tableEdit(d, "s1", id, { kind: "delRow", at: 0 })
    d = tableEdit(d, "s1", id, { kind: "delCol", at: 0 })
    t = slideAt(d, "s1")!.elements.find((e) => e.id === id) as TableEl
    expect(t.rows).toHaveLength(3)
    expect(t.rows[0]).toHaveLength(3)
  })

  it("tableEdit rowSize grows the table and keeps fractions summing to 1", () => {
    const tbl = makeTable(0, 0, 300, 2, 2) as TableEl // height 90, 2x45px rows
    const d = tableEdit(addElement(deck1(), "s1", tbl), "s1", tbl.id,
      { kind: "rowSize", r: 0, px: 90 })
    const t = slideAt(d, "s1")!.elements.find((e) => e.id === tbl.id) as TableEl
    expect(t.height).toBeCloseTo(135, 5) // 90 + 45
    expect(t.rowHeights[0] * t.height).toBeCloseTo(90, 4)
    expect(t.rowHeights[1] * t.height).toBeCloseTo(45, 4)
    expect(t.rowHeights.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 5)
  })

  it("tableEdit rowBorder moves an interior boundary without growing the table", () => {
    const tbl = makeTable(0, 0, 300, 2, 2) as TableEl // 2x45px rows, h=90
    const d = tableEdit(addElement(deck1(), "s1", tbl), "s1", tbl.id,
      { kind: "rowBorder", r: 0, px: 60 })
    const t = slideAt(d, "s1")!.elements.find((e) => e.id === tbl.id) as TableEl
    expect(t.height).toBeCloseTo(90, 5)
    expect(t.rowHeights[0] * t.height).toBeCloseTo(60, 4)
    expect(t.rowHeights[1] * t.height).toBeCloseTo(30, 4)
  })

  it("tableEdit colSize/colBorder resize columns", () => {
    const tbl = makeTable(0, 0, 300, 2, 2) as TableEl // w=300, 2x150px cols
    let d = addElement(deck1(), "s1", tbl)
    d = tableEdit(d, "s1", tbl.id, { kind: "colSize", c: 1, px: 200 })
    let t = slideAt(d, "s1")!.elements.find((e) => e.id === tbl.id) as TableEl
    expect(t.width).toBeCloseTo(350, 5)
    d = tableEdit(d, "s1", tbl.id, { kind: "colBorder", c: 0, px: 100 })
    t = slideAt(d, "s1")!.elements.find((e) => e.id === tbl.id) as TableEl
    expect(t.colWidths[0] * t.width).toBeCloseTo(100, 4)
    expect(t.colWidths[1] * t.width).toBeCloseTo(250, 4)
  })

  it("tableEdit theme rewrites cell fills without touching text", () => {
    const tbl = makeTable(0, 0, 300, 3, 2) as TableEl
    tbl.rows[1][0].text = "keep me"
    const d = tableEdit(addElement(deck1(), "s1", tbl), "s1", tbl.id,
      { kind: "theme", theme: "banded" })
    const t = slideAt(d, "s1")!.elements.find((e) => e.id === tbl.id) as TableEl
    expect(t.rows[0][0].fill).toBe("#2f5fb3")   // header row
    expect(t.rows[0][0].color).toBe("#ffffff")
    expect(t.rows[0][0].bold).toBe(true)
    expect(t.rows[2][0].fill).toBe("#eef2fa")   // banded even body row
    expect(t.rows[1][0].fill).toBeUndefined()
    expect(t.rows[1][0].text).toBe("keep me")
  })

  it("canonical json is stable for dirty checks", () => {
    expect(canonical(deck1())).toBe(canonical(deck1()))
    expect(canonical(deck1())).not.toBe(canonical(newDeck()))
  })
})

describe("geometry", () => {
  const el = deck1().slides[0].elements[1] // b: 200,10,100,100
  it("hitTest returns topmost", () => {
    const els = deck1().slides[0].elements
    expect(hitTest(els, 250, 50)?.id).toBe("b")
    expect(hitTest(els, 50, 20)?.id).toBe("a")
    expect(hitTest(els, 500, 500)).toBeNull()
  })
  it("boundsOf unions", () => {
    const b = boundsOf(deck1().slides[0].elements)
    expect(b).toMatchObject({ left: 10, top: 10, width: 290, height: 100 })
  })
  it("resizeRect keeps min size + aspect", () => {
    const r = resizeRect({ left: 0, top: 0, width: 100, height: 50 }, "se", -200, -200)
    expect(r.width).toBe(4); expect(r.height).toBe(4)
    const a = resizeRect({ left: 0, top: 0, width: 100, height: 50 }, "se", 50, 0, true)
    expect(a.width / a.height).toBeCloseTo(2, 3)
  })
  it("normalizeRect + intersect", () => {
    const r = normalizeRect(10, 10, 0, 0)
    expect(r).toMatchObject({ left: 0, top: 0, width: 10, height: 10 })
    expect(rectsIntersect(r, el)).toBe(false)
    expect(rectsIntersect({ left: 195, top: 5, width: 20, height: 20 }, el)).toBe(true)
  })
  it("snapDelta snaps to slide center", () => {
    const moving = { left: 588, top: 10, width: 100, height: 50 }
    const s = snapDelta(moving, [], { w: 1280, h: 720 })
    expect(s.dx).toBe(2) // 588+50=638 → 640 center
  })
})
