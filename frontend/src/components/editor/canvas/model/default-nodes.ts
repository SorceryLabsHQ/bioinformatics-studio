/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* "Convert defaults to nodes" — explode a node's unwired input sockets
 * into literal sys:data:* nodes wired in their place. The param form is
 * hidden state; a wired literal node is visible, reusable, and
 * branchable. Only dtypes with a data-node equivalent participate —
 * there is no literal node for `structure` or `file`, so those sockets
 * stay inline. Pure planner: returns the op batch, applies nothing. */

import { joinRef, rid, type PortSpec, type Runbook } from "./types"
import type { GraphOp } from "./ops"
import { instantiate, nodeDef } from "./registry"

/** dtypes with a literal node — mirrors the sys:data family in
 * registry.ts; anything else keeps its inline widget */
const DATA_DTYPES = new Set(["string", "int", "float", "bool", "list", "dict"])

const ZERO: Record<string, unknown> = {
  string: "",
  int: 0,
  float: 0,
  bool: false,
  list: [],
  dict: {},
}

/* layout constants — data nodes stamp at the 220px default width
 * (layout.ts DATA_RE), the gap clears that plus breathing room */
const COL_GAP = 300
const ROW_SPACING = 130
const EST_HEIGHT = 200

/** parse one literal token as JSON, with a python-literal pass when
 * strict JSON refuses (single quotes, True/False/None) */
function parseLiteral(token: string, dtype: "list" | "dict"): unknown {
  const pythonish = token
    .replace(/'/g, '"')
    .replace(/\bTrue\b/g, "true")
    .replace(/\bFalse\b/g, "false")
    .replace(/\bNone\b/g, "null")
  for (const candidate of [token, pythonish]) {
    try {
      const v = JSON.parse(candidate)
      if (dtype === "list" && Array.isArray(v)) return v
      if (dtype === "dict" && v !== null && typeof v === "object" && !Array.isArray(v)) return v
    } catch {
      /* try the next candidate */
    }
  }
  return undefined
}

/** node authors document examples in port descriptions with the
 * convention `<value> — <text>` (the analyzer carries docstring param
 * lines verbatim). when the signature holds no literal default — the
 * None-sentinel pattern, `center=None` meaning "compute it yourself" —
 * the documented example is the most truthful starting point the node
 * carries. strict shapes only, because prose before a dash must never
 * become a value: brackets for list/dict, a full numeric parse for
 * int/float, keywords for bool, a single token or quoted text for
 * strings */
export function exampleFromDescription(dtype: string, description?: string): unknown {
  if (!description) return undefined
  const m = description.match(/^(.+?)\s+[—–-]\s+/)
  if (!m) return undefined
  const token = m[1].trim()
  if (!token) return undefined
  switch (dtype) {
    case "list":
    case "dict": {
      if (!token.startsWith(dtype === "list" ? "[" : "{")) return undefined
      return parseLiteral(token, dtype)
    }
    case "int":
      return /^-?\d+$/.test(token) ? parseInt(token, 10) : undefined
    case "float":
      return /^-?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(token) ? parseFloat(token) : undefined
    case "bool": {
      const t = token.toLowerCase()
      return t === "true" ? true : t === "false" ? false : undefined
    }
    case "string": {
      const quoted = token.match(/^"(.*)"$/) ?? token.match(/^'(.*)'$/)
      if (quoted) return quoted[1]
      /* unquoted multi-word text is prose wearing the convention's
       * clothes — "the box centre — x,y,z" is not an example */
      if (/\s/.test(token)) return undefined
      return token
    }
    default:
      return undefined
  }
}

/** the unwired, data-typed sockets a conversion would explode — shared
 * by the planner and the context menu's visibility check */
export function convertibleInputs(
  model: Runbook,
  node: { id: string; in?: PortSpec[] }
) {
  /* wired sockets are spoken for — converting them would fight the
   * existing edge for the input */
  const wired = new Set(
    model.edges
      .filter((e) => e.to.split(".")[0] === node.id)
      .map((e) => e.to.split(".")[1])
  )
  return (node.in ?? []).filter((p) => DATA_DTYPES.has(p.dtype) && !wired.has(p.id))
}

export function planDefaultNodes(
  model: Runbook,
  nodeId: string,
  codeDefaults?: Record<string, unknown>,
  docExamples?: Record<string, unknown>
): GraphOp[] {
  const node = model.nodes.find((n) => n.id === nodeId)
  if (!node) return []
  const convertible = convertibleInputs(model, node)
  if (!convertible.length) return []
  const def = nodeDef(node.origin ?? node.ref)

  /* column to the node's left, vertically centered on it — the same
   * fan-in shape a user draws by hand */
  const x = node.ui.x - COL_GAP
  const centerY = node.ui.y + (node.ui.h ?? EST_HEIGHT) / 2
  const startY = centerY - ((convertible.length - 1) * ROW_SPACING) / 2

  const ops: GraphOp[] = []
  convertible.forEach((port, i) => {
    const dataDef = nodeDef(`sys:data:${port.dtype}`)
    if (!dataDef) return
    const id = rid("n")
    const inst = instantiate(dataDef, { x, y: startY + i * ROW_SPACING })
    /* effective value, most-truthful first: the user's explicit param
     * edit on this instance; then the LIVE code's signature default
     * (analyzed at conversion time — it tracks edits the stored spec
     * never saw); then the spec's install-time snapshot, on the node
     * or its def; then the documented example — for None-sentinel
     * inputs (`center=None` = "compute it") the signature carries no
     * literal, but the author documents one in the port description;
     * the dtype zero only when nothing knows better. zero-filled
     * composites are worse than empty — wiring [] into a None-sentinel
     * socket breaks the node's own parsing, so the example matters */
    const defPort = def?.in?.find((p) => p.id === port.id)
    const typedPort = port as { description?: string }
    const value =
      node.params?.[port.id] ??
      codeDefaults?.[port.id] ??
      port.default ??
      defPort?.default ??
      docExamples?.[port.id] ??
      exampleFromDescription(port.dtype, typedPort.description) ??
      exampleFromDescription(port.dtype, defPort?.description) ??
      ZERO[port.dtype]
    inst.params = { ...inst.params, value: structuredClone(value) }
    /* the data card reads better named after the socket it feeds */
    const label = port.name ?? port.id
    ops.push({ op: "add_node", node: { ...inst, id, label } })
    ops.push({ op: "add_edge", from: joinRef(id, "value"), to: joinRef(nodeId, port.id) })
  })
  return ops
}
