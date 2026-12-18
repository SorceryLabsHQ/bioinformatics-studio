/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Runbook reproduction contract — what the canvas builds is what the
 * backend executes. The ops pipeline (add_node/add_edge, the same ops
 * user drags and agent canvas_apply produce) → serializeRunbook → the
 * exact document backend/tests/fixtures/pipeline.runbook holds, which
 * test_pipeline.py compiles and RUNS. If either side's format drifts,
 * one suite fails. */

import { describe, expect, it } from "vitest"
// the SAME bytes backend/tests/fixtures/pipeline.runbook executes —
// one fixture, both sides verified against it
import fixtureText from "../../../../../backend/tests/fixtures/pipeline.runbook?raw"
import {
  emptyRunbook,
  parseRunbook,
  serializeRunbook,
  type Runbook,
} from "./model/types"
import { applyOps, type GraphOp } from "./model/ops"
import { checkEdge, validateGraph } from "./model/validate"

const fixture: Runbook = parseRunbook(fixtureText)

/* the pipeline: n_src feeds n_shout feeds n_join; n_tock is an
 * independent branch (parallel in dag mode, serialized in sequential) */
const BUILD_OPS: GraphOp[] = [
  {
    op: "add_node",
    node: {
      id: "n_src",
      kind: "tool",
      ref: "sys:data:string",
      params: { value: "hello" },
      in: [],
      out: [{ id: "value", dtype: "string" }],
      ui: { x: 0, y: 0 },
    },
  },
  {
    op: "add_node",
    node: {
      id: "n_shout",
      kind: "script",
      ref: "sys:script:python",
      params: {
        code: "@node\ndef shout(value):\n    import time\n    time.sleep(0.3)\n    return {\"shouted\": value.upper()}\n",
      },
      in: [{ id: "value", dtype: "string" }],
      out: [{ id: "shouted", dtype: "string" }],
      ui: { x: 240, y: 0 },
    },
  },
  {
    op: "add_node",
    node: {
      id: "n_join",
      kind: "script",
      ref: "sys:script:python",
      params: {
        code: "@node\ndef join(shouted, tail=\"!\"):\n    return {\"phrase\": shouted + tail}\n",
      },
      in: [{ id: "shouted", dtype: "string" }],
      out: [{ id: "phrase", dtype: "string" }],
      ui: { x: 480, y: 0 },
    },
  },
  {
    op: "add_node",
    node: {
      id: "n_tock",
      kind: "script",
      ref: "sys:script:python",
      params: {
        code: "@node\ndef tock():\n    import time\n    time.sleep(0.3)\n    return {\"tick\": \"tock\"}\n",
      },
      in: [],
      out: [{ id: "tick", dtype: "string" }],
      ui: { x: 240, y: 220 },
    },
  },
  { op: "add_edge", id: "e_src_shout", from: "n_src.value", to: "n_shout.value" },
  { op: "add_edge", id: "e_shout_join", from: "n_shout.shouted", to: "n_join.shouted" },
]

const built = applyOps(
  { ...emptyRunbook("Pipeline"), schema_hints: { execution_mode: "dag" } },
  BUILD_OPS
)

