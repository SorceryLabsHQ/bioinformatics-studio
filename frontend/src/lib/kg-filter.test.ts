/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { describe, expect, it } from "vitest"
import type { KGEdge, KGNode } from "@/lib/api"
import { edgeAge, filterGraph, matchNodes } from "./kg-filter"

const n = (id: string, t = "gene", label = id): KGNode => ({
  id, label, node_type: t, source: "custom", properties: {}, xrefs: [],
})
const e = (s: string, t: string, confidence = "extracted"): KGEdge => ({
  source: s, target: t, relation: "interacts_with", weight: 1, evidence: [], confidence, properties: {},
})
const NODES = [n("a"), n("b"), n("c"), n("d", "go_term"), n("x", "gene", "TP53")]
const EDGES = [e("a", "b"), e("b", "c", "inferred"), e("c", "d"), e("a", "d")]
const none = new Set<string>()

describe("filterGraph", () => {
  it("hides types and drops their edges", () => {
    const r = filterGraph(NODES, EDGES, { hiddenTypes: new Set(["go_term"]), hiddenConf: none, focus: null })
    expect(r.nodes.map((x) => x.id)).not.toContain("d")
    expect(r.edges).toHaveLength(2)
  })
  it("hides confidence tiers", () => {
    const r = filterGraph(NODES, EDGES, { hiddenTypes: none, hiddenConf: new Set(["inferred"]), focus: null })
    expect(r.edges.some((x) => x.confidence === "inferred")).toBe(false)
  })
  it("focus keeps the N-hop neighbourhood only", () => {
    const f = (hops: number) =>
      filterGraph(NODES, EDGES, { hiddenTypes: none, hiddenConf: none, focus: { id: "a", hops } })
    expect(f(1).nodes.map((x) => x.id).sort()).toEqual(["a", "b", "d"])
    expect(f(2).nodes.map((x) => x.id).sort()).toEqual(["a", "b", "c", "d"])
  })
})

describe("matchNodes", () => {
  it("matches label/id/aliases, exact label first, empty query = none", () => {
    expect(matchNodes(NODES, "")).toEqual([])
    expect(matchNodes(NODES, "tp5")[0].id).toBe("x")
    const aliased = { ...n("u:1", "protein", "p53"), properties: { aliases: ["gene:TP53"] } }
    expect(matchNodes([aliased], "gene:tp53")).toHaveLength(1)
  })
})

describe("edgeAge", () => {
  it("formats last_seen/fetched_at", () => {
    const now = 1_000_000_000_000
    const ed = { ...e("a", "b"), properties: { fetched_at: now / 1000 - 3 * 86400 } }
    expect(edgeAge(ed, now)).toBe("3d ago")
    expect(edgeAge(e("a", "b"))).toBeNull()
  })
})
