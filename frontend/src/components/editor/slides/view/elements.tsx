/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Element renderers — pure presentational: one absolutely-positioned
 * div per element, transform carries rotate/flip. Pointer interaction
 * lives in the stage (selection) and RichText (inline edit). */

import { useContext, useEffect, useRef, useState, type CSSProperties } from "react"
import type {
  SlideElement, TextParagraph, Fill, Outline, ShapeKind, Shadow,
  ImageEl,
} from "../model/types"
import { useSlides } from "../store"
import { tableEdit } from "../model/ops"
import { EditCtx } from "./ctx"

export function fillCss(f?: Fill): CSSProperties {
  if (!f || f.type === "none") return {}
  if (f.type === "solid" && f.color) return { background: f.color }
  if (f.type === "gradient" && f.stops?.length) {
    const stops = f.stops.map((s) => `${s.color} ${s.pos * 100}%`).join(", ")
    return f.gradientType === "radial"
      ? { background: `radial-gradient(${stops})` }
      : { background: `linear-gradient(${(f.angle ?? 90) + 90}deg, ${stops})` }
  }
  return {}
}

export function outlineCss(o?: Outline): CSSProperties {
  if (!o?.color || !o.width) return {}
  return { outline: `${o.width}px ${o.style ?? "solid"} ${o.color}`, outlineOffset: -o.width / 2 }
}

export function shadowCss(s?: Shadow): CSSProperties {
  if (!s) return {}
  return { filter: `drop-shadow(${s.offsetX}px ${s.offsetY}px ${s.blur}px ${s.color})` }
}

export const elBox = (e: SlideElement): CSSProperties => ({
  position: "absolute",
  left: e.left, top: e.top, width: e.width, height: e.height,
  transform: `rotate(${e.rotate}deg)${e.flipH ? " scaleX(-1)" : ""}${e.flipV ? " scaleY(-1)" : ""}`,
  opacity: e.opacity ?? 1,
  display: e.hidden ? "none" : undefined,
})

/* preset shape SVG paths in a 0..100 viewBox — keeps shape rendering
 * dependency-free and export-agnostic */
const SHAPE_PATHS: Partial<Record<ShapeKind, string>> = {
  rect: "M0 0H100V100H0Z",
  roundRect: "M12 0H88Q100 0 100 12V88Q100 100 88 100H12Q0 100 0 88V12Q0 0 12 0Z",
  ellipse: "M50 0A50 50 0 1 0 50 100A50 50 0 1 0 50 0Z",
  triangle: "M50 0L100 100H0Z",
  rtTriangle: "M0 0L100 100H0Z",
  diamond: "M50 0L100 50L50 100L0 50Z",
  parallelogram: "M25 0H100L75 100H0Z",
  trapezoid: "M20 0H80L100 100H0Z",
  pentagon: "M50 0L100 38L81 100H19L0 38Z",
  hexagon: "M25 0H75L100 50L75 100H25L0 50Z",
  octagon: "M29 0H71L100 29V71L71 100H29L0 71V29Z",
  star5: "M50 0L61 35H98L68 57L79 92L50 70L21 92L32 57L2 35H39Z",
  chevron: "M0 0H75L100 50L75 100H0L25 50Z",
  arrow: "M0 30H60V5L100 50L60 95V70H0Z",
  arrowLeft: "M100 30H40V5L0 50L40 95V70H100Z",
  arrowUp: "M30 100V40H5L50 0L95 40H70V100Z",
  arrowDown: "M30 0V60H5L50 100L95 60H70V0Z",
  arrowBoth: "M0 50L25 25V40H75V25L100 50L75 75V60H25V75Z",
  donut: "M50 0A50 50 0 1 0 50 100A50 50 0 1 0 50 0ZM50 25A25 25 0 1 1 50 75A25 25 0 1 1 50 25Z",
  plus: "M35 0H65V35H100V65H65V100H35V65H0V35H35Z",
  heart: "M50 90C20 60 0 45 0 25C0 8 15 0 28 0C38 0 46 5 50 13C54 5 62 0 72 0C85 0 100 8 100 25C100 45 80 60 50 90Z",
  cloud: "M25 75A20 20 0 0 1 25 40A25 25 0 0 1 72 30A18 18 0 0 1 95 55A15 15 0 0 1 85 75Z",
  can: "M10 0H90V100H10ZM10 0C10 -12 90 -12 90 0C90 12 10 12 10 0Z",
}

