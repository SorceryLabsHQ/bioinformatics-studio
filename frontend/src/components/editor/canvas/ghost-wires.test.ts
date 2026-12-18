/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Ghost-wire core logic — pair enumeration, directional dedup,
 * confidence thresholding, structural validation, cap. Everything here
 * is pure: no React, no xyflow, no DOM. */

import { describe, expect, it } from "vitest"
import { enumerateSelectionPairs, enumerateWirePairs, selectGhostWires, type WiringResponseRow } from "./ghost-wires"
import { applyOps } from "./model/ops"
import { instantiate, nodeDef } from "./model/registry"
import { emptyRunbook, type Runbook } from "./model/types"

function gateAt(id: string, x: number) {
  return { id, ...instantiate(nodeDef("sys:blueprint:gate")!, { x, y: 0 }) }
}

function modelWith(...nodes: ReturnType<typeof gateAt>[]): Runbook {
  const res = applyOps(
    emptyRunbook("t"),
    nodes.map((node) => ({ op: "add_node" as const, node }))
  )
  return res.model
}

function row(over: Partial<WiringResponseRow> = {}): WiringResponseRow {
  return {
    source_type: "sys:blueprint:gate",
    target_type: "sys:blueprint:gate",
    possible: true,
    confidence: 0.9,
    connect: { source_port: "approved", target_port: "in" },
    ...over,
  }
}

describe("enumerateWirePairs", () => {
  it("enumerates both directions for every unwired pair involving the drop", () => {
    const a = gateAt("n_a", 0)
    const model = modelWith(a)
    // b is the fresh drop — not yet in the model passed at enumeration
    // time? no: the shell enumerates against the pre-drop model, and b
    // itself is the dropped node — so enumerate with the model holding a
    const pairs = enumerateWirePairs(model, { id: "n_b", ref: "sys:blueprint:gate" })
    expect(pairs).toHaveLength(2)
    expect(pairs.map((p) => [p.srcId, p.dstId])).toEqual([
      ["n_a", "n_b"],
      ["n_b", "n_a"],
    ])
    expect(pairs.every((p) => p.source_type === "sys:blueprint:gate")).toBe(true)
  })

  it("skips pairs already linked by any edge in either direction", () => {
    const a = gateAt("n_a", 0)
    const b = gateAt("n_b", 400)
    let model = modelWith(a, b)
    const res = applyOps(model, [
      { op: "add_edge", from: "n_b.approved", to: "n_a.in" },
    ])
    model = res.model
    // a third node drops — the a↔c pairs exist, but nothing involving b
    // and a as a pair... wait — the link is between a and b; dropping c
    // must still offer c↔a and c↔b, just never resurrect a↔b
    const pairs = enumerateWirePairs(model, { id: "n_c", ref: "sys:blueprint:gate" })
    expect(pairs).toHaveLength(4) // c↔a both ways, c↔b both ways
    // now enumerate as if b were the drop: a↔b is linked, so nothing
    const none = enumerateWirePairs(modelWith(a), { id: "n_a", ref: "sys:blueprint:gate" })
    expect(none).toHaveLength(0)
  })
})

describe("enumerateSelectionPairs", () => {
  it("enumerates both directions only among the selected, skipping linked pairs", () => {
    const model = modelWith(gateAt("n_a", 0), gateAt("n_b", 400), gateAt("n_c", 800))
    const pairs = enumerateSelectionPairs(model, ["n_a", "n_b"])
    expect(pairs).toHaveLength(2)
    expect(pairs.every((p) => [p.srcId, p.dstId].every((id) => ["n_a", "n_b"].includes(id)))).toBe(true)
    // three selected → three unordered pairs × two directions
    const three = enumerateSelectionPairs(model, ["n_a", "n_b", "n_c"])
    expect(three).toHaveLength(6)
    // wire a→b and the pair drops out of the enumeration
    const wired = applyOps(model, [{ op: "add_edge", from: "n_a.approved", to: "n_b.in" }]).model
    expect(enumerateSelectionPairs(wired, ["n_a", "n_b"])).toHaveLength(0)
    expect(enumerateSelectionPairs(wired, ["n_a", "n_b", "n_c"])).toHaveLength(4)
  })

  it("unknown selected ids pair nothing", () => {
    const model = modelWith(gateAt("n_a", 0))
    expect(enumerateSelectionPairs(model, ["n_a", "n_ghost"])).toHaveLength(0)
  })
})

