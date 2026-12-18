/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* CampaignPlots — dashboard for one campaign.
 *
 * Two spec sources, same live binding:
 *  - persisted AI-designed spec (campaign.plot_spec) — the model picks
 *    WHICH targets/keys/metrics to plot ONCE; every render re-binds
 *    the spec to current run data, so new trials appear without
 *    another model call.
 *  - auto-derive fallback — when no spec exists the plot SET is
 *    computed from the campaign's own shape (objective trajectory +
 *    one sweep per tunable with ≥2 distinct tried values + verdicts).
 *
 * Charts are hand-rolled React SVG (no chart lib): linear scales,
 * nice ticks, theme-var colours — the same VERDICT_COLOR the graph
 * uses so a green point means 'kept' everywhere. */

import { useMemo } from "react"
import type {
  CampaignRunRow, CampaignTree, PlotSpec, PlotSpecItem,
} from "@/lib/api"

const VERDICT_COLOR: Record<string, string> = {
  kept: "#34d399",
  discarded: "#71717a",
  crashed: "#f87171",
  dead: "#a1a1aa",
  pending: "#60a5fa",
}

type Pt = { x: number; y: number; verdict: string; label?: string }

/* d3.ticks-lite — round step sizes so axis labels stay readable */
function ticks(min: number, max: number, count = 4): number[] {
  if (!isFinite(min) || !isFinite(max)) return []
  if (min === max) { min -= 1; max += 1 }
  const span = max - min
  const step0 = Math.pow(10, Math.floor(Math.log10(span / count)))
  const err = (span / count) / step0
  const step =
    err >= Math.sqrt(50) ? step0 * 10
    : err >= Math.sqrt(10) ? step0 * 5
    : err >= Math.sqrt(2) ? step0 * 2
    : step0
  const out: number[] = []
  for (let v = Math.ceil(min / step) * step; v <= max + 1e-9; v += step)
    out.push(+v.toPrecision(12))
  return out
}

function fmt(v: number): string {
  return Math.abs(v) >= 100 ? v.toFixed(0)
    : Math.abs(v) >= 1 ? String(Math.round(v * 100) / 100)
    : v.toPrecision(2)
}

/* ---- one mini chart ----------------------------------------------- */

const W = 320, H = 170
const M = { l: 40, r: 10, t: 8, b: 30 }

function XYPlot({
  pts, line, xCats, xLabel, yLabel,
}: {
  pts: Pt[]
  line?: Pt[]
  xCats?: string[]          // ordinal x — categorical params
  xLabel: string
  yLabel: string
}) {
  if (!pts.length && !line?.length) return null
  const all = [...pts, ...(line ?? [])]
  const xs = xCats ? all.map((p) => p.x) : all.map((p) => p.x)
  const ys = all.map((p) => p.y)
  const xMin = Math.min(...xs), xMax = Math.max(...xs)
  const yMin = Math.min(...ys), yMax = Math.max(...ys)
  const sx = (v: number) =>
    M.l + (xMax === xMin ? 0.5 : (v - xMin) / (xMax - xMin)) * (W - M.l - M.r)
  const sy = (v: number) =>
    H - M.b - (yMax === yMin ? 0.5 : (v - yMin) / (yMax - yMin)) * (H - M.t - M.b)
  const xt = xCats ? undefined : ticks(xMin, xMax, 4)
  const yt = ticks(yMin, yMax, 4)

  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="h-auto w-full">
      {yt.map((v) => (
        <g key={`y${v}`}>
          <line x1={M.l} x2={W - M.r} y1={sy(v)} y2={sy(v)}
                stroke="var(--border)" strokeOpacity={0.5} strokeWidth={0.6} />
          <text x={M.l - 4} y={sy(v) + 3} textAnchor="end" fontSize={8}
                fill="var(--muted-foreground)">{fmt(v)}</text>
        </g>
      ))}
      {xt?.map((v) => (
        <text key={`x${v}`} x={sx(v)} y={H - M.b + 12} textAnchor="middle"
              fontSize={8} fill="var(--muted-foreground)">{fmt(v)}</text>
      ))}
      {xCats?.map((c, i) => (
        <text key={`c${i}`} x={sx(i)} y={H - M.b + 11} textAnchor="middle"
              fontSize={7.5} fill="var(--muted-foreground)">{c}</text>
      ))}
      <line x1={M.l} x2={W - M.r} y1={H - M.b} y2={H - M.b}
            stroke="var(--border)" />
      <line x1={M.l} x2={M.l} y1={M.t} y2={H - M.b}
            stroke="var(--border)" />
      {line && line.length > 1 && (
        <polyline
          fill="none"
          stroke="var(--primary)"
          strokeWidth={1.4}
          strokeOpacity={0.85}
          points={line.map((p) => `${sx(p.x)},${sy(p.y)}`).join(" ")}
        />
      )}
      {pts.map((p, i) => (
        <circle key={i} cx={sx(p.x)} cy={sy(p.y)} r={3.5}
                fill={VERDICT_COLOR[p.verdict] ?? "#71717a"}
                fillOpacity={0.9}>
          <title>{p.label ?? `${xLabel}=${fmt(p.x)} ${yLabel}=${fmt(p.y)}`}</title>
        </circle>
      ))}
      <text x={W / 2} y={H - 4} textAnchor="middle" fontSize={8.5}
            fill="var(--muted-foreground)">{xLabel}</text>
      <text x={10} y={M.t + 4} fontSize={8.5}
            fill="var(--muted-foreground)">{yLabel}</text>
    </svg>
  )
}

