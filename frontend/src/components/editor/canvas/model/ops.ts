/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* The op pipeline — every mutation of the graph is an op. User drags,
 * undo, and the agent's canvas_apply all flow through applyOps, so they
 * get identical validation and identical inverse tracking. Failed ops
 * return structured errors; the batch continues (agent-correctable).
 *
 * Structural sharing: the draft shares every subtree it doesn't edit —
 * an untouched node keeps its object identity, so memoized render layers
 * skip it and a param keystroke costs O(1) clone, not O(graph). */

import {
  normPort,
  rid,
  splitRef,
  type PortSpec,
  type Runbook,
  type RunbookNode,
} from "./types"
import { checkEdge, defPort } from "./validate"

export type GraphOp =
  | {
      op: "add_node"
      node: {
        id?: string
        kind: RunbookNode["kind"]
        ref: string
        label?: string
        params?: Record<string, unknown>
        in?: PortSpec[]
        out?: PortSpec[]
        ui: { x: number; y: number; w?: number }
        /** passthrough fields (env, resources, retry, when, on_fail, …) */
        [extra: string]: unknown
      }
    }
  | { op: "remove_node"; id: string; /** skip (not error) when missing — UI delete cascades race */ optional?: boolean }
  | { op: "move_node"; id: string; x: number; y: number }
  | { op: "resize_node"; id: string; w?: number; h?: number }
  | { op: "set_param"; id: string; key: string; value: unknown }
  | { op: "del_param"; id: string; key: string }
  | { op: "update_params"; id: string; params: Record<string, unknown> }
  | { op: "set_label"; id: string; label: string }
  /* rewrites one side of a node's sockets — blueprint/router cards
   * materialize ports from their maps. Edges into ports that vanish
   * die with the socket; the inverse restores ports then edges. */
  | { op: "set_ports"; id: string; dir: "in" | "out"; ports: PortSpec[] }
  | { op: "add_edge"; from: string; to: string; id?: string }
  | { op: "remove_edge"; id: string; optional?: boolean }
  /* rewire keeps the edge object (id + passthrough fields) — remove+add
   * would mint a new id and drop edge metadata */
  | { op: "rewire_edge"; id: string; from?: string; to?: string; optional?: boolean }
  | { op: "rename"; name: string }

export interface OpError {
  code: string
  message: string
  node?: string
  socket?: string
  expected?: string
}

export interface OpResult {
  op: GraphOp
  ok: boolean
  error?: OpError
}

export interface ApplyResult {
  model: Runbook
  /** ops that restore the previous model — feed straight into undo */
  inverse: GraphOp[]
  results: OpResult[]
  /** node ids the batch created/touched — agents use this instead of
   *  re-reading the whole graph (context-bloat fix). Edge ops report
   *  their endpoint nodes. */
  touched: string[]
}

const fail = (op: GraphOp, error: OpError): OpResult => ({ op, ok: false, error })
const ok = (op: GraphOp): OpResult => ({ op, ok: true })

