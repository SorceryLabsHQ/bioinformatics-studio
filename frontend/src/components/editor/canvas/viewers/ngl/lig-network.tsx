/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* LigNetwork — the 2D protein–ligand interaction diagram drawn inside
 * the NGL viewer's sidebar. Layout data comes precomputed from the
 * backend (prolif_runtime._network): RDKit draws the ligand, badges sit
 * on an ellipse at their anchor atoms' natural angles.
 *
 * Badges are draggable (contact lines follow) and clickable — a click
 * reports the residue's NGL sele upward so the 3D view highlights and
 * zooms to it; picking an annotated residue in 3D selects its badge
 * here via the `selected` prop.
 *
 * The panel is content-sized (viewBox aspect) — the toolbar zooms the
 * viewBox itself (wheel zooms at the cursor); when zoomed in, dragging
 * empty canvas pans instead of just clearing the selection. */

import { useCallback, useMemo, useRef, useState } from "react"
import { Minus, Plus, Maximize } from "lucide-react"
import {
  BADGE_TEXT,
  DIAGRAM_MUTED,
  DIAGRAM_TEXT,
  PANEL_BG,
  type ProlifNetwork,
} from "./prolif"

/** pull the inner markup out of RDKit's <svg>…</svg> so it embeds as a
 *  layer inside our svg root */
function svgInner(svg: string): string {
  const start = svg.indexOf(">", svg.indexOf("<svg"))
  const end = svg.lastIndexOf("</svg>")
  return start > 0 && end > start ? svg.slice(start + 1, end) : svg
}

/** view transform: scale about `center`, then translate by `pan` (all
 *  in viewBox units). zoom=1,pan=(0,0) reproduces the raw viewBox. */
function zoomedViewBox(
  vb: [number, number, number, number],
  zoom: number,
  pan: [number, number]
): [number, number, number, number] {
  const [vx, vy, vw, vh] = vb
  const w = vw / zoom
  const h = vh / zoom
  const cx = vx + vw / 2 + pan[0]
  const cy = vy + vh / 2 + pan[1]
  return [cx - w / 2, cy - h / 2, w, h]
}