function RunText({ paragraphs, color }: { paragraphs: TextParagraph[]; color?: string }) {
  return (
    <>
      {paragraphs.map((p, i) => (
        <div
          key={i}
          style={{
            textAlign: p.align ?? undefined,
            lineHeight: p.lineHeight,
            marginBottom: p.spaceAfter ? p.spaceAfter * 1.333 : undefined,
            paddingLeft: p.bullet ? 14 : undefined,
          }}
        >
          {p.bullet && <span style={{ position: "absolute", marginLeft: -14 }}>•</span>}
          {p.runs.map((r, j) => (
            <span
              key={j}
              style={{
                fontWeight: r.bold ? 700 : undefined,
                fontStyle: r.italic ? "italic" : undefined,
                textDecoration: [
                  r.underline ? "underline" : "", r.strike ? "line-through" : "",
                ].filter(Boolean).join(" ") || undefined,
                color: r.color ?? color,
                fontSize: r.fontSize ? r.fontSize * 1.333 : undefined,
                fontFamily: r.fontFamily,
              }}
            >
              {r.text || (i === paragraphs.length - 1 && j === p.runs.length - 1 ? " " : "")}
            </span>
          ))}
        </div>
      ))}
    </>
  )
}

/** image renderer — honors el.crop (OOXML srcRect semantics: the crop
 *  region maps into the element box per sizing). Crop needs the image's
 *  natural aspect for cover/contain, so measure on load. */
function ImgEl({ el }: { el: ImageEl }) {
  const [nat, setNat] = useState<{ w: number; h: number }>()
  const c = el.crop
  const hasCrop = c && (c.l !== 0 || c.t !== 0 || c.r !== 0 || c.b !== 0)

  let st: CSSProperties
  if (!hasCrop || !nat) {
    /* un-cropped (or not yet measured — transient) — plain object-fit */
    st = {
      width: "100%", height: "100%",
      objectFit: el.sizing === "stretch" ? "fill" : el.sizing,
      objectPosition: "center",
    }
  } else {
    const rw = Math.max(0.001, 1 - c.l - c.r)
    const rh = Math.max(0.001, 1 - c.t - c.b)
    const regW = rw * nat.w, regH = rh * nat.h
    /* scale the source so the crop region covers/fits/fills the box,
     * then position the region's center on the box's center */
    const sx =
      el.sizing === "stretch" ? el.width / regW
        : el.sizing === "cover" ? Math.max(el.width / regW, el.height / regH)
        : Math.min(el.width / regW, el.height / regH)
    const sy = el.sizing === "stretch" ? el.height / regH : sx
    const imgW = nat.w * sx, imgH = nat.h * sy
    st = {
      position: "absolute",
      width: imgW, height: imgH,
      left: el.width / 2 - (c.l + rw / 2) * imgW,
      top: el.height / 2 - (c.t + rh / 2) * imgH,
      objectFit: "fill",
    }
  }
  return (
    <img
      src={el.src} alt="" draggable={false}
      onLoad={(e) => {
        const im = e.currentTarget
        if (im.naturalWidth && !nat) setNat({ w: im.naturalWidth, h: im.naturalHeight })
      }}
      style={st}
    />
  )
}