describe("canvas → runbook → backend contract", () => {
  it("every build op applies cleanly (no silent rejections)", () => {
    expect(built.results.filter((r) => !r.ok)).toEqual([])
  })

  it("ops produce the exact graph the fixture declares", () => {
    // nodes: ids, refs, port specs and params/code byte-identical
    expect(built.model.nodes).toEqual(fixture.nodes)
    expect(built.model.edges).toEqual(fixture.edges)
    expect(built.model.schema_hints).toEqual(fixture.schema_hints)
  })

  it("serialized text is the backend's run input shape", () => {
    const doc = JSON.parse(serializeRunbook(built.model))
    expect(doc.format).toBe("sorcery-runbook")
    expect(doc.format_version).toBe(2)
    expect(doc.ports).toBe("typed")
    // edges address "node.port" — the ref scheme the compiler resolves
    for (const e of doc.edges) {
      expect(e.from).toMatch(/^[a-z0-9_]+\.[a-z0-9_]+$/i)
      expect(e.to).toMatch(/^[a-z0-9_]+\.[a-z0-9_]+$/i)
    }
    // schema_hints carries execution_mode — the sequential/dag knob
    // the dispatch loop honors
    expect(doc.schema_hints.execution_mode).toBe("dag")
  })

  it("the committed fixture parses as a valid frontend document", () => {
    expect(fixture.nodes).toHaveLength(4)
    expect(fixture.edges).toHaveLength(2)
    // and round-trips through the frontend parser losslessly
    expect(serializeRunbook(parseRunbook(serializeRunbook(fixture))))
      .toBe(serializeRunbook(fixture))
  })

  it("dtype mismatch is a warning by default, a refusal under strict_ports", () => {
    // the canvas's contract: free wiring + annotation — the backend
    // compiler's strict_types is what hard-rejects at cast time
    const withNum = applyOps(built.model, [
      {
        op: "add_node",
        node: {
          id: "n_num",
          kind: "script",
          ref: "sys:script:python",
          params: { code: "@node\ndef f(x):\n    return x\n" },
          in: [{ id: "x", dtype: "int" }],
          out: [{ id: "o", dtype: "int" }],
          ui: { x: 0, y: 440 },
        },
      },
      { op: "add_edge", from: "n_src.value", to: "n_num.x" },
    ])
    const edgeRes = withNum.results[withNum.results.length - 1]
    expect(edgeRes.ok).toBe(true)                    // allowed — annotated, not refused
    const warn = validateGraph(withNum.model).find(
      (i) => i.code === "type_mismatch" && i.socket === "x"
    )
    expect(warn?.severity).toBe("warning")           // the pre-run signal
    // a runbook can opt back into strict typed sockets
    const strict = checkEdge(
      { ...withNum.model, schema_hints: { strict_ports: true } },
      "n_num.o", "n_join.shouted"
    )
    expect(strict?.code).toBe("type_mismatch")
    // the double-wire rule is structural — always refused
    const dup = applyOps(built.model, [
      { op: "add_edge", from: "n_join.phrase", to: "n_shout.value" },
    ])
    expect(dup.results[0].ok).toBe(false)
    expect(dup.results[0].error?.code).toBe("port_occupied")
  })

  it("cycles are refused at connect time", () => {
    // n_shout.value already fed; wire a fresh cycle n_a→n_b→n_a instead
    const cyc = applyOps(built.model, [
      {
        op: "add_node",
        node: {
          id: "n_a", kind: "script", ref: "sys:script:python",
          params: { code: "@node\ndef fa(x):\n    return {\"o\": x}\n" },
          in: [{ id: "x", dtype: "string" }],
          out: [{ id: "o", dtype: "string" }],
          ui: { x: 0, y: 560 },
        },
      },
      {
        op: "add_node",
        node: {
          id: "n_b", kind: "script", ref: "sys:script:python",
          params: { code: "@node\ndef fb(x):\n    return {\"o\": x}\n" },
          in: [{ id: "x", dtype: "string" }],
          out: [{ id: "o", dtype: "string" }],
          ui: { x: 240, y: 560 },
        },
      },
      { op: "add_edge", from: "n_a.o", to: "n_b.x" },
      { op: "add_edge", from: "n_b.o", to: "n_a.x" },
    ])
    const last = cyc.results[cyc.results.length - 1]
    expect(last.ok).toBe(false)
    expect(last.error?.code).toMatch(/cycle/i)
  })

  it("checkEdge reports why, not just that", () => {
    const err = checkEdge(built.model, "n_src.value", "n_join.shouted")
    // n_join.shouted is already fed by n_shout.shouted — multi-wire
    // refusal carries the socket, so the UI can point at it
    expect(err).not.toBeNull()
    expect(err?.socket).toBeDefined()
  })
})
