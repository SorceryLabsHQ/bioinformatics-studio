/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Auto-layout — the canvas "Organize" action, with a layout-type picker.
 *
 * dag-lr / dag-tb: longest-path layering (memoized DFS) — every node
 * sits one column (or row) past its deepest upstream dependency, so
 * edges always flow one direction. Inside a layer, items sort by
 * barycenter — the mean current position of its in-neighbors — which
 * pulls connected neighbors together and removes most crossings.
 *
 * Bands: once a direction has more than BAND_LAYERS layers the flow
 * wraps — the next band starts back at the minor-axis origin, offset
 * on the major axis by the previous band's span. Like text wrapping:
 * every band still reads start→end in the flow direction (NOT
 * serpentine — the second row of a wrapped chain does not run
 * backwards, which made every wrap-edge a hard left-to-right U-turn).
 *
 * grid: ignores edges for placement but ORDERS by layer first, so
 * row-major packing still flows roughly top-down instead of mixing
 * sinks between sources.
 *
 * Sizes come from ui.w/ui.h when measured; when unset (auto-height
 * cards) we estimate from the node itself — real cards are ~300px wide
 * (220 for sys:data:/sys:file:) and header+ports+params tall, so a
 * flat 96px fallback overlapped every row. The estimate only needs to
 * not UNDERestimate — extra whitespace is fine, overlap is not.
 *
 * Emits move_node ops rather than touching positions directly, so the
 * organize lands as one undoable batch, marks the file dirty, and
 * serializes like a manual drag. */

import type { GraphOp } from "./ops"
import { defaultWidth } from "./registry"
import { splitRef, type Runbook, type RunbookNode } from "./types"

export type LayoutKind = "dag-lr" | "dag-tb" | "grid"

const COL_GAP = 96
const ROW_GAP = 40
const STACK_GAP = 56
const BAND_GAP = 160
const BAND_LAYERS = 8
const FALLBACK_W = 300
const FALLBACK_H = 96
const DATA_W = 220
const BASE_H = 84
const PORT_H = 26
const PARAM_H = 26

const DATA_RE = /^(sys:data:|sys:file:)/

/** Rendered-width mirror of canvas-editor's wrapper rule: stored ui.w
 * wins; otherwise the def's declared defaultSize applies (Blueprint
 * 680, viewers wider), with data-source nodes at 220 / 300 for the
 * rest. */
function estW(n: RunbookNode): number {
  return n.ui.w ?? defaultWidth(n.ref, DATA_RE.test(n.ref) ? DATA_W : FALLBACK_W)
}

/** Height estimate for the auto-height case — header + the taller of
 * the two port rails + visible param rows. Params that are never a
 * row (code, function_name, env, timeout) don't count. Overestimate
 * is fine; underestimate overlaps the next row. */
function estH(n: RunbookNode): number {
  if (n.ui.h !== undefined) return n.ui.h
  if (DATA_RE.test(n.ref)) return FALLBACK_H
  const ports = Math.max(n.in?.length ?? 0, n.out?.length ?? 0)
  const hidden = new Set(["code", "function_name", "env", "timeout_s", "dedup"])
  const params = Object.keys(n.params ?? {}).filter((k) => !hidden.has(k))
  return BASE_H + ports * PORT_H + Math.min(params.length, 6) * PARAM_H
}

/** node → upstream node ids (level + barycenter both read this). */
function predecessors(model: Runbook): Map<string, string[]> {
  const byId = new Map(model.nodes.map((n) => [n.id, n]))
  const preds = new Map<string, string[]>()
  for (const e of model.edges) {
    const f = splitRef(e.from)
    const t = splitRef(e.to)
    if (!f || !t || f.node === t.node) continue
    if (!byId.has(f.node) || !byId.has(t.node)) continue
    let ps = preds.get(t.node)
    if (!ps) preds.set(t.node, (ps = []))
    if (!ps.includes(f.node)) ps.push(f.node)
  }
  return preds
}

/** level(n) = 1 + deepest upstream level; a cycle breaks by treating
 * the back-edge as depth 0 so cyclic subgraphs still land in layers
 * instead of hanging the walk */