export function ElementView({ el }: { el: SlideElement }) {
  const style = elBox(el)
  switch (el.type) {
    case "text":
      return (
        <div
          data-elid={el.id}
          style={{
            ...style, ...fillCss(el.fill), ...outlineCss(el.outline), ...shadowCss(el.shadow),
            /* hidden → display:none (elBox) — don't let the layout
             * display:flex below resurrect it */
            display: el.hidden ? "none" : "flex", flexDirection: "column",
            justifyContent: el.valign === "middle" ? "center" : el.valign === "bottom" ? "flex-end" : "flex-start",
            padding: el.padding ?? 4, overflow: "hidden",
            fontSize: (el.fontSize ?? 18) * 1.333, color: el.color, textAlign: el.align ?? "left",
            fontFamily: el.fontFamily,
          }}
        >
          <RunText paragraphs={el.paragraphs} color={el.color} />
        </div>
      )
    case "shape": {
      const d = el.path ?? SHAPE_PATHS[el.shape] ?? SHAPE_PATHS.rect!
      return (
        <div data-elid={el.id} style={{ ...style, ...shadowCss(el.shadow) }}>
          <svg
            viewBox="0 0 100 100" preserveAspectRatio="none"
            style={{ position: "absolute", inset: 0, width: "100%", height: "100%" }}
          >
            <path
              d={d} vectorEffect="non-scaling-stroke"
              fill={fillCss(el.fill).background as string ?? "none"}
              stroke={el.outline?.color} strokeWidth={el.outline?.width}
              strokeDasharray={el.outline?.style === "dashed" ? "6 4" : el.outline?.style === "dotted" ? "2 3" : undefined}
            />
          </svg>
          {el.paragraphs && (
            <div
              style={{
                position: "absolute", inset: 0, display: "flex", flexDirection: "column",
                justifyContent: el.valign === "bottom" ? "flex-end" : el.valign === "top" ? "flex-start" : "center",
                padding: el.padding ?? 6, overflow: "hidden",
                fontSize: (el.fontSize ?? 18) * 1.333, color: el.color, textAlign: el.align ?? "center",
              }}
            >
              <RunText paragraphs={el.paragraphs} color={el.color} />
            </div>
          )}
        </div>
      )
    }
    case "image":
      return (
        <div data-elid={el.id} style={{ ...style, overflow: "hidden" }}>
          <ImgEl el={el} />
        </div>
      )
    case "line": {
      const pad = Math.max(4, el.lineWidth * 3)
      const nx = (v: number) => ((v - el.left) / Math.max(1, el.width)) * 100
      const ny = (v: number) => ((v - el.top) / Math.max(1, el.height)) * 100
      const dash = el.style === "dashed" ? "8 5" : el.style === "dotted" ? "2 4" : undefined
      const marker = (pos: "start" | "end", t?: string) =>
        t && t !== "none" ? (
          <marker
            id={`${el.id}-${pos}`} markerWidth="8" markerHeight="8"
            refX={pos === "end" ? "7" : "1"} refY="4" orient="auto-start-reverse"
          >
            {t === "oval"
              ? <circle cx="4" cy="4" r="3" fill={el.color} />
              : <path d={pos === "end" ? "M0 0L8 4L0 8Z" : "M8 0L0 4L8 8Z"} fill={el.color} />}
          </marker>
        ) : null
      return (
        <div data-elid={el.id} style={{ ...style, margin: -pad, padding: pad }}>
          <svg
            viewBox={`0 0 100 100`} preserveAspectRatio="none"
            style={{ position: "absolute", inset: pad, width: el.width, height: el.height }}
          >
            <defs>{marker("start", el.arrowStart)}{marker("end", el.arrowEnd)}</defs>
            <line
              x1={nx(el.x1)} y1={ny(el.y1)} x2={nx(el.x2)} y2={ny(el.y2)}
              stroke={el.color} strokeWidth={el.lineWidth} strokeDasharray={dash}
              vectorEffect="non-scaling-stroke"
              markerStart={el.arrowStart && el.arrowStart !== "none" ? `url(#${el.id}-start)` : undefined}
              markerEnd={el.arrowEnd && el.arrowEnd !== "none" ? `url(#${el.id}-end)` : undefined}
            />
          </svg>
        </div>
      )
    }
    case "table":
      return <TableView el={el} style={style} />
    case "video":
      /* first frame as the poster (preload=metadata) — pointerEvents
       * off so the element still drags/selects like any other */
      return (
        <div
          data-elid={el.id}
          style={{ ...style, overflow: "hidden", background: "#000" }}
        >
          <video
            src={el.src} preload="metadata" muted playsInline
            style={{
              width: "100%", height: "100%", objectFit: "cover",
              pointerEvents: "none", display: "block",
            }}
          />
        </div>
      )
    case "audio":
      return (
        <div
          data-elid={el.id}
          style={{
            ...style,
            display: el.hidden ? "none" : "flex", alignItems: "center",
            gap: 8, padding: "0 10px", background: "#1f2937",
            borderRadius: 6, color: "#e5e7eb", fontSize: 11,
            overflow: "hidden",
          }}
        >
          <svg width="16" height="14" viewBox="0 0 16 14" style={{ flexShrink: 0 }}>
            {[1, 5, 9, 13].map((x, i) => (
              <rect key={x} x={x} y={[4, 0, 2, 5][i]} width="2" height={[6, 14, 10, 4][i]} rx="1" fill="currentColor" />
            ))}
          </svg>
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {el.name ?? "audio"}
          </span>
        </div>
      )
    case "placeholder":
      return (
        <div
          data-elid={el.id}
          style={{
            ...style,
            display: el.hidden ? "none" : "flex", alignItems: "center", justifyContent: "center",
            background: "#f3f4f6", outline: "1px dashed #d1d5db",
            color: "#6b7280", fontSize: 11, fontStyle: "italic",
            padding: 8, textAlign: "center", overflow: "hidden",
          }}
        >
          {el.label}
        </div>
      )
  }
}