export function LigNetwork({
  network,
  selected,
  onSelect,
}: {
  network: ProlifNetwork
  /** badge selected from the 3D side (or the diagram itself) */
  selected: string | null
  onSelect: (res: string | null, sele: string | null) => void
}) {
  const inner = useMemo(() => svgInner(network.mol_svg), [network.mol_svg])
  /* badge positions may move (drag) — links follow to the badge origin */
  const [pos, setPos] = useState<Record<string, [number, number]>>({})
  const [zoom, setZoom] = useState(1)
  const [pan, setPan] = useState<[number, number]>([0, 0])
  const dragRef = useRef<{
    res: string | null // null → panning empty canvas
    dx: number
    dy: number
    ox: number
    oy: number
    moved: number
    px: number // pointer px for pan deltas
    py: number
  } | null>(null)
  const svgRef = useRef<SVGSVGElement | null>(null)

  const [, , vw, vh] = network.viewBox
  const vb = zoomedViewBox(network.viewBox, zoom, pan)

  const toSvg = useCallback((e: { clientX: number; clientY: number }) => {
    const svg = svgRef.current
    if (!svg) return null
    const pt = new DOMPoint(e.clientX, e.clientY)
    const ctm = svg.getScreenCTM()
    return ctm ? pt.matrixTransform(ctm.inverse()) : null
  }, [])

  /* wheel zoom keeps the cursor's diagram point pinned — reads px scale
   * from the rect so the new pan lands under the mouse */
  const onWheel = (e: React.WheelEvent) => {
    const svg = svgRef.current
    if (!svg) return
    const next = Math.min(6, Math.max(0.5, zoom * Math.exp(-e.deltaY * 0.002)))
    if (next === zoom) return
    const rect = svg.getBoundingClientRect()
    const [vx0, vy0, w0, h0] = vb
    const fx = (e.clientX - rect.left) / rect.width
    const fy = (e.clientY - rect.top) / rect.height
    const ax = vx0 + fx * w0 // cursor's anchor in diagram units (old vb)
    const ay = vy0 + fy * h0
    const [nvx, nvy, nw, nh] = zoomedViewBox(network.viewBox, next, pan)
    setPan([
      pan[0] + (ax - (nvx + fx * nw)),
      pan[1] + (ay - (nvy + fy * nh)),
    ])
    setZoom(next)
  }

  const stepZoom = (dir: 1 | -1) =>
    setZoom((z) => Math.min(6, Math.max(0.5, z * (dir > 0 ? 1.25 : 0.8))))

  const resetZoom = () => {
    setZoom(1)
    setPan([0, 0])
  }

  const onPointerDown = (e: React.PointerEvent) => {
    const g = (e.target as Element).closest("[data-res]")
    const pt = toSvg(e)
    if (!pt) return
    if (!g) {
      // empty canvas — click clears the selection; the same press can
      // still drag-pan when zoomed
      onSelect(null, null)
      dragRef.current = {
        res: null, dx: 0, dy: 0, ox: pt.x, oy: pt.y, moved: 0,
        px: e.clientX, py: e.clientY,
      }
      ;(e.target as Element).setPointerCapture?.(e.pointerId)
      return
    }
    const res = (g as Element).getAttribute("data-res")!
    const [bx, by] = pos[res] ?? badgeAt(res)
    dragRef.current = { res, dx: pt.x - bx, dy: pt.y - by, ox: bx, oy: by, moved: 0, px: 0, py: 0 }
    ;(e.target as Element).setPointerCapture?.(e.pointerId)
    e.preventDefault()
  }

  const onPointerMove = (e: React.PointerEvent) => {
    const d = dragRef.current
    if (!d) return
    if (d.res === null) {
      // pan: pointer px → diagram units via the current screen scale
      const svg = svgRef.current
      if (!svg) return
      const rect = svg.getBoundingClientRect()
      const sx = (e.clientX - d.px) * (vb[2] / rect.width)
      const sy = (e.clientY - d.py) * (vb[3] / rect.height)
      d.moved = Math.max(d.moved, Math.hypot(sx, sy))
      setPan((p) => [p[0] - sx, p[1] - sy])
      d.px = e.clientX
      d.py = e.clientY
      return
    }
    const pt = toSvg(e)
    if (!pt) return
    const x = pt.x - d.dx
    const y = pt.y - d.dy
    d.moved = Math.max(d.moved, Math.hypot(x - d.ox, y - d.oy))
    setPos((p) => ({ ...p, [d.res!]: [x, y] }))
  }

  const onPointerUp = () => {
    const d = dragRef.current
    dragRef.current = null
    if (!d || d.res === null || d.moved >= 4) return
    const sele = network.info[d.res]?.sele ?? null
    onSelect(selected === d.res ? null : d.res, selected === d.res ? null : sele)
  }

  const badgeAt = (res: string): [number, number] => {
    const b = network.badges.find((x) => x.res === res)
    return b ? [b.x, b.y] : [0, 0]
  }

  const selInfo = selected ? network.info[selected] : null
  const zoomed = zoom !== 1 || pan[0] !== 0 || pan[1] !== 0

  return (
    <div className="relative" style={{ aspectRatio: `${vw} / ${vh}` }}>
      <svg
        ref={svgRef}
        className="block h-full w-full touch-none select-none"
        viewBox={vb.join(" ")}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onWheel={onWheel}
        role="img"
        aria-label="Ligand interaction diagram"
      >
        {/* white panel under everything — oversized so pan/zoom never
         *  exposes the backdrop */}
        <rect x={vb[0] - vw} y={vb[1] - vh} width={vw * 3} height={vh * 3} fill={PANEL_BG} />
        <g dangerouslySetInnerHTML={{ __html: inner }} />
        {/* contact lines above the molecule */}
        <g>
          {network.links.map((l, i) => {
            const [bx, by] = pos[l.res] ?? [l.x2, l.y2]
            return (
              <line
                key={i}
                x1={l.x1}
                y1={l.y1}
                x2={bx}
                y2={by}
                stroke={l.color}
                strokeWidth={2}
                strokeDasharray="7 5"
                strokeLinecap="round"
                opacity={!selected || l.res === selected ? 1 : 0.18}
              />
            )
          })}
        </g>
        {/* atom highlight rings — visible only for the selection */}
        <g pointerEvents="none">
          {network.rings.map((r, i) => (
            <circle
              key={i}
              cx={r.cx}
              cy={r.cy}
              r={10}
              fill="none"
              stroke={r.color}
              strokeWidth={3}
              opacity={r.res === selected ? 0.9 : 0}
            />
          ))}
        </g>
        {/* residue badges — draggable, click selects */}
        <g>
          {network.badges.map((b) => {
            const [bx, by] = pos[b.res] ?? [b.x, b.y]
            return (
              <g
                key={b.res}
                data-res={b.res}
                transform={`translate(${bx},${by})`}
                style={{ cursor: "grab" }}
                opacity={!selected || b.res === selected ? 1 : 0.18}
              >
                <rect
                  x={-b.w / 2}
                  y={-13}
                  width={b.w}
                  height={26}
                  rx={6}
                  fill={b.color}
                />
                <text
                  x={0}
                  y={4.5}
                  textAnchor="middle"
                  fontSize={14}
                  fontWeight="bold"
                  fill={BADGE_TEXT}
                >
                  {b.res}
                </text>
              </g>
            )
          })}
        </g>
        {/* legend strip */}
        <g>
          {network.legend.residues.map((l) => (
            <g key={l.name}>
              <rect x={l.x} y={l.y} width={l.w} height={20} rx={4} fill={l.color} />
              <text
                x={l.x + l.w / 2}
                y={l.y + 14}
                textAnchor="middle"
                fontSize={12}
                fill={BADGE_TEXT}
              >
                {l.name}
              </text>
            </g>
          ))}
          {network.legend.types.map((l) => (
            <g key={l.name}>
              <line
                x1={l.x}
                y1={l.y + 10}
                x2={l.x + 26}
                y2={l.y + 10}
                stroke={l.color}
                strokeWidth={2}
                strokeDasharray="7 5"
              />
              <text x={l.x + 32} y={l.y + 14} fontSize={12} fill={DIAGRAM_TEXT}>
                {l.name}
              </text>
            </g>
          ))}
        </g>
        {/* status line — the sele the 3D view applies (pinned to the
         *  current view so it stays on screen while zoomed) */}
        <text x={vb[0] + 14} y={vb[1] + 26} fontSize={15} fill={DIAGRAM_MUTED}>
          {selInfo
            ? `${selected} → "${selInfo.sele}"  ${selInfo.contacts
                .map(([t, d]) => `${t} ${d}Å`)
                .join(" · ")}`
            : "click a residue badge"}
        </text>
      </svg>
      {/* zoom controls — content zoom, not panel resize */}
      <div className="absolute bottom-1.5 right-1.5 flex items-center gap-0.5 rounded-md border border-border bg-background/90 p-0.5 shadow-sm">
        <button
          type="button"
          aria-label="Zoom out"
          className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
          onClick={() => stepZoom(-1)}
        >
          <Minus className="size-3" />
        </button>
        <button
          type="button"
          aria-label="Zoom in"
          className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
          onClick={() => stepZoom(1)}
        >
          <Plus className="size-3" />
        </button>
        {zoomed && (
          <button
            type="button"
            aria-label="Reset zoom"
            className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
            onClick={resetZoom}
          >
            <Maximize className="size-3" />
          </button>
        )}
      </div>
    </div>
  )
}
