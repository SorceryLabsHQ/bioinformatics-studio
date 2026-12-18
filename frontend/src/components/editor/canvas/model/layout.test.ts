/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { describe, expect, it } from "vitest"
import { applyOps } from "./ops"
import { layoutOps } from "./layout"
import { emptyRunbook, type Runbook, type RunbookNode } from "./types"

function node(id: string, x = 0, y = 0, w?: number, h?: number): RunbookNode {
  return {
    id,
    kind: "script",
    ref: "sys:script:python",
    params: {},
    in: [{ id: "in", dtype: "any" }],
    out: [{ id: "out", dtype: "any" }],
    ui: { x, y, w, h },
  }
}

function model(nodes: RunbookNode[], edges: [string, string][]): Runbook {
  const rb = emptyRunbook()
  rb.nodes = nodes
  rb.edges = edges.map(([from, to], i) => ({ id: `e${i}`, from, to }))
  return rb
}

/** node_id → ui — applyOps returns a NEW model, never mutates in place */
function placed(rb: Runbook) {
  return new Map(rb.nodes.map((n) => [n.id, n.ui]))
}

const organize = (rb: Runbook) => applyOps(rb, layoutOps(rb)).model

describe("layoutOps", () => {
  it("chains land in successive columns", () => {
    const rb = organize(
      model(
        [node("a"), node("b"), node("c")],
        [["a.out", "b.in"], ["b.out", "c.in"]]
      )
    )
    const p = placed(rb)
    expect(p.get("b")!.x).toBeGreaterThan(p.get("a")!.x)
    expect(p.get("c")!.x).toBeGreaterThan(p.get("b")!.x)
  })

  it("diamonds share a column below both parents", () => {
    const rb = organize(
      model(
        [node("src"), node("l"), node("r"), node("join")],
        [
          ["src.out", "l.in"],
          ["src.out", "r.in"],
          ["l.out", "join.in"],
          ["r.out", "join.in"],
        ]
      )
    )
    const p = placed(rb)
    expect(p.get("l")!.x).toBe(p.get("r")!.x) // same column
    expect(p.get("l")!.y).not.toBe(p.get("r")!.y) // stacked
    expect(p.get("join")!.x).toBeGreaterThan(p.get("l")!.x)
  })

  it("skips already-placed nodes — a second organize is a no-op", () => {
    const rb = organize(model([node("a"), node("b")], [["a.out", "b.in"]]))
    expect(layoutOps(rb)).toEqual([])
  })

  it("a cycle doesn't hang — back-edges resolve as depth 0", () => {
    const rb = organize(
      model(
        [node("a"), node("b")],
        [["a.out", "b.in"], ["b.out", "a.in"]]
      )
    )
    expect(rb.nodes.every((n) => Number.isFinite(n.ui.x))).toBe(true)
    expect(new Set(rb.nodes.map((n) => n.ui.x)).size).toBeGreaterThan(0)
  })

  it("edges to unknown nodes are ignored", () => {
    const res = applyOps(model([node("a")], [["a.out", "ghost.in"]]), layoutOps(model([node("a")], [["a.out", "ghost.in"]])))
    // layout computed off the same shape — nothing should throw, node lands
    expect(res.model.nodes).toHaveLength(1)
  })

  it("taller nodes push the next row down (ui.h respected)", () => {
    const rb = organize(
      model(
        [node("big", 0, 0, 220, 300), node("small")],
        []
      )
    )
    const p = placed(rb)
    expect(p.get("big")!.x).toBe(p.get("small")!.x) // same column (both sources)
    expect(
      Math.abs(p.get("small")!.y - p.get("big")!.y)
    ).toBeGreaterThanOrEqual(300 + 32)
  })

  it("undo restores the pre-organize positions", () => {
    const rb = model(
      [node("a", 500, 500), node("b", 700, 900)],
      [["a.out", "b.in"]]
    )
    const res = applyOps(rb, layoutOps(rb))
    const back = applyOps(res.model, res.inverse).model
    const p = placed(back)
    expect(p.get("a")).toMatchObject({ x: 500, y: 500 })
    expect(p.get("b")).toMatchObject({ x: 700, y: 900 })
  })

  it("dag-tb layers flow downward — chains land in successive rows", () => {
    const rb = applyOps(
      model(
        [node("a"), node("b"), node("c")],
        [["a.out", "b.in"], ["b.out", "c.in"]]
      ),
      layoutOps(
        model(
          [node("a"), node("b"), node("c")],
          [["a.out", "b.in"], ["b.out", "c.in"]]
        ),
        "dag-tb"
      )
    ).model
    const p = placed(rb)
    expect(p.get("b")!.y).toBeGreaterThan(p.get("a")!.y)
    expect(p.get("c")!.y).toBeGreaterThan(p.get("b")!.y)
    expect(p.get("a")!.x).toBe(0) // single chain → one column
  })

  it("dag-tb stacks siblings side by side on the same row", () => {
    const m = model(
      [node("src"), node("l"), node("r")],
      [["src.out", "l.in"], ["src.out", "r.in"]]
    )
    const rb = applyOps(m, layoutOps(m, "dag-tb")).model
    const p = placed(rb)
    expect(p.get("l")!.y).toBe(p.get("r")!.y) // same row
    expect(p.get("l")!.x).not.toBe(p.get("r")!.x) // spread horizontally
    expect(p.get("l")!.y).toBeGreaterThan(p.get("src")!.y)
  })

  it("grid packs disconnected nodes into a square-ish lattice", () => {
    const m = model(
      [node("a", 900, 900), node("b", 900, 900), node("c", 900, 900), node("d", 900, 900)],
      []
    )
    const rb = applyOps(m, layoutOps(m, "grid")).model
    const p = placed(rb)
    expect(p.get("a")).toMatchObject({ x: 0, y: 0 })
    expect(p.get("b")!.y).toBe(0)
    expect(p.get("b")!.x).toBeGreaterThan(0)
    expect(p.get("c")!.y).toBeGreaterThan(0) // ceil(sqrt(4))=2 cols → row 2
  })

  it("a long chain wraps into bands — row 2 reads left-to-right again", () => {
    // 10-node chain = 10 layers > BAND_LAYERS(8) → band 2 must restart
    // at x=0 below band 1, NOT snake right-to-left
    const names = Array.from({ length: 10 }, (_, i) => `n${i}`)
    const rb = organize(
      model(
        names.map((n) => node(n)),
        names.slice(1).map((n, i) => [`n${i}.out`, `${n}.in`] as [string, string])
      )
    )
    const p = placed(rb)
    // band 1: strictly increasing x
    for (let i = 1; i < 8; i++)
      expect(p.get(`n${i}`)!.x).toBeGreaterThan(p.get(`n${i - 1}`)!.x)
    // band 2: n8 back at the left edge, below everything in band 1
    expect(p.get("n8")!.x).toBe(p.get("n0")!.x)
    expect(p.get("n8")!.y).toBeGreaterThan(p.get("n7")!.y)
    expect(p.get("n9")!.x).toBeGreaterThan(p.get("n8")!.x)
    expect(p.get("n9")!.y).toBe(p.get("n8")!.y)
  })

  it("auto-height nodes don't overlap — estH replaces the 96px fallback", () => {
    const rb = organize(
      model(
        [node("tall", 0, 0, undefined, undefined), node("short")],
        []
      )
    )
    const p = placed(rb)
    // a script node estimates > FALLBACK_H: header + port row at least
    expect(p.get("short")!.y - p.get("tall")!.y).toBeGreaterThanOrEqual(110)
  })

  it("grid sizes cells to the largest node", () => {
    const m = model(
      [node("big", 0, 0, 400, 400), node("s1"), node("s2"), node("s3")],
      []
    )
    const rb = applyOps(m, layoutOps(m, "grid")).model
    const p = placed(rb)
    expect(p.get("s1")!.x).toBeGreaterThanOrEqual(400 + 80)
  })
})
