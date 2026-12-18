/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import type { KGEdge, KGNode } from "@/lib/api"

export type KGFilter = {
  hiddenTypes: ReadonlySet<string>
  hiddenConf: ReadonlySet<string>
  focus: { id: string; hops: number } | null
}

/** Visible subgraph: drop hidden types / confidence tiers, then (focus
 * mode) keep only the N-hop neighbourhood of one entity. Edges survive
 * only when both endpoints do. */
export function filterGraph(
  nodes: KGNode[],
  edges: KGEdge[],
  f: KGFilter
): { nodes: KGNode[]; edges: KGEdge[] } {
  let keepN = nodes.filter((n) => !f.hiddenTypes.has(n.node_type))
  const ids = new Set(keepN.map((n) => n.id))
  let keepE = edges.filter(
    (e) => !f.hiddenConf.has(e.confidence) && ids.has(e.source) && ids.has(e.target)
  )
  if (f.focus && ids.has(f.focus.id)) {
    const adj = new Map<string, string[]>()
    for (const e of keepE) {
      adj.set(e.source, [...(adj.get(e.source) ?? []), e.target])
      adj.set(e.target, [...(adj.get(e.target) ?? []), e.source])
    }
    const seen = new Set([f.focus.id])
    let frontier = [f.focus.id]
    for (let h = 0; h < f.focus.hops && frontier.length; h++) {
      const next: string[] = []
      for (const id of frontier)
        for (const nb of adj.get(id) ?? [])
          if (!seen.has(nb)) {
            seen.add(nb)
            next.push(nb)
          }
      frontier = next
    }
    keepN = keepN.filter((n) => seen.has(n.id))
    keepE = keepE.filter((e) => seen.has(e.source) && seen.has(e.target))
  }
  return { nodes: keepN, edges: keepE }
}

/** Case-insensitive match over label, id and xrefs/aliases. */
export function matchNodes(nodes: KGNode[], q: string): KGNode[] {
  const s = q.trim().toLowerCase()
  if (!s) return []
  const hay = (n: KGNode) =>
    [n.label, n.id, ...(n.xrefs ?? []), ...(((n.properties?.aliases as string[]) ?? []))]
      .join("\u0000")
      .toLowerCase()
  return nodes
    .filter((n) => hay(n).includes(s))
    .sort(
      (a, b) =>
        Number(b.label.toLowerCase() === s) - Number(a.label.toLowerCase() === s) ||
        a.label.length - b.label.length
    )
}

export function edgeAge(e: KGEdge, now = Date.now()): string | null {
  const ts = Number(e.properties?.last_seen ?? e.properties?.fetched_at)
  if (!ts) return null
  const d = Math.max(0, Math.round((now / 1000 - ts) / 86400))
  return d === 0 ? "today" : `${d}d ago`
}