export function applyOps(model: Runbook, ops: GraphOp[]): ApplyResult {
  // lazy clone-on-write: the draft doesn't exist until an op mutates —
  // an all-rejected batch returns the SAME model object (callers use
  // `res.model === model` as the no-op signal). Node/edge objects stay
  // shared until an op actually rewrites them, and an untouched array
  // keeps its identity too, so render-layer memoization holds.
  let draft: Runbook | null = null
  const ensure = () => (draft ??= { ...model })
  const nodesArr = () => {
    const d = ensure()
    if (d.nodes === model.nodes) d.nodes = model.nodes.slice()
    return d.nodes
  }
  const edgesArr = () => {
    const d = ensure()
    if (d.edges === model.edges) d.edges = model.edges.slice()
    return d.edges
  }
  const nodes = () => draft?.nodes ?? model.nodes
  const edges = () => draft?.edges ?? model.edges

  const inverse: GraphOp[] = []
  const results: OpResult[] = []
  const touched = new Set<string>()
  const byId = new Map(model.nodes.map((n) => [n.id, n]))

  const reindex = () => {
    byId.clear()
    for (const n of nodes()) byId.set(n.id, n)
  }

  /** write a node clone into the draft — untouched nodes keep identity */
  const patchNode = (id: string, patch: (n: RunbookNode) => RunbookNode) => {
    const arr = nodesArr()
    const i = arr.findIndex((n) => n.id === id)
    const next = patch(arr[i])
    arr[i] = next
    byId.set(id, next)
  }

  const findNode = (op: GraphOp, id: string): RunbookNode | OpResult => {
    const n = byId.get(id)
    return n ?? fail(op, { code: "not_found", message: `Node "${id}" does not exist`, node: id })
  }

  /* A def-declared socket the serialized node lacks (e.g. `file_path`
   * on a Structure saved before the port shipped) materializes when an
   * edge wires to it — the file must carry the port or the backend
   * compiler sees a dangling socket. Undo removes the edge; the port
   * stays, which is correct: it's now the node's real contract. */
  const backfillSockets = (from: string, to: string) => {
    const f = splitRef(from)
    const t = splitRef(to)
    const sn = f && byId.get(f.node)
    if (f && sn && !sn.out.some((p) => p.id === f.port)) {
      const dp = defPort(sn.ref, "out", f.port)
      if (dp)
        patchNode(sn.id, (n) => ({
          ...n,
          out: [...n.out, normPort(dp)],
        }))
    }
    const dn = t && byId.get(t.node)
    if (t && dn && !dn.in.some((p) => p.id === t.port)) {
      const dp = defPort(dn.ref, "in", t.port)
      if (dp)
        patchNode(dn.id, (n) => ({
          ...n,
          in: [...n.in, normPort(dp)],
        }))
    }
  }

  for (const op of ops) {
    switch (op.op) {
      case "add_node": {
        const spec = op.node
        const id = spec.id ?? rid("n")
        if (byId.has(id)) {
          results.push(
            fail(op, { code: "duplicate_id", message: `Node "${id}" already exists`, node: id })
          )
          continue
        }
        if (!spec.ref) {
          results.push(fail(op, { code: "invalid_node", message: "Node requires a ref", node: id }))
          continue
        }
        // in/out are separate namespaces — a port id may repeat across
        // directions (edges disambiguate: from → out, to → in); only a
        // same-direction repeat is a collision
        const dupPort = [spec.in ?? [], spec.out ?? []]
          .map((ports) => {
            const seen = new Set<string>()
            return ports.find((p) => (seen.has(p.id) ? true : (seen.add(p.id), false)))
          })
          .find(Boolean)
        if (dupPort) {
          results.push(
            fail(op, {
              code: "duplicate_port",
              message: `Duplicate port "${dupPort.id}"`,
              node: id,
              socket: dupPort.id,
            })
          )
          continue
        }
        const { id: _i, kind, ref, label, params, in: inP, out: outP, ui, ...extras } = spec
        const node: RunbookNode = {
          ...extras,
          id,
          kind,
          ref,
          label,
          params: { ...(params ?? {}) },
          // canonical port shape — identical to what file parse emits,
          // so serialize() is producer-independent
          in: (inP ?? []).map((p) => normPort(p as Record<string, unknown>)),
          out: (outP ?? []).map((p) => normPort(p as Record<string, unknown>)),
          ui: { ...ui },
        }
        nodesArr().push(node)
        byId.set(id, node)
        inverse.unshift({ op: "remove_node", id })
        results.push(ok(op))
        touched.add(id)
        break
      }

      case "remove_node": {
        const n = findNode(op, op.id)
        if (!("in" in n)) {
          if (op.optional) {
            results.push(ok(op))
            continue
          }
          results.push(n)
          continue
        }
        ensure().nodes = nodes().filter((x) => x.id !== op.id)
        reindex()
        // cascade: incident edges die with the node — the inverse restores them
        const gone = edges().filter(
          (e) => e.from.startsWith(`${op.id}.`) || e.to.startsWith(`${op.id}.`)
        )
        ensure().edges = edges().filter(
          (e) => !e.from.startsWith(`${op.id}.`) && !e.to.startsWith(`${op.id}.`)
        )
        inverse.unshift(
          {
            op: "add_node",
            node: structuredClone(n) as Extract<GraphOp, { op: "add_node" }>["node"],
          },
          ...gone.map(
            (e): GraphOp => ({ op: "add_edge", from: e.from, to: e.to, id: e.id })
          )
        )
        results.push(ok(op))
        touched.add(op.id)
        // cascade victims' surviving endpoints are touched too — the
        // ✦ ring shows the agent its delete changed those nodes' wiring
        for (const e of gone) {
          const f = splitRef(e.from)
          const t = splitRef(e.to)
          if (f && f.node !== op.id) touched.add(f.node)
          if (t && t.node !== op.id) touched.add(t.node)
        }
        break
      }

      case "move_node": {
        const n = findNode(op, op.id)
        if (!("in" in n)) {
          results.push(n)
          continue
        }
        inverse.unshift({ op: "move_node", id: op.id, x: n.ui.x, y: n.ui.y })
        patchNode(op.id, (x) => ({ ...x, ui: { ...x.ui, x: op.x, y: op.y } }))
        results.push(ok(op))
        touched.add(op.id)
        break
      }

      case "resize_node": {
        const n = findNode(op, op.id)
        if (!("in" in n)) {
          results.push(n)
          continue
        }
        inverse.unshift({ op: "resize_node", id: op.id, w: n.ui.w, h: n.ui.h })
        patchNode(op.id, (x) => ({
          ...x,
          ui: {
            ...x.ui,
            ...("w" in op ? { w: op.w } : {}),
            ...("h" in op ? { h: op.h } : {}),
          },
        }))
        results.push(ok(op))
        touched.add(op.id)
        break
      }

      case "set_param": {
        const n = findNode(op, op.id)
        if (!("in" in n)) {
          results.push(n)
          continue
        }
        const had = op.key in n.params
        inverse.unshift(
          had
            ? { op: "set_param", id: op.id, key: op.key, value: structuredClone(n.params[op.key]) }
            : { op: "del_param", id: op.id, key: op.key }
        )
        patchNode(op.id, (x) => ({
          ...x,
          params: { ...x.params, [op.key]: structuredClone(op.value) },
        }))
        results.push(ok(op))
        touched.add(op.id)
        break
      }

      case "del_param": {
        const n = findNode(op, op.id)
        if (!("in" in n)) {
          results.push(n)
          continue
        }
        if (op.key in n.params) {
          inverse.unshift({ op: "set_param", id: op.id, key: op.key, value: structuredClone(n.params[op.key]) })
          patchNode(op.id, (x) => {
            const params = { ...x.params }
            delete params[op.key]
            return { ...x, params }
          })
        }
        results.push(ok(op))
        touched.add(op.id)
        break
      }

      case "update_params": {
        const n = findNode(op, op.id)
        if (!("in" in n)) {
          results.push(n)
          continue
        }
        // per-key inverses restore exactly what the merge replaced
        for (const key of Object.keys(op.params)) {
          inverse.unshift(
            key in n.params
              ? { op: "set_param", id: op.id, key, value: structuredClone(n.params[key]) }
              : { op: "del_param", id: op.id, key }
          )
        }
        const patch: Record<string, unknown> = {}
        for (const [k, v] of Object.entries(op.params)) patch[k] = structuredClone(v)
        patchNode(op.id, (x) => ({ ...x, params: { ...x.params, ...patch } }))
        results.push(ok(op))
        touched.add(op.id)
        break
      }

      case "set_ports": {
        const n = findNode(op, op.id)
        if (!("in" in n)) {
          results.push(n)
          continue
        }
        const ports = op.ports.map((p) => normPort(p as Record<string, unknown>))
        const keep = new Set(ports.map((p) => p.id))
        // sockets that vanish take their edges with them — one inverse
        // block restores ports first, then the cascade's edges
        const gone = edges().filter((e) => {
          const r = splitRef(op.dir === "in" ? e.to : e.from)
          return r && r.node === op.id && !keep.has(r.port)
        })
        const inv: GraphOp[] = [
          { op: "set_ports", id: op.id, dir: op.dir, ports: structuredClone(n[op.dir]) },
          ...gone.map(
            (e): GraphOp => ({ op: "add_edge", from: e.from, to: e.to, id: e.id })
          ),
        ]
        inverse.unshift(...inv)
        if (gone.length) {
          const drop = new Set(gone.map((e) => e.id))
          ensure().edges = edges().filter((e) => !drop.has(e.id))
          for (const e of gone) {
            const f = splitRef(e.from)
            const t = splitRef(e.to)
            if (f && f.node !== op.id) touched.add(f.node)
            if (t && t.node !== op.id) touched.add(t.node)
          }
        }
        patchNode(op.id, (x) => ({ ...x, [op.dir]: ports }))
        results.push(ok(op))
        touched.add(op.id)
        break
      }

      case "set_label": {
        const n = findNode(op, op.id)
        if (!("in" in n)) {
          results.push(n)
          continue
        }
        inverse.unshift({ op: "set_label", id: op.id, label: n.label ?? "" })
        patchNode(op.id, (x) => ({ ...x, label: op.label || undefined }))
        results.push(ok(op))
        touched.add(op.id)
        break
      }

      case "add_edge": {
        const err = checkEdge(
          { ...model, nodes: nodes(), edges: edges() },
          op.from,
          op.to
        )
        if (err) {
          results.push(fail(op, err))
          continue
        }
        const id = op.id ?? rid("e")
        edgesArr().push({ id, from: op.from, to: op.to })
        backfillSockets(op.from, op.to)
        inverse.unshift({ op: "remove_edge", id })
        results.push(ok(op))
        // endpoint nodes count as touched — the agent sees its wiring
        // confirmed without re-reading the graph
        const f = splitRef(op.from)
        const t = splitRef(op.to)
        if (f) touched.add(f.node)
        if (t) touched.add(t.node)
        break
      }

      case "remove_edge": {
        const e = edges().find((x) => x.id === op.id)
        if (!e) {
          if (op.optional) {
            results.push(ok(op))
            continue
          }
          results.push(
            fail(op, { code: "not_found", message: `Edge "${op.id}" does not exist` })
          )
          continue
        }
        ensure().edges = edges().filter((x) => x.id !== op.id)
        inverse.unshift({ op: "add_edge", from: e.from, to: e.to, id: e.id })
        results.push(ok(op))
        const f = splitRef(e.from)
        const t = splitRef(e.to)
        if (f) touched.add(f.node)
        if (t) touched.add(t.node)
        break
      }

      case "rewire_edge": {
        const e = edges().find((x) => x.id === op.id)
        if (!e) {
          if (op.optional) {
            results.push(ok(op))
            continue
          }
          results.push(
            fail(op, { code: "not_found", message: `Edge "${op.id}" does not exist` })
          )
          continue
        }
        const from = op.from ?? e.from
        const to = op.to ?? e.to
        const err =
          !splitRef(from) || !splitRef(to)
            ? { code: "invalid_ref", message: "Edge endpoint must be node.port" }
            : checkEdge({ ...model, nodes: nodes(), edges: edges() }, from, to, {
                ignoreEdgeId: e.id,
              })
        if (err) {
          results.push(fail(op, err))
          continue
        }
        inverse.unshift({ op: "rewire_edge", id: e.id, from: e.from, to: e.to })
        edgesArr()[edges().indexOf(e)] = { ...e, from, to }
        backfillSockets(from, to)
        results.push(ok(op))
        const f = splitRef(from)
        const t = splitRef(to)
        if (f) touched.add(f.node)
        if (t) touched.add(t.node)
        break
      }

      case "rename": {
        const d = ensure()
        inverse.unshift({ op: "rename", name: d.name })
        d.name = op.name
        results.push(ok(op))
        break
      }
    }
  }

  return { model: draft ?? model, inverse, results, touched: [...touched] }
}
