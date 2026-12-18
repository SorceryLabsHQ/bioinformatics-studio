/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useEffect, useRef, useState, type ReactNode } from "react"
import { max, ticks } from "d3-array"
import { scaleLinear } from "d3-scale"
import { line as d3line } from "d3-shape"

/* measured-box helper — charts draw at real pixel size, so nothing
   ever stretches or warps */
function useSize<T extends HTMLElement = HTMLDivElement>() {
  const ref = useRef<T>(null)
  const [size, setSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 })
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const ro = new ResizeObserver(([entry]) =>
      setSize({ w: entry.contentRect.width, h: entry.contentRect.height }),
    )
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  return [ref, size] as const
}

const fmtTick = (v: number) =>
  Math.abs(v) >= 100 ? v.toFixed(0) : Math.abs(v) >= 10 ? v.toFixed(1) : v.toFixed(2)

/** consistent chart frame — title left, optional inline stats right,
    bordered like the DAG pane so the dashboard reads as panels */
export function ChartPanel({
  title,
  stat,
  children,
}: {
  title: ReactNode
  stat?: ReactNode
  children: ReactNode
}) {
  return (
    <div className="overflow-hidden rounded-md border border-border/60">
      <div className="flex items-baseline justify-between border-b border-border/60 px-2 py-1">
        <span className="text-[0.6rem] uppercase tracking-wide text-muted-foreground/70">
          {title}
        </span>
        {stat && (
          <span className="font-mono text-[0.6rem] text-muted-foreground">
            {stat}
          </span>
        )}
      </div>
      <div className="p-1.5">{children}</div>
    </div>
  )
}

/** score-per-iteration trajectory — d3 line chart rendered at the
    container's real size (no viewBox stretching). Hovering snaps to
    the nearest point: crosshair + a card with that iteration's
    score, status, latency and bound values. */