/** collapsed-caret position inside a td — used by ArrowLeft/Right so
 *  they only hop cells once the caret runs out of text */
function caretEdge(td: HTMLElement): "start" | "end" | undefined {
  const sel = window.getSelection()
  if (!sel?.rangeCount) return undefined
  const r0 = sel.getRangeAt(0)
  if (!r0.collapsed || !td.contains(r0.startContainer)) return undefined
  const pre = r0.cloneRange()
  pre.selectNodeContents(td)
  pre.setEnd(r0.startContainer, r0.startOffset)
  if (!pre.toString().length) return "start"
  const post = r0.cloneRange()
  post.selectNodeContents(td)
  post.setStart(r0.startContainer, r0.startOffset)
  if (!post.toString().length) return "end"
  return undefined
}

function TableView({
  el,
  style,
}: {
  el: Extract<SlideElement, { type: "table" }>
  style: CSSProperties
}) {
  const ws = el.colWidths
  const hs = el.rowHeights
  const ctx = useContext(EditCtx)
  const editing = useSlides((s) => s.docs[ctx.tabId]?.editingElId === el.id)
  const selected = useSlides((s) => !!s.docs[ctx.tabId]?.elIds.includes(el.id))
  const cellSel = useSlides((s) => s.docs[ctx.tabId]?.cellSel)
  const tds = useRef<Record<string, HTMLTableCellElement>>({})

  /* focus follows cellSel — arrow/tab navigation just updates the
   * selection and this lands the caret. Skips when the td already has
   * focus so a plain click doesn't reset the user's caret */
  useEffect(() => {
    if (!editing || !cellSel) return
    const td = tds.current[`${cellSel.r}:${cellSel.c}`]
    if (!td || document.activeElement === td) return
    td.focus()
    const sel = window.getSelection()
    if (sel) {
      const r = document.createRange()
      r.selectNodeContents(td)
      r.collapse(false)
      sel.removeAllRanges()
      sel.addRange(r)
    }
  }, [editing, cellSel])

  /* visible cells in row-major order — nav skips covered span cells */
  const cells: { r: number; c: number }[] = []
  el.rows.forEach((row, r) =>
    row.forEach((c, ci) => {
      if (!c.covered) cells.push({ r, c: ci })
    })
  )
  const idx = cells.findIndex((x) => x.r === cellSel?.r && x.c === cellSel?.c)
  const cur = idx >= 0 ? cells[idx] : undefined
  const go = (p?: { r: number; c: number }) => {
    if (p) useSlides.getState().setCell(ctx.tabId, p)
  }
  const below = () => cur && cells.find((x) => x.r > cur.r && x.c === cur.c)
  const above = () =>
    cur && [...cells].reverse().find((x) => x.r < cur.r && x.c === cur.c)

  const onCellKey = (e: React.KeyboardEvent, td: HTMLElement) => {
    if (!cur) return
    const k = e.key
    if (k === "Tab") {
      e.preventDefault()
      go(cells[idx + (e.shiftKey ? -1 : 1)])
    } else if (k === "ArrowDown" || k === "Enter") {
      const t = below()
      if (t) { e.preventDefault(); go(t) }
    } else if (k === "ArrowUp") {
      const t = above()
      if (t) { e.preventDefault(); go(t) }
    } else if (k === "ArrowLeft" && caretEdge(td) === "start") {
      e.preventDefault()
      go(cells[idx - 1])
    } else if (k === "ArrowRight" && caretEdge(td) === "end") {
      e.preventDefault()
      go(cells[idx + 1])
    }
  }

  /* row/column boundary drag — interior borders move the boundary,
   * the table's outer bottom/right edges grow it */
  const grabBorder = (e: React.PointerEvent, axis: "row" | "col", i: number, edge: boolean) => {
    e.preventDefault()
    e.stopPropagation()
    const st = useSlides.getState()
    const p0 = axis === "row" ? e.clientY : e.clientX
    const base = axis === "row" ? hs[i] * el.height : ws[i] * el.width
    const move = (ev: PointerEvent) => {
      const d = ((axis === "row" ? ev.clientY : ev.clientX) - p0) / ctx.scale
      st.mutate(ctx.tabId, (dd) =>
        tableEdit(dd, ctx.slideId, el.id,
          axis === "row"
            ? edge ? { kind: "rowSize", r: i, px: base + d } : { kind: "rowBorder", r: i, px: base + d }
            : edge ? { kind: "colSize", c: i, px: base + d } : { kind: "colBorder", c: i, px: base + d }
        ), false)
    }
    const up = () => {
      window.removeEventListener("pointermove", move)
      window.removeEventListener("pointerup", up)
      st.commit(ctx.tabId)
    }
    window.addEventListener("pointermove", move)
    window.addEventListener("pointerup", up)
  }

  /* cumulative boundary positions in el-box px */
  const rowBounds: number[] = []
  const colBounds: number[] = []
  {
    let y = 0
    for (let i = 0; i < hs.length - 1; i++) rowBounds.push((y += hs[i] * el.height))
    let x = 0
    for (let i = 0; i < ws.length - 1; i++) colBounds.push((x += ws[i] * el.width))
  }
  const grab = 6 / ctx.scale

  return (
        <div data-elid={el.id} style={style}>
          {/* border drag strips — visible whenever the table is
           * selected, not just in cell-edit mode. Interior strips move
           * the boundary; the outer bottom/right edges grow the table
           * (edit mode only — the stage's element handles own those
           * edges when merely selected) */}
          {(editing || selected) && (
            <>
              {rowBounds.map((y, i) => (
                <div
                  key={`rb${i}`}
                  onPointerDown={(e) => grabBorder(e, "row", i, false)}
                  style={{
                    position: "absolute", left: 0, right: 0, zIndex: 2,
                    top: y - grab / 2, height: grab, cursor: "ns-resize",
                  }}
                />
              ))}
              {editing && (
                <div
                  onPointerDown={(e) => grabBorder(e, "row", hs.length - 1, true)}
                  style={{
                    position: "absolute", left: 0, right: 0, zIndex: 2,
                    top: el.height - grab / 2, height: grab, cursor: "ns-resize",
                  }}
                />
              )}
              {colBounds.map((x, i) => (
                <div
                  key={`cb${i}`}
                  onPointerDown={(e) => grabBorder(e, "col", i, false)}
                  style={{
                    position: "absolute", top: 0, bottom: 0, zIndex: 2,
                    left: x - grab / 2, width: grab, cursor: "ew-resize",
                  }}
                />
              ))}
              {editing && (
                <div
                  onPointerDown={(e) => grabBorder(e, "col", ws.length - 1, true)}
                  style={{
                    position: "absolute", top: 0, bottom: 0, zIndex: 2,
                    left: el.width - grab / 2, width: grab, cursor: "ew-resize",
                  }}
                />
              )}
            </>
          )}
          <table
            style={{
              width: "100%", height: "100%", borderCollapse: "collapse",
              tableLayout: "fixed", fontSize: (el.fontSize ?? 14) * 1.333,
              color: el.color, fontFamily: el.fontFamily,
            }}
          >
            <colgroup>
              {ws.map((w, i) => <col key={i} style={{ width: `${w * 100}%` }} />)}
            </colgroup>
            <tbody>
              {el.rows.map((row, ri) => (
                <tr key={ri} style={{ height: `${(hs[ri] ?? 1 / el.rows.length) * 100}%` }}>
                  {row.map((c, ci) =>
                    c.covered ? null : (
                      <td
                        key={ci} colSpan={c.colspan} rowSpan={c.rowspan}
                        ref={(n) => {
                          const k = `${ri}:${ci}`
                          if (n) tds.current[k] = n
                          else delete tds.current[k]
                        }}
                        contentEditable={editing}
                        suppressContentEditableWarning
                        onKeyDown={(e) => {
                          if (editing) onCellKey(e, e.currentTarget)
                        }}
                        style={{
                          background: c.fill, color: c.color ?? el.color,
                          fontWeight: c.bold ? 700 : undefined,
                          fontStyle: c.italic ? "italic" : undefined,
                          fontSize: c.fontSize ? c.fontSize * 1.333 : undefined,
                          textAlign: c.align ?? "left", padding: "2px 6px",
                          cursor: editing ? "text" : undefined,
                          outline:
                            editing && cellSel?.r === ri && cellSel?.c === ci
                              ? "1.5px solid var(--primary, #4f8ff7)"
                              : undefined,
                          border: el.border?.color
                            ? `${el.border.width ?? 1}px ${el.border.style ?? "solid"} ${el.border.color}`
                            : "1px solid #9ca3af",
                          overflow: "hidden", wordBreak: "break-word",
                        }}
                        onDoubleClick={(e) => {
                          e.stopPropagation()
                          const st = useSlides.getState()
                          st.setEditing(ctx.tabId, el.id)
                          st.setCell(ctx.tabId, { r: ri, c: ci })
                          ;(e.target as HTMLElement).focus()
                        }}
                        onFocus={() =>
                          useSlides.getState().setCell(ctx.tabId, { r: ri, c: ci })
                        }
                        onBlur={(e) => {
                          if (!editing) return
                          const text = (e.target as HTMLElement).innerText
                          if (text !== c.text)
                            useSlides
                              .getState()
                              .mutate(ctx.tabId, (d) =>
                                tableEdit(d, ctx.slideId, el.id, {
                                  kind: "cell", r: ri, c: ci, text,
                                })
                              )
                        }}
                      >
                        {c.text}
                      </td>
                    )
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )
}
