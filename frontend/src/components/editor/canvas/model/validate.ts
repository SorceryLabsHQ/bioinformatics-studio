/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Graph validation — one validator for every entry path (user drag,
 * canvas_apply op, file load, compile). Structured errors, never prose. */

import {
  splitRef,
  type Runbook,
  type RunbookEdge,
  type RunbookNode,
} from "./types"
import { compatible } from "./dtypes"
import { nodeDef } from "./registry"
import type { PortSpec } from "./types"

export interface Issue {
  code: string
  message: string
  /** "error" blocks ops/rendering concerns; "warning" is advisory —
   * dtype mismatches are warnings: the canvas allows any socket to any
   * socket, and incompatibilities surface as annotations, not refusals */
  severity?: "error" | "warning"
  node?: string
  socket?: string
  expected?: string
}

/** A node's connectable sockets = its serialized ports ∪ def-declared
 * ports the saved node lacks (e.g. `file_path` on a Structure written
 * before the port shipped). Wiring to one materializes it on the node —
 * see add_edge's socket backfill. System refs only: script/pack ports
 * are per-node declarations, not a def contract. */
export function defPort(
  ref: string,
  dir: "in" | "out",
  id: string
): PortSpec | undefined {
  return ref.startsWith("sys:")
    ? nodeDef(ref)?.[dir].find((p) => p.id === id)
    : undefined
}

export function checkEdge(
  model: Runbook,
  from: string,
  to: string,
  opts?: { ignoreEdgeId?: string }
): Issue | null {
  const live = opts?.ignoreEdgeId
    ? model.edges.filter((e) => e.id !== opts.ignoreEdgeId)
    : model.edges
  const f = splitRef(from)
  const t = splitRef(to)
  if (!f || !t)
    return { code: "invalid_ref", message: "Edges address ports as node.port" }
  if (f.node === t.node)
    return { code: "self_loop", message: "A node cannot feed itself", node: f.node }

  const src = model.nodes.find((n) => n.id === f.node)
  const dst = model.nodes.find((n) => n.id === t.node)
  if (!src || !dst)
    return { code: "node_not_found", message: "Edge endpoint node is missing" }

  const out =
    src.out.find((p) => p.id === f.port) ?? defPort(src.ref, "out", f.port)
  if (!out)
    return {
      code: "socket_not_found",
      message: `Node ${src.id} has no output "${f.port}"`,
      node: src.id,
      socket: f.port,
    }
  const inp =
    dst.in.find((p) => p.id === t.port) ?? defPort(dst.ref, "in", t.port)
  if (!inp)
    return {
      code: "socket_not_found",
      message: `Node ${dst.id} has no input "${t.port}"`,
      node: dst.id,
      socket: t.port,
    }

  // dtype compatibility is advisory by default (free wiring), but a
  // runbook can opt back into strict typed sockets — reproducibility
  // for packs authored against the strict contract
  if (
    (model.schema_hints as Record<string, unknown> | undefined)?.strict_ports === true &&
    !compatible(out.dtype, inp.dtype)
  )
    return {
      code: "type_mismatch",
      message: `${out.dtype} cannot feed ${inp.dtype}`,
      node: dst.id,
      socket: t.port,
      expected: inp.dtype,
    }

  if (
    !inp.multi &&
    live.some((e) => {
      const ep = splitRef(e.to)
      return ep && ep.node === t.node && ep.port === t.port
    })
  )
    return {
      code: "port_occupied",
      message: `Input "${t.port}" already has an edge`,
      node: dst.id,
      socket: t.port,
    }

  if (live.some((e) => e.from === from && e.to === to))
    return { code: "duplicate_edge", message: "Edge already exists" }

  if (wouldCycle(live, f.node, t.node))
    return {
      code: "cycle",
      message: "Edge would create a cycle",
      node: dst.id,
      socket: t.port,
    }

  return null
}

/** Would linking from→to close a loop? DFS reachability to→…→from. */
export function wouldCycle(
  edges: RunbookEdge[],
  fromNode: string,
  toNode: string
): boolean {
  const adj = new Map<string, string[]>()
  for (const e of edges) {
    const f = splitRef(e.from)
    const t = splitRef(e.to)
    if (!f || !t) continue
    const list = adj.get(f.node)
    if (list) list.push(t.node)
    else adj.set(f.node, [t.node])
  }
  const stack = [toNode]
  const seen = new Set<string>()
  while (stack.length) {
    const n = stack.pop()!
    if (n === fromNode) return true
    if (seen.has(n)) continue
    seen.add(n)
    for (const m of adj.get(n) ?? []) stack.push(m)
  }
  return false
}