function layers(model: Runbook, preds: Map<string, string[]>): Map<number, RunbookNode[]> {
  const level = new Map<string, number>()
  const visiting = new Set<string>()
  const levelOf = (id: string): number => {
    const hit = level.get(id)
    if (hit !== undefined) return hit
    if (visiting.has(id)) return 0
    visiting.add(id)
    const ps = preds.get(id) ?? []
    const lv = ps.length ? 1 + Math.max(...ps.map(levelOf)) : 0
    visiting.delete(id)
    level.set(id, lv)
    return lv
  }
  for (const n of model.nodes) levelOf(n.id)

  const cols = new Map<number, RunbookNode[]>()
  for (const n of model.nodes) {
    const l = level.get(n.id) ?? 0
    let col = cols.get(l)
    if (!col) cols.set(l, (col = []))
    col.push(n)
  }
  return cols
}

function gridOps(model: Runbook): GraphOp[] {
  const n = model.nodes.length
  if (!n) return []
  const preds = predecessors(model)
  const colsByLevel = layers(model, preds)
  const levelOf = new Map<string, number>()
  for (const [l, nodes] of colsByLevel)
    for (const node of nodes) levelOf.set(node.id, l)
  const cols = Math.ceil(Math.sqrt(n))
  const cellW = Math.max(...model.nodes.map((x) => estW(x))) + COL_GAP
  const cellH = Math.max(...model.nodes.map((x) => estH(x))) + ROW_GAP
  // level-then-position ordering: sources pack into the early cells so
  // row-major placement still reads top-down instead of threading
  // edges backwards through the lattice
  const ordered = [...model.nodes].sort(
    (a, b) =>
      (levelOf.get(a.id) ?? 0) - (levelOf.get(b.id) ?? 0) ||
      a.ui.y - b.ui.y ||
      a.ui.x - b.ui.x
  )
  const ops: GraphOp[] = []
  ordered.forEach((node, i) => {
    const x = (i % cols) * cellW
    const y = Math.floor(i / cols) * cellH
    if (node.ui.x !== x || node.ui.y !== y)
      ops.push({ op: "move_node", id: node.id, x, y })
  })
  return ops
}

export function layoutOps(model: Runbook, kind: LayoutKind = "dag-lr"): GraphOp[] {
  if (kind === "grid") return gridOps(model)

  const preds = predecessors(model)
  const cols = layers(model, preds)
  const byId = new Map(model.nodes.map((n) => [n.id, n]))
  const horizontal = kind === "dag-lr"
  // barycenter reads the CURRENT cross-axis position — level 0 has no
  // preds so sources keep their current order (a graph of disconnected
  // nodes doesn't reshuffle randomly)
  const barycenter = (n: RunbookNode): number => {
    const ps = preds.get(n.id)
    if (!ps?.length) return horizontal ? n.ui.y : n.ui.x
    const at = (p: string) => {
      const m = byId.get(p)
      return m ? (horizontal ? m.ui.y : m.ui.x) : 0
    }
    return ps.reduce((s, p) => s + at(p), 0) / ps.length
  }

  const ops: GraphOp[] = []
  const orderedLevels = [...cols.keys()].sort((a, b) => a - b)
  let bandStart = 0 // minor-axis origin of the current band
  let major = 0     // x for lr, y for tb — resets per band
  let bandSpan = 0  // deepest minor extent in the current band
  let bandLayers = 0
  const flushBand = () => {
    bandStart += bandSpan + (bandSpan ? BAND_GAP : 0)
    major = 0
    bandSpan = 0
    bandLayers = 0
  }
  for (const l of orderedLevels) {
    if (bandLayers === BAND_LAYERS) flushBand()
    const layer = cols.get(l)!
    layer.sort((a, b) => barycenter(a) - barycenter(b))
    let minor = 0
    let layerSpan = 0
    for (const n of layer) {
      const w = estW(n)
      const h = estH(n)
      const x = horizontal ? major : bandStart + minor
      const y = horizontal ? bandStart + minor : major
      if (n.ui.x !== x || n.ui.y !== y)
        ops.push({ op: "move_node", id: n.id, x, y })
      minor += (horizontal ? h : w) + (horizontal ? ROW_GAP : STACK_GAP)
      layerSpan = Math.max(layerSpan, horizontal ? w : h)
    }
    bandSpan = Math.max(bandSpan, minor - (horizontal ? ROW_GAP : STACK_GAP))
    major += layerSpan + (horizontal ? COL_GAP : ROW_GAP)
    bandLayers++
  }
  return ops
}