export function ScoreChart({
  data,
  height = 150,
}: {
  data: {
    i: number
    value: number
    /** hover detail rows — status, latency, bound candidates */
    lines?: [string, string][]
  }[]
  height?: number
}) {
  const [ref, { w }] = useSize()
  const [hot, setHot] = useState<number | null>(null)
  const m = { t: 8, r: 10, b: 18, l: 40 }
  const iw = Math.max(10, w - m.l - m.r)
  const ih = Math.max(10, height - m.t - m.b)

  const [lo, hi] = [
    Math.min(...data.map((d) => d.value)),
    Math.max(...data.map((d) => d.value)),
  ]
  const pad = Math.max((hi - lo) * 0.15, Math.abs(hi) * 0.05, 0.01)
  const x = scaleLinear()
    .domain([data[0].i, data[data.length - 1].i])
    .range([0, iw])
  const y = scaleLinear().domain([lo - pad, hi + pad]).nice().range([ih, 0])
  const path = d3line<{ i: number; value: number }>()
    .x((d) => x(d.i))
    .y((d) => y(d.value))(data)

  const yTicks = y.ticks(4)
  const xTicks = data.map((d) => d.i).filter((v) => w <= 0 || iw / data.length > 26 || v % Math.ceil(data.length / Math.floor(iw / 44)) === 0)
  const best = data.reduce((a, b) => (b.value < a.value ? b : a), data[0])
  const hd = hot == null ? null : data[hot]

  const onMove = (e: React.MouseEvent<SVGRectElement>) => {
    const px = e.clientX - e.currentTarget.getBoundingClientRect().left
    /* nearest data index by x — the crosshair snaps to a point, not
       the cursor */
    let k = 0
    for (let j = 1; j < data.length; j++)
      if (Math.abs(x(data[j].i) - px) < Math.abs(x(data[k].i) - px)) k = j
    setHot(k)
  }

  return (
    <div ref={ref} style={{ height }} className="relative w-full">
      {w > 0 && (
        <svg width={w} height={height} className="block">
          <g transform={`translate(${m.l},${m.t})`}>
            {yTicks.map((t) => (
              <g key={t}>
                <line x1={0} x2={iw} y1={y(t)} y2={y(t)}
                  className="stroke-border/60" strokeDasharray="2 3" />
                <text x={-6} y={y(t)} dy="0.32em" textAnchor="end"
                  className="fill-muted-foreground font-mono" fontSize={9}>
                  {fmtTick(t)}
                </text>
              </g>
            ))}
            {xTicks.map((t) => (
              <text key={t} x={x(t)} y={ih + 13} textAnchor="middle"
                className="fill-muted-foreground font-mono" fontSize={9}>
                {t}
              </text>
            ))}
            <line x1={0} x2={iw} y1={ih} y2={ih} className="stroke-border" />
            {path && (
              <path d={path} fill="none" className="stroke-primary"
                strokeWidth={1.5} strokeLinejoin="round" strokeLinecap="round" />
            )}
            {data.map((d, idx) => (
              <circle key={d.i} cx={x(d.i)} cy={y(d.value)}
                r={idx === hot ? 4 : d === best ? 3.5 : 2.5}
                className={idx === hot
                  ? "fill-primary stroke-background"
                  : "fill-primary"}
                strokeWidth={idx === hot ? 1.5 : 0} />
            ))}
            <text x={x(best.i)} y={y(best.value) - 7} textAnchor="middle"
              className="fill-primary font-mono" fontSize={9}>
              {fmtTick(best.value)}
            </text>
            {hd && (
              <line x1={x(hd.i)} x2={x(hd.i)} y1={0} y2={ih}
                className="stroke-foreground/30" strokeDasharray="2 2" />
            )}
            {/* hover capture — invisible rect owns the plot area */}
            <rect x={0} y={0} width={iw} height={ih} fill="transparent"
              onMouseMove={onMove} onMouseLeave={() => setHot(null)} />
          </g>
        </svg>
      )}
      {hd && (
        <div
          className="pointer-events-none absolute z-10 min-w-36 max-w-64 rounded-md border border-border/60 bg-popover px-2 py-1.5 font-mono text-micro shadow-md"
          style={{
            left: m.l + x(hd.i),
            top: m.t + y(hd.value),
            transform: `translate(${x(hd.i) > iw * 0.6 ? "calc(-100% - 8px)" : "8px"}, ${y(hd.value) < ih * 0.4 ? "8px" : "calc(-100% - 8px)"})`,
          }}
        >
          <div className="text-[0.65rem] font-medium text-foreground">
            it{hd.i} · {fmtTick(hd.value)}
          </div>
          {(hd.lines ?? []).map(([k, v]) => (
            <div key={k} className="flex gap-2 leading-snug">
              <span className="shrink-0 text-muted-foreground/70">{k}</span>
              <span className="min-w-0 break-all text-muted-foreground">
                {v}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

/** iteration latency — d3 column chart with ms axis */
export function LatencyChart({
  data,
  height = 120,
}: {
  data: { label: string; ms: number }[]
  height?: number
}) {
  const [ref, { w }] = useSize()
  const m = { t: 8, r: 10, b: 18, l: 40 }
  const iw = Math.max(10, w - m.l - m.r)
  const ih = Math.max(10, height - m.t - m.b)

  const hi = max(data, (d) => d.ms) ?? 1
  const x = scaleLinear().domain([-0.5, data.length - 0.5]).range([0, iw])
  const y = scaleLinear().domain([0, hi]).nice().range([ih, 0])
  const bw = Math.min(28, (iw / Math.max(1, data.length)) * 0.6)
  const yTicks = y.ticks(3)

  return (
    <div ref={ref} style={{ height }} className="w-full">
      {w > 0 && (
        <svg width={w} height={height} className="block">
          <g transform={`translate(${m.l},${m.t})`}>
            {yTicks.map((t) => (
              <g key={t}>
                <line x1={0} x2={iw} y1={y(t)} y2={y(t)}
                  className="stroke-border/60" strokeDasharray="2 3" />
                <text x={-6} y={y(t)} dy="0.32em" textAnchor="end"
                  className="fill-muted-foreground font-mono" fontSize={9}>
                  {t >= 1000 ? `${(t / 1000).toFixed(1)}s` : `${t}`}
                </text>
              </g>
            ))}
            <line x1={0} x2={iw} y1={ih} y2={ih} className="stroke-border" />
            {data.map((d, i) => (
              <g key={d.label}>
                <rect x={x(i) - bw / 2} y={y(d.ms)} width={bw}
                  height={ih - y(d.ms)} rx={2} className="fill-primary/60">
                  <title>{`${d.label} — ${d.ms}ms`}</title>
                </rect>
                <text x={x(i)} y={ih + 13} textAnchor="middle"
                  className="fill-muted-foreground font-mono" fontSize={9}>
                  {d.label}
                </text>
              </g>
            ))}
          </g>
        </svg>
      )}
    </div>
  )
}

/** score histogram — d3-binned affinity distribution */
export function Histogram({
  values,
  height = 110,
}: {
  values: number[]
  height?: number
}) {
  const [ref, { w }] = useSize()
  const m = { t: 8, r: 10, b: 18, l: 30 }
  const iw = Math.max(10, w - m.l - m.r)
  const ih = Math.max(10, height - m.t - m.b)

  const lo = Math.min(...values), hi = Math.max(...values)
  const bw = Math.max((hi - lo) * 0.02, 1e-9)
  const edges = ticks(lo - bw, hi + bw, Math.min(9, values.length))
  const bins = edges.slice(0, -1).map((e, i) => ({
    x0: e,
    x1: edges[i + 1],
    n: 0,
  }))
  for (const v of values) {
    const i = Math.min(bins.length - 1, Math.floor(((v - lo) / Math.max(hi - lo, 1e-9)) * bins.length))
    if (bins[i]) bins[i].n++
  }
  const x = scaleLinear().domain([edges[0] ?? lo, edges[edges.length - 1] ?? hi]).range([0, iw])
  const y = scaleLinear().domain([0, max(bins, (b) => b.n) ?? 1]).nice().range([ih, 0])
  const yTicks = y.ticks(2)

  return (
    <div ref={ref} style={{ height }} className="w-full">
      {w > 0 && (
        <svg width={w} height={height} className="block">
          <g transform={`translate(${m.l},${m.t})`}>
            {yTicks.map((t) => (
              <g key={t}>
                <line x1={0} x2={iw} y1={y(t)} y2={y(t)}
                  className="stroke-border/60" strokeDasharray="2 3" />
                <text x={-4} y={y(t)} dy="0.32em" textAnchor="end"
                  className="fill-muted-foreground font-mono" fontSize={9}>
                  {t}
                </text>
              </g>
            ))}
            <line x1={0} x2={iw} y1={ih} y2={ih} className="stroke-border" />
            {bins.map((b) => (
              <rect key={b.x0} x={x(b.x0)} y={y(b.n)}
                width={Math.max(1, x(b.x1) - x(b.x0) - 1)} height={ih - y(b.n)}
                rx={1.5} className="fill-primary/50">
                <title>{`${b.x0.toFixed(2)} … ${b.x1.toFixed(2)} · ${b.n}`}</title>
              </rect>
            ))}
            {[lo, hi].map((t, i) => (
              <text key={i} x={i === 0 ? 0 : iw} y={ih + 13}
                textAnchor={i === 0 ? "start" : "end"}
                className="fill-muted-foreground font-mono" fontSize={9}>
                {fmtTick(t)}
              </text>
            ))}
          </g>
        </svg>
      )}
    </div>
  )
}