function nodeIssues(n: RunbookNode, model: Runbook): Issue[] {
  const issues: Issue[] = []
  // ports dedupe per direction: edges address `from` → out and `to` →
  // in, so an input and an output may share an id (mol in → canonical
  // mol out both named "smiles"); only same-direction ids collide
  for (const ports of [n.in, n.out]) {
    const seen = new Set<string>()
    for (const p of ports) {
      if (seen.has(p.id))
        issues.push({
          code: "duplicate_port",
          message: `Duplicate port "${p.id}"`,
          node: n.id,
          socket: p.id,
        })
      seen.add(p.id)
    }
  }
  for (const p of n.in) {
    if (!p.required) continue
    const wired = model.edges.some((e) => {
      const t = splitRef(e.to)
      return t && t.node === n.id && t.port === p.id
    })
    if (!wired && !(p.id in n.params))
      issues.push({
        code: "required_unconnected",
        message: `Required input "${p.id}" is not connected`,
        node: n.id,
        socket: p.id,
      })
  }
  return issues
}

/** Whole-graph check — the load/compile gate, also drives canvas
 * annotations. */
export function validateGraph(model: Runbook): Issue[] {
  const issues: Issue[] = []
  const ids = new Set<string>()
  for (const n of model.nodes) {
    if (ids.has(n.id))
      issues.push({ code: "duplicate_node", message: `Duplicate node "${n.id}"`, node: n.id })
    ids.add(n.id)
    issues.push(...nodeIssues(n, model))
  }
  for (const e of model.edges) {
    // re-checking against an edgeless model isolates endpoint validity —
    // occupancy/dup/cycle are properties of the edge set, checked below
    const err = checkEdge({ ...model, edges: [] }, e.from, e.to)
    if (err) issues.push(err)

    // advisory only: flag dtype mismatches so the scientist sees the
    // incompatibility — the edge itself is legal and stays
    const f = splitRef(e.from)
    const t = splitRef(e.to)
    const src = f && model.nodes.find((n) => n.id === f.node)
    const dst = t && model.nodes.find((n) => n.id === t.node)
    const out = f && src?.out.find((p) => p.id === f.port)
    const inp = t && dst?.in.find((p) => p.id === t.port)
    if (out && inp && !compatible(out.dtype, inp.dtype))
      issues.push({
        code: "type_mismatch",
        severity: "warning",
        message: `${out.dtype} → ${inp.dtype} may not be compatible`,
        node: t!.node,
        socket: t!.port,
        expected: inp.dtype,
      })
  }
  // excess edges into a single-edge input port
  const occupancy = new Map<string, number>()
  for (const e of model.edges) {
    const t = splitRef(e.to)
    if (!t) continue
    occupancy.set(e.to, (occupancy.get(e.to) ?? 0) + 1)
    if (occupancy.get(e.to)! > 1) continue
  }
  for (const [to, count] of occupancy) {
    if (count <= 1) continue
    const t = splitRef(to)!
    const dst = model.nodes.find((n) => n.id === t.node)
    const inp = dst?.in.find((p) => p.id === t.port)
    if (inp && !inp.multi)
      issues.push({
        code: "port_occupied",
        message: `Input "${t.port}" has ${count} edges`,
        node: t.node,
        socket: t.port,
      })
  }
  // global cycle check
  for (const e of model.edges) {
    const f = splitRef(e.from)!
    const t = splitRef(e.to)!
    const rest = model.edges.filter((x) => x.id !== e.id)
    if (wouldCycle(rest, f.node, t.node))
      issues.push({ code: "cycle", message: "Graph contains a cycle", node: t.node })
  }
  return issues
}

/** Execution-order numbering — the same Kahn the backend compiler runs:
 * level-by-level, document order among peers, a node counts each
 * upstream node once no matter how many ports connect them. Returns
 * node_id → 1-based position, or null when the graph has a cycle
 * (nothing runs in a cyclic graph, so no badge should show). */
export function topoOrder(model: Runbook): Map<string, number> | null {
  const inDegree = new Map<string, number>()
  const dependents = new Map<string, string[]>()
  for (const n of model.nodes) inDegree.set(n.id, 0)
  const seen = new Set<string>()
  for (const e of model.edges) {
    const f = splitRef(e.from)
    const t = splitRef(e.to)
    if (!f || !t || !inDegree.has(f.node) || !inDegree.has(t.node)) continue
    const pair = `${f.node}→${t.node}`
    if (seen.has(pair)) continue
    seen.add(pair)
    inDegree.set(t.node, inDegree.get(t.node)! + 1)
    const ds = dependents.get(f.node)
    if (ds) ds.push(t.node)
    else dependents.set(f.node, [t.node])
  }
  const queue = model.nodes.filter((n) => inDegree.get(n.id) === 0).map((n) => n.id)
  const order = new Map<string, number>()
  let i = 0
  while (i < queue.length) {
    const levelEnd = queue.length
    for (; i < levelEnd; i++) {
      const nid = queue[i]
      order.set(nid, order.size + 1)
      for (const dep of dependents.get(nid) ?? []) {
        const d = inDegree.get(dep)! - 1
        inDegree.set(dep, d)
        if (d === 0) queue.push(dep)
      }
    }
  }
  return order.size === model.nodes.length ? order : null
}
