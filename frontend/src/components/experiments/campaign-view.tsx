/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Campaign knowledge graph — one center tab per campaign. Runs are
 * nodes (verdict colour, score-sized), parent→child edges carry the
 * delta summary; d3-force gives it the organic knowledge-graph feel
 * with a depth-column pull so generations still read left→right.
 *
 * Selecting a leaf opens the detail card: metrics, the decision
 * record, 'Branch from here' (cast_from with the run's ancestor
 * chain) and 'Promote leaf' — a two-click explicit confirm that
 * bakes the winner's override union into the .runbook in ONE write
 * (EXPERIMENT_TREE §8). */

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import * as d3 from "d3-force"
import { select } from "d3-selection"
import { zoom as d3zoom, type ZoomBehavior } from "d3-zoom"
import { drag as d3drag } from "d3-drag"
import {
  GitBranchPlus,
  Loader2,
  Sparkles,
  Trophy,
} from "lucide-react"
import {
  api,
  type CampaignRunRow,
  type CampaignTree,
  type PlotSpec,
} from "@/lib/api"
import { cn } from "@/lib/utils"
import { toast } from "sonner"
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from "@/components/ui/resizable"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import { CampaignPlots } from "@/components/experiments/campaign-plots"

const VERDICT_COLOR: Record<string, string> = {
  kept: "#34d399",
  discarded: "#71717a",
  crashed: "#f87171",
  dead: "#a1a1aa",
  pending: "#60a5fa",
}

type GNode = d3.SimulationNodeDatum & {
  id: string
  row: CampaignRunRow
  depth: number
  r: number
}
type GLink = d3.SimulationLinkDatum<GNode> & { label: string }

function deltaLabel(row: CampaignRunRow): string {
  const ch = row.delta?.changes as { target: string; to: unknown }[] | undefined
  if (!ch?.length) return ""
  // '.value' on a data node means the WHOLE dict param changed —
  // render its entries as k=v pairs instead of 'value={"a":1,...}'
  return ch
    .map((c) => {
      const leaf = String(c.target).split(".").pop()
      const v = c.to
      if (leaf === "value" && v !== null && typeof v === "object" &&
          !Array.isArray(v))
        return Object.entries(v as Record<string, unknown>)
          .map(([k, x]) => `${k}=${shortVal(x)}`)
          .join(" ")
      return `${leaf}=${shortVal(v)}`
    })
    .join(" ")
}

function shortVal(v: unknown): string {
  if (typeof v === "number") return Math.abs(v) >= 100 ? v.toFixed(0) : String(Math.round(v * 1000) / 1000)
  if (v !== null && typeof v === "object") {
    const s = JSON.stringify(v)
    return s.length > 32 ? s.slice(0, 31) + "…" : s
  }
  return String(v)
}

/** overrides union along root→leaf — later generations win, the
 *  final config a 'promote' writes into the runbook. */
function overrideUnion(
  runs: CampaignRunRow[], leaf: CampaignRunRow,
): Record<string, unknown> {
  const byId = new Map(runs.map((r) => [r.run_id, r]))
  const chain: CampaignRunRow[] = []
  let cur: CampaignRunRow | undefined = leaf
  while (cur) {
    chain.unshift(cur)
    cur = cur.parent_run_id ? byId.get(cur.parent_run_id) : undefined
  }
  const out: Record<string, unknown> = {}
  for (const r of chain)
    for (const c of (r.delta?.changes as { target: string; to: unknown }[]) ?? [])
      out[c.target] = c.to
  return out
}

/** the ancestor chain a branch resumes from — selected run's parent
 *  then the parent's parents, deepest ancestor last (nearest-first). */
function resumeChain(runs: CampaignRunRow[], row: CampaignRunRow): string[] {
  const byId = new Map(runs.map((r) => [r.run_id, r]))
  const out: string[] = []
  let pid = row.parent_run_id
  while (pid) {
    out.push(pid)
    pid = byId.get(pid)?.parent_run_id ?? null
  }
  return out.filter((id) => !id.startsWith("pending_"))
}