function PlotCard({ title, children }: {
  title: string
  children: React.ReactNode
}) {
  return (
    <div className="rounded-md border border-border/60 bg-card/60 p-2">
      <div className="mb-1 truncate text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
        {title}
      </div>
      {children}
    </div>
  )
}

/* ---- derivations ---------------------------------------------------- */

function overridesOf(r: CampaignRunRow): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const c of (r.delta?.changes as { target: string; to: unknown }[]) ?? [])
    out[c.target] = c.to
  return out
}

type SweepData = { pts: Pt[]; cats?: string[]; numeric: boolean }

/* resolve a {target, key?} binding against run overrides — key pulls
 * one field out of a dict-valued param (n_params.value.lr → 'lr') */
function sweepRows(
  runs: CampaignRunRow[], target: string, key: string | undefined,
  metric: string,
): { val: unknown; y: number; verdict: string }[] {
  const rows: { val: unknown; y: number; verdict: string }[] = []
  for (const r of runs) {
    const m = r.metrics[metric]
    if (m === undefined) continue
    const ov = overridesOf(r)
    if (!(target in ov)) continue
    let v = ov[target]
    if (key !== undefined) {
      if (typeof v !== "object" || v === null ||
          !(key in (v as Record<string, unknown>))) continue
      v = (v as Record<string, unknown>)[key]
    }
    rows.push({ val: v, y: m, verdict: r.verdict })
  }
  return rows
}

function toSweep(
  target: string, key: string | undefined,
  rows: { val: unknown; y: number; verdict: string }[],
  metric: string, requireDistinct = true,
): SweepData | null {
  const distinct = new Set(rows.map((r) => JSON.stringify(r.val)))
  if (requireDistinct && distinct.size < 2) return null
  const numeric = rows.length > 0 &&
    rows.every((r) => typeof r.val === "number")
  const name = key ?? target
  if (numeric) {
    return {
      numeric: true,
      pts: rows.map((r) => ({
        x: r.val as number, y: r.y, verdict: r.verdict,
        label: `${name}=${r.val} → ${metric}=${r.y}`,
      })),
    }
  }
  const dset = [...distinct]
  const cats = dset.map((s) => {
    const v = JSON.parse(s) as unknown
    const t = typeof v === "object" && v !== null
      ? JSON.stringify(v) : String(v)
    return t.length > 9 ? t.slice(0, 8) + "…" : t
  })
  const catIdx = new Map(dset.map((s, i) => [s, i]))
  return {
    numeric: false, cats,
    pts: rows.map((r) => ({
      x: catIdx.get(JSON.stringify(r.val))!,
      y: r.y, verdict: r.verdict,
      label: `${name}=${JSON.stringify(r.val)} → ${metric}=${r.y}`,
    })),
  }
}

type Card =
  | { kind: "xy"; key: string; title: string; pts: Pt[]; line?: Pt[]
      xCats?: string[]; xLabel: string; yLabel: string }