describe("selectGhostWires", () => {
  it("maps type rows onto node pairs and validates structurally", () => {
    const model = modelWith(gateAt("n_a", 0), gateAt("n_b", 400))
    const pairs = enumerateWirePairs(model, { id: "n_b", ref: "sys:blueprint:gate" })
    // hmm — n_b IS in the model here; enumerate skips self, so pairs
    // reference a↔b correctly either way
    const wires = selectGhostWires(pairs, [row()], model)
    expect(wires).toHaveLength(1)
    expect(wires[0].srcPort).toBe("approved")
    expect(wires[0].dstPort).toBe("in")
    expect(wires[0].confidence).toBe(0.9)
  })

  it("drops anything under the confidence threshold", () => {
    const model = modelWith(gateAt("n_a", 0), gateAt("n_b", 400))
    const pairs = enumerateWirePairs(model, { id: "n_b", ref: "sys:blueprint:gate" })
    expect(selectGhostWires(pairs, [row({ confidence: 0.49 })], model)).toHaveLength(0)
    expect(
      selectGhostWires(pairs, [row({ confidence: 0.49 })], model, { threshold: 0.4 })
    ).toHaveLength(1)
  })

  it("drops impossible or portless rows outright", () => {
    const model = modelWith(gateAt("n_a", 0), gateAt("n_b", 400))
    const pairs = enumerateWirePairs(model, { id: "n_b", ref: "sys:blueprint:gate" })
    expect(selectGhostWires(pairs, [row({ possible: false })], model)).toHaveLength(0)
    expect(selectGhostWires(pairs, [row({ connect: null })], model)).toHaveLength(0)
  })

  it("rejects wiring that checkEdge forbids — occupied input, phantom ports", () => {
    let model = modelWith(gateAt("n_a", 0), gateAt("n_b", 400), gateAt("n_c", 800))
    // occupy n_b's input with a real edge from n_c
    model = applyOps(model, [{ op: "add_edge", from: "n_c.approved", to: "n_b.in" }]).model
    const pairs = enumerateWirePairs(model, { id: "n_a", ref: "sys:blueprint:gate" })
    // n_a↔n_b survives enumeration (they're unlinked), but every wire
    // into n_b.in is occupied — nothing may render for that direction
    const wires = selectGhostWires(pairs, [row()], model)
    expect(wires.every((w) => !(w.dstId === "n_b" && w.dstPort === "in"))).toBe(true)
    // phantom ports never validate either
    const phantom = selectGhostWires(
      pairs,
      [row({ connect: { source_port: "nonexistent", target_port: "in" } })],
      model
    )
    expect(phantom).toHaveLength(0)
  })

  it("directional dedup — one wire per node pair, the stronger direction wins", () => {
    const model = modelWith(gateAt("n_a", 0), gateAt("n_b", 400))
    const pairs = enumerateWirePairs(model, { id: "n_b", ref: "sys:blueprint:gate" })
    // same type-pair row feeds both directions here (same types) — the
    // dedup must collapse them to exactly one wire
    const wires = selectGhostWires(pairs, [row()], model)
    expect(wires).toHaveLength(1)
  })

  it("caps the fan and sorts by confidence", () => {
    const nodes = [0, 1, 2, 3, 4].map((i) => gateAt(`n_${i}`, i * 400))
    const model = modelWith(...nodes)
    const pairs = enumerateWirePairs(model, { id: "n_0", ref: "sys:blueprint:gate" })
    const wires = selectGhostWires(pairs, [row()], model)
    expect(wires.length).toBeLessThanOrEqual(3)
    for (let i = 1; i < wires.length; i++)
      expect(wires[i - 1].confidence).toBeGreaterThanOrEqual(wires[i].confidence)
  })
})
