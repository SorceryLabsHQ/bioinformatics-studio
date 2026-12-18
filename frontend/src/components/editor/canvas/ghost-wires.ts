/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Ghost-wire core logic — pure functions, no React, no xyflow. The
 * canvas shell owns state and rendering; everything testable about
 * wiring prediction lives here: pair enumeration, directional dedup,
 * confidence thresholding, and structural validation against the same
 * checkEdge rule a hand-drawn edge obeys. */

import { joinRef, type Runbook } from "./model/types"
import { checkEdge } from "./model/validate"

export interface WirePairQuery {
  source_type: string
  target_type: string
  srcId: string
  dstId: string
}

export interface GhostWireSel {
  key: string
  srcId: string
  srcPort: string
  dstId: string
  dstPort: string
  confidence: number
  srcType: string
  dstType: string
}

export interface WiringResponseRow {
  source_type: string
  target_type: string
  possible: boolean
  confidence: number
  connect?: { source_port: string; target_port: string } | null
}

const unordered = (a: string, b: string) => [a, b].sort().join("~")

/** Every unwired pair involving the dropped node, both directions.
 * Already-linked node pairs are out — suggesting a second wiring where
 * one exists is noise, whatever the type prior says. */
export function enumerateWirePairs(
  model: Runbook,
  dropped: { id: string; ref: string; origin?: string }
): WirePairQuery[] {
  const droppedType = dropped.origin ?? dropped.ref
  const typeOf = (n: { ref: string; origin?: string }) => n.origin ?? n.ref
  const linked = new Set<string>()
  for (const e of model.edges) {
    linked.add(unordered(e.from.split(".")[0], e.to.split(".")[0]))
  }
  const pairs: WirePairQuery[] = []
  for (const n of model.nodes) {
    if (n.id === dropped.id) continue
    if (linked.has(unordered(dropped.id, n.id))) continue
    pairs.push({ source_type: typeOf(n), target_type: droppedType, srcId: n.id, dstId: dropped.id })
    pairs.push({ source_type: droppedType, target_type: typeOf(n), srcId: dropped.id, dstId: n.id })
  }
  return pairs
}

/** Every unwired pair AMONG the selected nodes, both directions —
 * the multi-select trigger: the user marks a subgraph neighborhood and
 * the copilot answers how its members probably connect. */
export function enumerateSelectionPairs(
  model: Runbook,
  selectedIds: string[]
): WirePairQuery[] {
  const typeOf = (n: { ref: string; origin?: string }) => n.origin ?? n.ref
  const sel = model.nodes.filter((n) => selectedIds.includes(n.id))
  const linked = new Set<string>()
  for (const e of model.edges) {
    linked.add(unordered(e.from.split(".")[0], e.to.split(".")[0]))
  }
  const pairs: WirePairQuery[] = []
  for (let i = 0; i < sel.length; i++) {
    for (let j = i + 1; j < sel.length; j++) {
      const a = sel[i]
      const b = sel[j]
      if (linked.has(unordered(a.id, b.id))) continue
      pairs.push({ source_type: typeOf(a), target_type: typeOf(b), srcId: a.id, dstId: b.id })
      pairs.push({ source_type: typeOf(b), target_type: typeOf(a), srcId: b.id, dstId: a.id })
    }
  }
  return pairs
}

/** Score rows back onto node-level pairs and pick the survivors:
 * possible-only, confidence threshold, structurally valid RIGHT NOW
 * (ports exist, input unoccupied, no self-loop — checkEdge is the one
 * rule), one wire per unordered node pair (stronger direction wins),
 * top `cap` by confidence. */
export function selectGhostWires(
  pairs: WirePairQuery[],
  rows: WiringResponseRow[],
  model: Runbook,
  { threshold = 0.5, cap = 3 }: { threshold?: number; cap?: number } = {}
): GhostWireSel[] {
  const byType = new Map(rows.map((r) => [`${r.source_type}→${r.target_type}`, r]))
  const best = new Map<string, GhostWireSel>()
  for (const q of pairs) {
    const row = byType.get(`${q.source_type}→${q.target_type}`)
    if (!row?.possible || !row.connect || row.confidence < threshold) continue
    const from = joinRef(q.srcId, row.connect.source_port)
    const to = joinRef(q.dstId, row.connect.target_port)
    if (checkEdge(model, from, to) !== null) continue
    const pairKey = unordered(q.srcId, q.dstId)
    const prev = best.get(pairKey)
    if (prev && prev.confidence >= row.confidence) continue
    best.set(pairKey, {
      key: `${pairKey}-${q.srcId}`,
      srcId: q.srcId,
      srcPort: row.connect.source_port,
      dstId: q.dstId,
      dstPort: row.connect.target_port,
      confidence: row.confidence,
      srcType: q.source_type,
      dstType: q.target_type,
    })
  }
  return [...best.values()].sort((a, b) => b.confidence - a.confidence).slice(0, cap)
}
