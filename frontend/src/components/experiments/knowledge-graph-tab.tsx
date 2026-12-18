/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Agent knowledge graph — one center tab per graph, same d3-force
 * canvas as the campaign tab: pan/zoom, drag, nodes tinted by entity
 * type and sized by degree, edges tinted by confidence tier. Clicking
 * a node opens a detail card with its relations. */

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import * as d3 from "d3-force"
import { select } from "d3-selection"
import { zoom as d3zoom, zoomIdentity, type ZoomBehavior } from "d3-zoom"
import { drag as d3drag } from "d3-drag"
import { Loader2, Search, X } from "lucide-react"
import { toast } from "sonner"
import { api, type KGEdge, type KGNode, type KnowledgeGraphPayload } from "@/lib/api"
import { Badge } from "@/components/ui/badge"
import { cn } from "@/lib/utils"
import { Input } from "@/components/ui/input"
import { edgeAge, filterGraph, matchNodes } from "@/lib/kg-filter"

export const TYPE_COLOR: Record<string, string> = {
  gene: "#34d399",
  protein: "#60a5fa",
  pathway: "#a78bfa",
  go_term: "#4ade80",
  compound: "#f59e0b",
  drug: "#f472b6",
  disease: "#f87171",
  variant: "#fbbf24",
  organism: "#2dd4bf",
  structure: "#818cf8",
  study: "#e879f9",
  paper: "#7dd3fc",
  phenotype: "#fb923c",
  reaction: "#22d3ee",
  module: "#c084fc",
  interaction: "#94a3b8",
  rule: "#38bdf8",
  habit: "#a3e635",
  scope: "#cbd5e1",
  other: "#9ca3af",
}

const EDGE_COLOR: Record<string, string> = {
  extracted: "rgba(52, 211, 153, 0.45)",
  inferred: "rgba(148, 163, 184, 0.3)",
  ambiguous: "rgba(251, 191, 36, 0.5)",
}

const CONFIDENCE_TEXT: Record<string, string> = {
  extracted: "text-emerald-400",
  inferred: "text-muted-foreground",
  ambiguous: "text-amber-400",
}

const CONFIDENCES = ["extracted", "inferred", "ambiguous"] as const
const LABELED = 24 // labels on the top-degree slice

type GNode = d3.SimulationNodeDatum & { id: string; n: KGNode; degree: number; r: number }
type GLink = d3.SimulationLinkDatum<GNode> & { e: KGEdge }

const PROFILE_ACTIONS: Record<string, [string, string][]> = {
  active: [["disable", "Disable"], ["delete", "Delete"]],
  disabled: [["enable", "Enable"], ["delete", "Delete"]],
  observed: [["promote", "Make a rule"], ["dismiss", "Dismiss"], ["delete", "Delete"]],
  superseded: [["delete", "Delete"]],
  promoted: [["delete", "Delete"]],
  dismissed: [["delete", "Delete"]],
}

/** Rule/habit card in the profile graph — the user's own controls. */
function ProfileItem({ node, onDone }: { node: KGNode; onDone: () => void }) {
  const p = node.properties as Record<string, unknown>
  const status = String(p.status ?? "")
  const act = async (a: string) => {
    try {
      await api.agentProfileAction(node.id, a)
      onDone()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e))
    }
  }
  return (
    <div className="mb-2 flex flex-col gap-1 rounded border border-border/60 bg-muted/30 p-1.5 text-[11px]">
      <div>{String(p.text ?? node.label)}</div>
      <div className="text-[10px] text-muted-foreground">
        {status} · scope {String(p.scope_kind ?? "global")}
        {p.scope_value ? `:${String(p.scope_value)}` : ""}
        {p.count ? ` · seen ${String(p.count)}×` : ""}
      </div>
      {typeof p.quote === "string" && p.quote && (
        <div className="text-[10px] italic text-muted-foreground">“{p.quote}”</div>
      )}
      <div className="flex flex-wrap gap-1">
        {(PROFILE_ACTIONS[status] ?? []).map(([a, label]) => (
          <button
            key={a}
            onClick={() => void act(a)}
            className="rounded border border-border px-1.5 py-0.5 text-[10px] hover:bg-accent"
          >
            {label}
          </button>
        ))}
      </div>
    </div>
  )
}

