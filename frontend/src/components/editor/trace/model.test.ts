/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { describe, expect, it } from "vitest"
import { readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import {
  bodyDag,
  iterScores,
  parseTrace,
  statusTone,
  fmtMs,
} from "./model"

const FIXTURE = join(
  __dirname,
  "../../../../../problems/agentic_loops/fixtures/ligand-sweep",
)

function fixture() {
  const idx = readFileSync(
    join(FIXTURE, "ligand-sweep.tracebook"), "utf-8")
  // one detail file PER iteration — merge them all like the viewer does
  const dets = readdirSync(join(FIXTURE, "ligand-sweep"))
    .filter((f) => f.endsWith(".minitrace"))
    .sort()
    .map((f) => readFileSync(join(FIXTURE, "ligand-sweep", f), "utf-8"))
  return [idx, ...dets]
}

describe("parseTrace", () => {
  it("parses the real fixture: index + detail merged", () => {
    const doc = parseTrace(fixture())
    expect(doc.format).toBe("sorcery-tracebook")
    // 1 loop + 6 iterations + 18 node_calls + 2 agents + 5 tools
    const kinds = doc.spans.reduce(
      (m, s) => m.set(s.kind, (m.get(s.kind) ?? 0) + 1),
      new Map<string, number>())
    expect(kinds.get("loop")).toBe(1)
    expect(kinds.get("iteration")).toBe(6)
    expect(kinds.get("node_call")).toBe(18)
    expect(kinds.get("agent_call")).toBe(2)
    expect(kinds.get("tool_call")).toBe(5)
    expect(doc.items).toHaveLength(6)
    expect(doc.closes).toHaveLength(1)
    expect(doc.scores.length).toBe(6)
  })

  it("dedups ids shared between index and detail", () => {
    const doc = parseTrace(fixture())
    const ids = doc.spans.map((s) => s.id)
    expect(new Set(ids).size).toBe(ids.length)
    // the loop span is journaled in BOTH files — one root, not two
    expect(doc.roots.filter((r) => r.kind === "loop")).toHaveLength(1)
    // node_calls hang under their iteration via parent linkage
    const it3 = doc.spans.find((s) => s.id === "sp_sweep[3]")!
    expect(it3.children.map((c) => c.name)).toContain("quill-bot")
  })

  it("keeps span ids namespaced per run — campaigns don't bleed", () => {
    // the same tracebook CAN host several campaigns; sp_sweep[0]
    // exists in every one. A second run's detail must never attach
    // its node calls to the first run's iteration.
    const a = '{"t":"span","run_id":"r1","span":"sp[0]","parent":"sp","kind":"iteration"}\n'
    const b = '{"t":"span","run_id":"r2","span":"sp[0]","parent":"sp","kind":"iteration"}\n' +
      '{"t":"span","run_id":"r2","span":"sp[0]/n1","parent":"sp[0]","kind":"node_call","name":"n1"}\n'
    const doc = parseTrace([a, b])
    const r1it = doc.spans.find((s) => s.runId === "r1")!
    const r2it = doc.spans.find((s) => s.runId === "r2")!
    expect(r1it.children).toHaveLength(0)
    expect(r2it.children.map((c) => c.name)).toEqual(["n1"])
  })

  it("tolerates a truncated final line (crash mid-append)", () => {
    const good = '{"t":"header","format":"x"}\n' +
      '{"t":"close","run_id":"r1","status":"completed"}\n'
    const doc = parseTrace(good + '{"t":"span","span":"sp_1","ki')
    expect(doc.dropped).toBe(1)
    expect(doc.closes).toHaveLength(1)
  })

  it("skips unknown record types and foreign fields", () => {
    const doc = parseTrace(
      '{"t":"header","format":"x","future_field":1}\n' +
        '{"t":"hyperdrive","x":1}\n' +
        '{"t":"span","span":"a","kind":"weird","future":{}}\n')
    expect(doc.dropped).toBe(1) // only the hyperdrive line
    expect(doc.spans[0].kind).toBe("weird") // unknown kind still renders
  })

  it("derives the body DAG from sha provenance", () => {
    const doc = parseTrace(fixture())
    const dag = bodyDag(doc)
    const names = dag.nodes.map((n) => n.name).sort()
    expect(names).toEqual(["dock", "fetch-ligand", "report"])
    const edgeSet = new Set(dag.edges.map((e) => `${e.from}→${e.to}`))
    expect(edgeSet).toContain("fetch-ligand→dock")
    expect(edgeSet).toContain("fetch-ligand→report")
    expect(edgeSet).toContain("dock→report")
    const fetch = dag.nodes.find((n) => n.name === "fetch-ligand")!
    expect(fetch.runs).toBe(6)
    expect(fetch.ok).toBe(6)
    expect(fetch.depth).toBe(0)
    expect(dag.nodes.find((n) => n.name === "report")!.depth).toBe(2)
  })

  it("resolves scores onto iteration seq for charting", () => {
    const doc = parseTrace(fixture())
    const sc = iterScores(doc)
    expect(sc).toHaveLength(6)
    expect(sc[0].name).toBe("docked_score")
    expect(sc.map((s) => s.i)).toEqual([0, 1, 2, 3, 4, 5])
    // aspirin really scored -8.01 in the run
    expect(sc[0].value).toBeCloseTo(-8.01)
  })
})

describe("statusTone / fmtMs", () => {
  it("buckets statuses", () => {
    expect(statusTone("completed")).toBe("ok")
    expect(statusTone("failed")).toBe("err")
    expect(statusTone("running")).toBe("run")
    expect(statusTone(undefined)).toBe("muted")
  })
  it("formats durations", () => {
    expect(fmtMs(88)).toBe("88ms")
    expect(fmtMs(1210)).toBe("1.2s")
    expect(fmtMs(95000)).toBe("1m35s")
  })
})