export function CampaignPlots({
  tree, spec,
}: { tree: CampaignTree; spec?: PlotSpec | null }) {
  const runs = useMemo(
    () => (tree.runs ?? []).filter(
      (r) => !r.run_id.startsWith("pending_") && r.status === "completed"),
    [tree],
  )
  const obj = tree.campaign.objective ?? {}
  const metric = obj.metric ? String(obj.metric) : null
  const goal = String(obj.goal ?? "max")

  /* one derivation, two spec sources — each card is a data BINDING
   * recomputed from current runs on every render */
  const cards = useMemo(() => {
    const out: Card[] = []
    const traj = (m: string, title?: string): Card | null => {
      const scored = runs
        .filter((r) => r.metrics[m] !== undefined)
        .map((r, i) => ({
          x: r.iteration ?? i,
          y: r.metrics[m],
          verdict: r.verdict,
          label: `${r.run_id}\niteration ${r.iteration} · ${m}=${r.metrics[m]}`,
        }))
        .sort((a, b) => a.x - b.x)
      if (!scored.length) return null
      let b: number | null = null
      const env = scored.map((p) => {
        b = b === null ? p.y
          : goal === "min" ? Math.min(b, p.y) : Math.max(b, p.y)
        return { x: p.x, y: b, verdict: "kept" }
      })
      return {
        kind: "xy", key: `traj:${m}`,
        title: title ?? `${m} trajectory · ${goal}`,
        pts: scored, line: env, xLabel: "iteration", yLabel: m,
      }
    }
    const sweep = (item: PlotSpecItem): Card | null => {
      const m = item.metric ?? metric
      if (!m || !item.target) return null
      const s = toSweep(
        item.target, item.key,
        sweepRows(runs, item.target, item.key, m), m,
        /* a spec-pinned sweep renders even at <2 distinct values —
         * the binding is the contract; data fills in as runs land */
        spec == null,
      )
      if (!s) return null
      const xLabel = item.key ?? item.target.split(".").pop() ?? item.target
      return {
        kind: "xy",
        key: `sw:${item.target}:${item.key ?? ""}:${m}`,
        title: item.title ??
          `sweep · ${item.key ? `${item.target}.${item.key}` : item.target}`,
        pts: s.pts, xCats: s.cats, xLabel, yLabel: m,
      }
    }
    if (spec?.plots?.length) {
      /* persisted AI design — render exactly what the spec binds;
       * kinds we no longer render (or never knew) skip silently */
      for (const item of spec.plots) {
        const c = item.kind === "trajectory"
          ? traj(item.metric ?? metric ?? "", item.title)
          : item.kind === "sweep"
            ? sweep(item)
            : null
        if (c) out.push(c)
      }
      return out
    }

    /* auto-derive fallback — the campaign's own shape decides */
    if (metric) {
      const t = traj(metric)
      if (t) out.push(t)
      const byTarget = new Map<
        string, { val: unknown; y: number; verdict: string }[]>()
      for (const r of runs) {
        if (r.metrics[metric] === undefined) continue
        for (const [tg, v] of Object.entries(overridesOf(r))) {
          const l = byTarget.get(tg) ?? []
          l.push({ val: v, y: r.metrics[metric], verdict: r.verdict })
          byTarget.set(tg, l)
        }
      }
      [...byTarget]
        .sort((a, b) => b[1].length - a[1].length)
        .slice(0, 6)
        .forEach(([tg, rows]) => {
          const s = toSweep(tg, undefined, rows, metric)
          if (s) out.push({
            kind: "xy", key: `sw:${tg}`,
            title: `sweep · ${tg}`,
            pts: s.pts, xCats: s.cats,
            xLabel: tg.split(".").pop() ?? tg, yLabel: metric,
          })
        })
    }
    return out
  }, [runs, metric, goal, spec])

  if (!cards.length)
    return (
      <div className="flex h-40 items-center justify-center rounded-md border border-dashed border-border/60 text-xs text-muted-foreground">
        No scored runs yet — plots appear as iterations complete.
      </div>
    )

  return (
    <div className="grid grid-cols-1 gap-2 xl:grid-cols-2">
      {cards.map((c) => (
        <PlotCard key={c.key} title={c.title}>
          <XYPlot pts={c.pts} line={c.line} xCats={c.xCats}
                  xLabel={c.xLabel} yLabel={c.yLabel} />
        </PlotCard>
      ))}
    </div>
  )
}