export function KnowledgeGraphTab({ graphId }: { graphId: string }) {
  const [kg, setKg] = useState<KnowledgeGraphPayload | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [sel, setSel] = useState<string | null>(null)
  const [query, setQuery] = useState("")
  const [hiddenTypes, setHiddenTypes] = useState<ReadonlySet<string>>(new Set())
  const [hiddenConf, setHiddenConf] = useState<ReadonlySet<string>>(new Set())
  const [focus, setFocus] = useState<{ id: string; hops: number } | null>(null)
  const svgRef = useRef<SVGSVGElement | null>(null)
  const zoomRef = useRef<{ zb: ZoomBehavior<SVGSVGElement, unknown>; nodes: GNode[] } | null>(null)
  const selRef = useRef<string | null>(null)
  selRef.current = sel

  const refresh = useCallback(async () => {
    try {
      const next = await api.agentKnowledgeGraph(5000, graphId)
      // keep the same object while nothing changed — a new reference
      // would restart the simulation and scramble the layout every poll
      // (profile rules/habits change status in place — include it)
      const sig = (k: KnowledgeGraphPayload) =>
        k.nodes.map((n) => String(n.properties?.status ?? "") + String(n.properties?.count ?? "")).join("|")
      setKg((cur) =>
        cur &&
        cur.stats.nodes === next.stats.nodes &&
        cur.stats.edges === next.stats.edges &&
        sig(cur) === sig(next)
          ? cur
          : next
      )
      setError(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }, [graphId])

  useEffect(() => {
    void refresh()
    const t = setInterval(() => void refresh(), 5000)
    return () => clearInterval(t)
  }, [refresh])

  const view = useMemo(
    () => filterGraph(kg?.nodes ?? [], kg?.edges ?? [], { hiddenTypes, hiddenConf, focus }),
    [kg, hiddenTypes, hiddenConf, focus]
  )
  const matches = useMemo(() => matchNodes(view.nodes, query), [view, query])
  const matchIds = useMemo(() => new Set(matches.map((n) => n.id)), [matches])
  const matchRef = useRef(matchIds)
  matchRef.current = matchIds
  const toggle = (set: ReadonlySet<string>, k: string) => {
    const n = new Set(set)
    if (!n.delete(k)) n.add(k)
    return n
  }

  const degree = useMemo(() => {
    const m = new Map<string, number>()
    for (const e of view.edges) {
      m.set(e.source, (m.get(e.source) ?? 0) + 1)
      m.set(e.target, (m.get(e.target) ?? 0) + 1)
    }
    return m
  }, [view])
  const byId = useMemo(() => new Map((kg?.nodes ?? []).map((n) => [n.id, n])), [kg])
  const types = useMemo(
    () => Object.entries(kg?.stats.by_type ?? {}).sort((a, b) => b[1] - a[1]),
    [kg]
  )

  /* ---- d3 force graph — d3 owns this subtree's DOM --------------- */
  useEffect(() => {
    const svg = svgRef.current
    if (!svg || !view.nodes.length) return
    const el = select(svg)
    el.selectAll("*").remove()
    const width = svg.clientWidth || 900
    const height = svg.clientHeight || 600

    const nodes: GNode[] = view.nodes.map((n) => {
      const d = degree.get(n.id) ?? 0
      return { id: n.id, n, degree: d, r: 3 + Math.min(14, Math.sqrt(d) * 1.6) }
    })
    const ids = new Set(nodes.map((n) => n.id))
    const links: GLink[] = view.edges
      .filter((e) => ids.has(e.source) && ids.has(e.target))
      .map((e) => ({ source: e.source, target: e.target, e }))
    const labeled = new Set(
      [...nodes].sort((a, b) => b.degree - a.degree).slice(0, LABELED).map((n) => n.id)
    )

    const zoomG = el.append("g")
    const linkSel = zoomG
      .append("g")
      .selectAll("line")
      .data(links)
      .join("line")
      .attr("stroke", (d) => EDGE_COLOR[d.e.confidence] ?? EDGE_COLOR.inferred)
      .attr("stroke-width", (d) => (d.e.confidence === "extracted" ? 1 : 0.7))
    linkSel.append("title").text((d) => {
      const age = edgeAge(d.e)
      return [
        `${d.e.relation} (${d.e.confidence})`,
        d.e.weight !== 1 ? `weight ${d.e.weight}` : "",
        age ? `seen ${age}` : "",
        d.e.evidence.length ? `evidence: ${d.e.evidence.slice(0, 3).join(", ")}` : "",
      ]
        .filter(Boolean)
        .join(" · ")
    })

    const nodeSel = zoomG
      .append("g")
      .selectAll<SVGGElement, GNode>("g")
      .data(nodes)
      .join("g")
      .attr("cursor", "pointer")
    const circles = nodeSel
      .append("circle")
      .attr("r", (d) => d.r)
      .attr("fill", (d) => TYPE_COLOR[d.n.node_type] ?? TYPE_COLOR.other)
      .attr("fill-opacity", 0.9)
      .attr("stroke", "var(--background)")
      .attr("stroke-width", 1)
    nodeSel
      .filter((d) => labeled.has(d.id))
      .append("text")
      .attr("x", (d) => d.r + 3)
      .attr("y", 3)
      .attr("font-size", 10)
      .attr("fill", "var(--foreground)")
      .attr("pointer-events", "none")
      .text((d) => (d.n.label.length > 26 ? `${d.n.label.slice(0, 25)}…` : d.n.label))
    nodeSel
      .append("title")
      .text((d) => `${d.n.label} (${d.n.node_type}) — ${d.degree} edges`)

    const paint = () =>
      circles
        .attr("stroke", (d) => (d.id === selRef.current ? "var(--foreground)" : "var(--background)"))
        .attr("stroke-width", (d) => (d.id === selRef.current ? 2.5 : 1))
    nodeSel.on("click", (_ev, d) => {
      selRef.current = d.id === selRef.current ? null : d.id
      setSel(selRef.current)
      paint()
    })
    paint()

    const sim = d3
      .forceSimulation<GNode>(nodes)
      .force("link", d3.forceLink<GNode, GLink>(links).id((d) => d.id).distance(38).strength(0.5))
      .force("charge", d3.forceManyBody().strength(-60).distanceMax(260))
      .force("collide", d3.forceCollide<GNode>((d) => d.r + 1.5))
      .force("center", d3.forceCenter(width / 2, height / 2))
      .force("x", d3.forceX(width / 2).strength(0.04))
      .force("y", d3.forceY(height / 2).strength(0.04))
      .on("tick", () => {
        linkSel
          .attr("x1", (d) => (d.source as GNode).x ?? 0)
          .attr("y1", (d) => (d.source as GNode).y ?? 0)
          .attr("x2", (d) => (d.target as GNode).x ?? 0)
          .attr("y2", (d) => (d.target as GNode).y ?? 0)
        nodeSel.attr("transform", (d) => `translate(${d.x ?? 0},${d.y ?? 0})`)
      })

    const zb: ZoomBehavior<SVGSVGElement, unknown> = d3zoom<SVGSVGElement, unknown>()
      .scaleExtent([0.1, 6])
      .on("zoom", (ev) => zoomG.attr("transform", String(ev.transform)))
    el.call(zb)
    zoomRef.current = { zb, nodes }

    nodeSel.call(
      d3drag<SVGGElement, GNode>()
        .on("start", (ev, d) => {
          if (!ev.active) sim.alphaTarget(0.3).restart()
          d.fx = d.x
          d.fy = d.y
        })
        .on("drag", (ev, d) => {
          d.fx = ev.x
          d.fy = ev.y
        })
        .on("end", (ev, d) => {
          if (!ev.active) sim.alphaTarget(0)
          d.fx = null
          d.fy = null
        })
    )

    return () => {
      sim.stop()
      zoomRef.current = null
      el.selectAll("*").remove()
    }
  }, [view, degree])

  // search: dim everything that doesn't match
  useEffect(() => {
    if (!svgRef.current) return
    const on = matchIds.size > 0
    select(svgRef.current)
      .selectAll<SVGGElement, GNode>("g[cursor=pointer]")
      .attr("opacity", (d) => (!on || matchIds.has(d.id) ? 1 : 0.15))
  }, [matchIds, view])

  const centerOn = useCallback((id: string) => {
    const z = zoomRef.current
    const svg = svgRef.current
    const n = z?.nodes.find((x) => x.id === id)
    if (!z || !svg || n?.x == null || n.y == null) return
    const k = 1.6
    const w = svg.clientWidth || 900
    const h = svg.clientHeight || 600
    select(svg).call(z.zb.transform, zoomIdentity.translate(w / 2 - n.x * k, h / 2 - n.y * k).scale(k))
  }, [])

  // selection can change from the detail card too — repaint the ring
  useEffect(() => {
    if (!svgRef.current) return
    select(svgRef.current)
      .selectAll<SVGCircleElement, GNode>("circle")
      .attr("stroke", (d) => (d.id === sel ? "var(--foreground)" : "var(--background)"))
      .attr("stroke-width", (d) => (d.id === sel ? 2.5 : 1))
  }, [sel, kg])

  const selNode = sel ? byId.get(sel) : undefined
  const selEdges = useMemo(
    () => (sel ? (kg?.edges ?? []).filter((e) => e.source === sel || e.target === sel) : []),
    [kg, sel]
  )

  if (error && !kg)
    return (
      <div className="flex h-full items-center justify-center text-xs text-red-400">{error}</div>
    )
  if (!kg)
    return (
      <div className="flex h-full items-center justify-center gap-2 text-xs text-muted-foreground">
        <Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading graph…
      </div>
    )
  if (!kg.nodes.length)
    return (
      <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
        Graph {graphId} has no entities yet.
      </div>
    )

  return (
    <div className="relative flex h-full w-full flex-col overflow-hidden bg-background">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border px-3 py-1.5 text-xs">
        <div className="flex min-w-0 flex-col">
          <span className="truncate font-medium">{kg.title ?? graphId}</span>
          <span className="truncate font-mono text-[10px] text-muted-foreground">
            {kg.id ?? graphId}
          </span>
        </div>
        <Badge variant="secondary" className="px-1.5 text-[10px] font-normal">
          {kg.stats.nodes} entities · {kg.stats.edges} relations
        </Badge>
        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          {focus && (
            <button
              onClick={() => setFocus(null)}
              className="flex items-center gap-1 rounded-full bg-primary/15 px-2 py-0.5 text-primary hover:bg-primary/25"
            >
              Focus: {byId.get(focus.id)?.label ?? focus.id} · {focus.hops}-hop
              <X className="h-3 w-3" />
            </button>
          )}
          {CONFIDENCES.map((c) => (
            <Badge
              key={c}
              role="button"
              aria-pressed={!hiddenConf.has(c)}
              title={`${hiddenConf.has(c) ? "Show" : "Hide"} ${c} relations`}
              onClick={() => setHiddenConf((h) => toggle(h, c))}
              variant={hiddenConf.has(c) ? "outline" : "secondary"}
              className={cn(
                "cursor-pointer select-none px-2 text-[10px] font-normal capitalize",
                hiddenConf.has(c)
                  ? "border-dashed text-muted-foreground/50 line-through"
                  : CONFIDENCE_TEXT[c]
              )}
            >
              {c}
            </Badge>
          ))}
          <div className="relative">
            <Search className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-muted-foreground" />
            <Input
              aria-label="search entities"
              placeholder="Search entities…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && matches[0]) {
                  setSel(matches[0].id)
                  centerOn(matches[0].id)
                  setQuery("")
                } else if (e.key === "Escape") {
                  setQuery("")
                }
              }}
              className="h-7 w-56 pl-7 text-xs"
            />
            {query && (
              <div className="absolute right-0 top-full z-30 mt-1 w-64 overflow-hidden rounded-md border border-border bg-popover shadow-md">
                {matches.length ? (
                  matches.slice(0, 8).map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-xs hover:bg-accent"
                      onClick={() => {
                        setSel(m.id)
                        centerOn(m.id)
                        setQuery("")
                      }}
                    >
                      <span
                        className="inline-block h-2 w-2 shrink-0 rounded-full"
                        style={{ background: TYPE_COLOR[m.node_type] ?? TYPE_COLOR.other }}
                      />
                      <span className="min-w-0 flex-1 truncate">{m.label ?? m.id}</span>
                      <span className="shrink-0 text-[10px] text-muted-foreground">
                        {String(m.node_type ?? "").replace(/_/g, " ")}
                      </span>
                    </button>
                  ))
                ) : (
                  <div className="px-3 py-2 text-xs text-muted-foreground">
                    No matches
                  </div>
                )}
                {matches.length > 8 && (
                  <div className="border-t border-border px-3 py-1 text-[10px] text-muted-foreground">
                    +{matches.length - 8} more — refine the query
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
      <div className="relative min-h-0 flex-1">
        <svg ref={svgRef} className="h-full w-full select-none" role="img" aria-label="knowledge graph" />
        {/* type legend + hide-toggles — floats over the canvas, not a
         *  header row, so the graph keeps the full width */}
        <div className="absolute bottom-2 right-2 z-10 grid w-72 grid-cols-3 gap-1 rounded-md border border-border bg-popover/95 p-1.5 shadow-md backdrop-blur">
          {types.map(([t, c]) => (
            <button
              key={t}
              type="button"
              aria-pressed={!hiddenTypes.has(t)}
              title={`${hiddenTypes.has(t) ? "Show" : "Hide"} ${t.replace(/_/g, " ")}`}
              onClick={() => setHiddenTypes((h) => toggle(h, t))}
              className={cn(
                "flex min-w-0 items-center gap-1 rounded px-1.5 py-0.5 text-[10px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground",
                hiddenTypes.has(t) && "opacity-40 line-through"
              )}
            >
              <span
                className="inline-block h-2 w-2 shrink-0 rounded-full"
                style={{ background: TYPE_COLOR[t] ?? TYPE_COLOR.other }}
              />
              <span className="min-w-0 flex-1 whitespace-nowrap text-left capitalize">
                {t.replace(/_/g, " ")}
              </span>
              <span className="shrink-0 font-mono text-[9px] text-muted-foreground/70">
                {c}
              </span>
            </button>
          ))}
        </div>
        {selNode && (
          <div className="absolute right-2 top-2 max-h-[calc(100%-1rem)] w-72 overflow-y-auto rounded-md border border-border bg-popover/95 p-3 text-xs shadow-lg backdrop-blur">
            <div className="mb-1 flex items-start justify-between gap-2">
              <span className="font-medium">{selNode.label}</span>
              <button
                className="text-muted-foreground hover:text-foreground"
                onClick={() => setSel(null)}
              >
                ✕
              </button>
            </div>
            <div className="mb-1 flex items-center gap-1.5 font-mono text-[10px] text-muted-foreground">
              <span className="truncate">{selNode.id}</span>
              <Badge variant="outline" className="shrink-0 px-1 text-[9px]">
                {selNode.node_type}
              </Badge>
              <span className="shrink-0">{selNode.source}</span>
            </div>
            {Array.isArray(selNode.properties?.aliases) && (
              <div className="mb-1 text-[10px] text-muted-foreground">
                aliases: {(selNode.properties.aliases as string[]).join(", ")}
              </div>
            )}
            <div className="mb-2 flex gap-1">
              {[1, 2].map((h) => (
                <button
                  key={h}
                  onClick={() => setFocus({ id: selNode.id, hops: h })}
                  className="rounded border border-border px-1.5 py-0.5 text-[10px] hover:bg-accent"
                >
                  Focus {h}-hop
                </button>
              ))}
            </div>
            {(selNode.node_type === "rule" || selNode.node_type === "habit") && (
              <ProfileItem node={selNode} onDone={() => void refresh()} />
            )}
            <div className="flex flex-col gap-0.5 border-t border-border/50 pt-1.5 text-[11px]">
              {selEdges.map((e, i) => {
                const out = e.source === sel
                const other = byId.get(out ? e.target : e.source)
                return (
                  <button
                    key={`${e.source}-${e.relation}-${e.target}-${i}`}
                    className="flex gap-1 text-left hover:bg-accent/60"
                    onClick={() => setSel(out ? e.target : e.source)}
                  >
                    <span className={cn("shrink-0", CONFIDENCE_TEXT[e.confidence] ?? "")}>
                      {out ? `${e.relation} →` : `← ${e.relation}`}
                    </span>
                    <span className="truncate">{other?.label ?? (out ? e.target : e.source)}</span>
                    <span className="ml-auto shrink-0 text-[10px] text-muted-foreground">
                      {[e.weight !== 1 ? e.weight.toFixed(2) : "", edgeAge(e) ?? ""]
                        .filter(Boolean)
                        .join(" · ")}
                    </span>
                  </button>
                )
              })}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