export function CampaignView({ campaignId }: { campaignId: string }) {
  const [tree, setTree] = useState<CampaignTree | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [sel, setSel] = useState<string | null>(null)
  const [promoteArm, setPromoteArm] = useState(false)
  const [busy, setBusy] = useState(false)
  /* the persisted AI spec rides the tree poll — this override only
   * bridges the gap between 'Design with AI' returning and the next
   * poll, so the dashboard swaps instantly instead of ~5s later */
  const [plotSpecOverride, setPlotSpecOverride] =
    useState<PlotSpec | null>(null)
  const [aiBusy, setAiBusy] = useState(false)
  const svgRef = useRef<SVGSVGElement | null>(null)
  const selectedRef = useRef<string | null>(null)
  selectedRef.current = sel

  const refresh = useCallback(async () => {
    try {
      const t = await api.orchCampaign(campaignId)
      setTree(t)
      setError(null)
      return t
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      return null
    }
  }, [campaignId])

  useEffect(() => {
    // always poll — an active campaign ticks every 5s; a closed one
    // still gets manual branches / verdict updates, just lazier. The
    // cadence re-reads the latest status each cycle so a campaign
    // that converges stops hammering.
    let live = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const tick = async () => {
      const t = await refresh()
      if (!live) return
      timer = setTimeout(
        () => void tick(),
        t?.campaign.status === "active" ? 5000 : 15000,
      )
    }
    void tick()
    return () => {
      live = false
      if (timer) clearTimeout(timer)
    }
  }, [refresh])

  /* plot spec source of truth: campaign.plot_spec rides the tree
   * payload, so the poll picks up designs (even from other windows)
   * with zero extra fetches; the override is just post-design
   * immediacy */
  const plotSpec = plotSpecOverride ?? tree?.campaign.plot_spec ?? null

  const designPlots = useCallback(async () => {
    setAiBusy(true)
    try {
      const r = await api.orchSuggestCampaignPlots(campaignId)
      setPlotSpecOverride(r.spec)
      toast.success("AI designed this campaign's plots")
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e))
    } finally {
      setAiBusy(false)
    }
  }, [campaignId])

  const runs = useMemo(
    () => (tree?.runs ?? []).filter((r) => !r.run_id.startsWith("pending_")),
    [tree],
  )
  const selRow = useMemo(
    () => runs.find((r) => r.run_id === sel) ?? null,
    [runs, sel],
  )
  const objMetric = String(tree?.campaign.objective?.metric ?? "")

  /* ---- d3 force graph — d3 owns this subtree's DOM --------------- */
  useEffect(() => {
    const svg = svgRef.current
    if (!svg || !runs.length) return
    const el = select(svg)
    el.selectAll("*").remove()

    const width = svg.clientWidth || 800
    const height = svg.clientHeight || 500
    const maxDepth = Math.max(...runs.map((r) => r.depth), 0)

    /* lane assignment: nodes sharing a depth get spread across the
     * column instead of all fighting for the vertical centerline —
     * same-generation siblings read as a stack, not a clump */
    const byDepth = new Map<number, CampaignRunRow[]>()
    for (const r of runs) {
      const l = byDepth.get(r.depth) ?? []
      l.push(r)
      byDepth.set(r.depth, l)
    }
    const laneY = new Map<string, number>()
    for (const [, group] of byDepth) {
      group.forEach((r, i) => {
        laneY.set(r.run_id,
          group.length === 1
            ? height / 2
            : 60 + (i / (group.length - 1)) * (height - 120))
      })
    }

    const nodes: GNode[] = runs.map((r) => ({
      id: r.run_id,
      row: r,
      depth: r.depth,
      r: 11 + Math.min(9, (r.depth + r.replicate) * 1.5),
      x: 90 + (maxDepth ? r.depth / maxDepth : 0.5) * (width - 200),
      y: laneY.get(r.run_id) ?? height / 2,
    }))
    const links: GLink[] = runs
      .filter((r) => r.parent_run_id)
      .map((r) => ({
        source: r.parent_run_id as string,
        target: r.run_id,
        label: deltaLabel(r),
      }))

    const zoomG = el.append("g")
    const linkSel = zoomG
      .append("g")
      .attr("stroke", "var(--muted-foreground)")
      .attr("stroke-opacity", 0.35)
      .selectAll("line")
      .data(links)
      .join("line")
      .attr("stroke-width", 1.4)
      .attr("stroke-dasharray", "5 4")
    const labelSel = zoomG
      .append("g")
      .selectAll("text")
      .data(links.filter((l) => l.label))
      .join("text")
      .attr("font-size", 8.5)
      .attr("fill", "var(--muted-foreground)")
      .attr("text-anchor", "middle")
      .text((d) => d.label)
    const nodeSel = zoomG
      .append("g")
      .selectAll<SVGGElement, GNode>("g")
      .data(nodes)
      .join("g")
      .attr("cursor", "pointer")

    nodeSel
      .append("circle")
      .attr("r", (d) => d.r)
      .attr("fill", (d) => VERDICT_COLOR[d.row.verdict] ?? "#71717a")
      .attr("fill-opacity", 0.85)
      .attr("stroke", (d) =>
        d.id === selectedRef.current ? "var(--foreground)" : "var(--background)")
      .attr("stroke-width", (d) => (d.id === selectedRef.current ? 2.5 : 1.5))
    nodeSel
      .append("text")
      .attr("y", (d) => d.r + 11)
      .attr("text-anchor", "middle")
      .attr("font-size", 9)
      .attr("fill", "var(--foreground)")
      .text((d) => {
        const m = objMetric ? d.row.metrics[objMetric] : undefined
        return m !== undefined ? shortVal(m) : `d${d.depth}`
      })
    nodeSel.append("title").text((d) => {
      const r = d.row
      return [
        r.run_id,
        `status: ${r.status} · verdict: ${r.verdict}`,
        r.decided_by ? `decided_by: ${r.decided_by}` : "",
        r.from_node ? `from: ${r.from_node}` : "root run",
      ].filter(Boolean).join("\n")
    })

    nodeSel.on("click", (_ev, d) => {
      selectedRef.current = d.id
      setSel(d.id)
      nodeSel
        .select("circle")
        .attr("stroke", (n) =>
          n.id === d.id ? "var(--foreground)" : "var(--background)")
        .attr("stroke-width", (n) => (n.id === d.id ? 2.5 : 1.5))
    })

    const sim = d3
      .forceSimulation<GNode>(nodes)
      .force("link", d3.forceLink<GNode, GLink>(links)
        .id((d) => d.id).distance(140))
      .force("charge", d3.forceManyBody().strength(-320))
      // label sits ~14px under the circle; collide on r + that extra
      // so captions can't ride onto a neighbour
      .force("collide", d3.forceCollide<GNode>((d) => d.r + 22))
      .force("x", d3.forceX<GNode>(
        (d) => 90 + (maxDepth ? d.depth / maxDepth : 0.5) * (width - 200),
      ).strength(0.9))
      .force("y", d3.forceY<GNode>(
        (d) => laneY.get(d.id) ?? height / 2,
      ).strength(0.35))
      .on("tick", () => {
        linkSel
          .attr("x1", (d) => (d.source as GNode).x ?? 0)
          .attr("y1", (d) => (d.source as GNode).y ?? 0)
          .attr("x2", (d) => (d.target as GNode).x ?? 0)
          .attr("y2", (d) => (d.target as GNode).y ?? 0)
        labelSel
          .attr("x", (d) => (((d.source as GNode).x ?? 0) + ((d.target as GNode).x ?? 0)) / 2)
          .attr("y", (d) => (((d.source as GNode).y ?? 0) + ((d.target as GNode).y ?? 0)) / 2 - 4)
        nodeSel.attr("transform", (d) => `translate(${d.x ?? 0},${d.y ?? 0})`)
      })

    const zb: ZoomBehavior<SVGSVGElement, unknown> = d3zoom<SVGSVGElement, unknown>()
      .scaleExtent([0.2, 4])
      .on("zoom", (ev) => zoomG.attr("transform", String(ev.transform)))
    el.call(zb)

    // d3drag<GElement, Datum> already returns the full
    // DragBehavior<GElement, Datum, Datum | SubjectPosition> — spelling
    // the two-arg annotation out asks for a type arg we don't have
    const db = d3drag<SVGGElement, GNode>()
      .on("start", (ev, d) => {
        if (!ev.active) sim.alphaTarget(0.3).restart()
        d.fx = d.x; d.fy = d.y
      })
      .on("drag", (ev, d) => { d.fx = ev.x; d.fy = ev.y })
      .on("end", (ev, d) => {
        if (!ev.active) sim.alphaTarget(0)
        d.fx = null; d.fy = null
      })
    nodeSel.call(db)

    return () => {
      sim.stop()
      el.selectAll("*").remove()
    }
  }, [runs, objMetric])

  /* ---- actions --------------------------------------------------- */
  const branch = async () => {
    if (!selRow?.from_node || !tree?.ws || !tree.path) return
    setBusy(true)
    try {
      // carry the leaf's effective config — root→leaf override union,
      // unflattened 'node.port' → pins {node: {port: v}} — so the
      // branch replays THIS run's parameters, not runbook defaults
      const pins: Record<string, Record<string, unknown>> = {}
      for (const [target, v] of Object.entries(
        overrideUnion(runs, selRow),
      )) {
        const i = target.lastIndexOf(".")
        if (i < 0) continue
        ;(pins[target.slice(0, i)] ??= {})[target.slice(i + 1)] = v
      }
      const run = await api.castRunbookFrom(tree.ws, tree.path, selRow.from_node, {
        // selRow first: it's the branch's campaign parent AND a valid
        // boundary source — its cone artifacts are never looked up, so
        // leading with it only fixes parent linkage, not resolution
        resume_from: [selRow.run_id, ...resumeChain(runs, selRow)],
        pins: Object.keys(pins).length ? pins : undefined,
      })
      toast.success(`Branched from ${selRow.from_node} → ${run.id}`)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const promote = async () => {
    if (!selRow || !tree?.ws || !tree.path) return
    if (!promoteArm) {
      setPromoteArm(true)
      return
    }
    setBusy(true)
    try {
      const overrides = overrideUnion(runs, selRow)
      const r = await api.promoteCampaignLeaf(tree.ws, tree.path, overrides)
      toast.success(`Promoted ${r.applied} override(s) into ${tree.path}`)
      setPromoteArm(false)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  /* ---- render ----------------------------------------------------- */
  if (error)
    return (
      <div className="flex h-full items-center justify-center text-xs text-red-400">
        {error}
      </div>
    )
  if (!tree)
    return (
      <div className="flex h-full items-center justify-center gap-2 text-xs text-muted-foreground">
        <Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading campaign…
      </div>
    )
  if (!runs.length)
    return (
      <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
        Campaign {campaignId} has no runs yet.
      </div>
    )

  const camp = tree.campaign
  return (
    <div className="relative flex h-full w-full flex-col overflow-hidden bg-background">
      <div className="flex items-center gap-3 border-b border-border px-3 py-1.5 text-xs">
        <span className="font-mono">{camp.name || camp.id}</span>
        {camp.name && (
          <span className="font-mono text-muted-foreground/60">{camp.id}</span>
        )}
        <span className="text-muted-foreground">{camp.status}</span>
        <span className="text-muted-foreground">·</span>
        <span className="text-muted-foreground">{runs.length} runs</span>
        {objMetric && (
          <>
            <span className="text-muted-foreground">·</span>
            <span className="text-muted-foreground">
              objective {objMetric} ({String(camp.objective?.goal ?? "max")})
            </span>
          </>
        )}
        <div className="ml-auto flex items-center gap-2">
          {Object.entries(VERDICT_COLOR).map(([v, c]) => (
            <span key={v} className="flex items-center gap-1 text-muted-foreground">
              <span className="inline-block h-2 w-2 rounded-full" style={{ background: c }} />
              {v}
            </span>
          ))}
        </div>
      </div>
      <ResizablePanelGroup
        orientation="vertical"
        className="min-h-0 flex-1"
      >
        <ResizablePanel defaultSize={40} minSize={15}>
          <div className="relative mx-3 mt-1 mb-1 h-[calc(100%-8px)] min-h-0 overflow-hidden rounded-lg border border-border/60 bg-card/40">
            <svg ref={svgRef} data-testid="campaign-graph"
                 className="h-full w-full" />
        {selRow && (
          <div className="absolute right-2 top-2 w-72 rounded-md border border-border bg-popover/95 p-3 text-xs shadow-lg backdrop-blur">
            <div className="mb-1 flex items-center justify-between">
              <span className="font-mono text-[11px]">{selRow.run_id}</span>
              <button
                className="text-muted-foreground hover:text-foreground"
                onClick={() => setSel(null)}
              >
                ✕
              </button>
            </div>
            <div className="grid grid-cols-2 gap-x-2 gap-y-0.5 text-muted-foreground">
              <span>status</span><span className="text-foreground">{selRow.status}</span>
              <span>verdict</span>
              <span style={{ color: VERDICT_COLOR[selRow.verdict] }}>
                {selRow.verdict}
              </span>
              <span>depth/iter</span>
              <span className="text-foreground">
                {selRow.depth} / {selRow.iteration}
                {selRow.replicate ? ` · rep ${selRow.replicate}` : ""}
              </span>
              {selRow.decided_by && (
                <>
                  <span>decided by</span>
                  <span className="text-foreground">{selRow.decided_by}</span>
                </>
              )}
              {selRow.from_node && (
                <>
                  <span>from node</span>
                  <span className="font-mono text-foreground">{selRow.from_node}</span>
                </>
              )}
            </div>
            {Object.keys(selRow.metrics).length > 0 && (
              <div className="mt-2 border-t border-border/50 pt-1.5">
                {Object.entries(selRow.metrics).map(([k, v]) => (
                  <div key={k} className="flex justify-between">
                    <span className="text-muted-foreground">{k}</span>
                    <span className="font-mono">{shortVal(v)}</span>
                  </div>
                ))}
              </div>
            )}
            {!!(selRow.delta?.changes as unknown[] | undefined)?.length && (
              <div className="mt-2 border-t border-border/50 pt-1.5">
                {(selRow.delta!.changes as { target: string; to: unknown }[]).map(
                  (c) => (
                    <div key={c.target} className="flex justify-between">
                      <span className="font-mono text-muted-foreground">
                        {c.target}
                      </span>
                      <span className="font-mono">{shortVal(c.to)}</span>
                    </div>
                  ),
                )}
              </div>
            )}
            {typeof selRow.decision?.rejected === "string" && (
              <div className="mt-2 border-t border-border/50 pt-1.5">
                <span className="text-[10px] uppercase tracking-wide text-[#fb923c]">
                  rerun rejected
                </span>
                <p className="mt-0.5 whitespace-pre-wrap break-all text-muted-foreground">
                  {String(selRow.decision.rejected)}
                </p>
              </div>
            )}
            <div className="mt-3 flex gap-1.5">
              <button
                disabled={busy || !selRow.from_node || !tree.ws}
                title={
                  selRow.from_node
                    ? "cast_from: re-run this node + its cone, resuming ancestors"
                    : "Root run has no restart point"
                }
                className={cn(
                  "flex flex-1 items-center justify-center gap-1 rounded border border-border px-2 py-1",
                  selRow.from_node && tree.ws
                    ? "hover:bg-accent"
                    : "opacity-40",
                )}
                onClick={() => void branch()}
              >
                <GitBranchPlus className="h-3 w-3" /> Branch
              </button>
              <button
                disabled={busy || !tree.ws}
                title="Bake this leaf's overrides into the .runbook as params"
                className={cn(
                  "flex flex-1 items-center justify-center gap-1 rounded border px-2 py-1",
                  promoteArm
                    ? "border-amber-500 bg-amber-500/15 text-amber-300"
                    : "border-border hover:bg-accent",
                  !tree.ws && "opacity-40",
                )}
                onClick={() => void promote()}
              >
                <Trophy className="h-3 w-3" />
                {promoteArm ? "Confirm write?" : "Promote"}
              </button>
            </div>
          </div>
          )}
          </div>
        </ResizablePanel>
        <ResizableHandle withHandle />
        <ResizablePanel defaultSize={60} minSize={20}>
          <div className="h-full overflow-y-auto p-3">
            <Card className="border-border/60">
              <CardHeader className="pb-2">
                <div className="flex items-center justify-between gap-2">
                  <CardTitle className="text-sm">Plots</CardTitle>
                  <button
                    onClick={() => void designPlots()}
                    disabled={aiBusy}
                    className="flex items-center gap-1 rounded-md border border-border/60 px-2 py-1 text-[10px] text-muted-foreground hover:bg-muted/50 hover:text-foreground disabled:opacity-50"
                    title="One AI call picks which params &amp; plots fit this campaign — saved, then rendered live"
                  >
                    {aiBusy
                      ? <Loader2 className="h-3 w-3 animate-spin" />
                      : <Sparkles className="h-3 w-3" />}
                    {plotSpec ? "Redesign with AI" : "Design with AI"}
                  </button>
                </div>
                <CardDescription className="text-xs">
                  {plotSpec
                    ? "AI-designed dashboard — spec saved on the campaign, re-rendered live as runs land."
                    : "Auto-derived from the campaign's tunables — or let AI pick the plots that fit this search."}
                </CardDescription>
              </CardHeader>
              <CardContent>
                <CampaignPlots tree={tree} spec={plotSpec} />
              </CardContent>
            </Card>
          </div>
        </ResizablePanel>
      </ResizablePanelGroup>
    </div>
  )
}
