/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Slide stage — renders the active slide at deck.size scaled by zoom,
 * and owns all pointer interaction: click/shift select, rubber-band,
 * move, 8-handle resize, rotate handle. Transient drag updates go
 * through mutate(commit=false); pointer-up commits once. */

import { useCallback, useEffect, useRef, useState } from "react"
import { createPortal } from "react-dom"
import type { CSSProperties, DragEvent as RDE, PointerEvent as RPE } from "react"
import { toast } from "sonner"
import { api } from "@/lib/api"
import { useSlides } from "../store"
import type { SlideElement } from "../model/types"
import { makeImage, makeText, tableEdit, deleteElements, reorderElements, uid } from "../model/ops"
import { clipSet } from "../model/clipboard"
import { ElementView } from "./elements"
import { EditCtx } from "./ctx"
import {
  boundsOf, hitTest, normalizeRect, rectsIntersect, resizeRect,
  snapDelta, type HandleId, HANDLES, type Rect,
} from "./geometry"


const HANDLE: Record<HandleId, { x: number; y: number; cur: string }> = {
  nw: { x: 0, y: 0, cur: "nwse-resize" }, n: { x: 0.5, y: 0, cur: "ns-resize" },
  ne: { x: 1, y: 0, cur: "nesw-resize" }, e: { x: 1, y: 0.5, cur: "ew-resize" },
  se: { x: 1, y: 1, cur: "nwse-resize" }, s: { x: 0.5, y: 1, cur: "ns-resize" },
  sw: { x: 0, y: 1, cur: "nesw-resize" }, w: { x: 0, y: 0.5, cur: "ew-resize" },
}

type Drag =
  | { kind: "move"; ids: string[]; start: Record<string, { l: number; t: number }> }
  | { kind: "resize"; id: string; handle: HandleId; start: Rect }
  | { kind: "rotate"; id: string; cx: number; cy: number }
  | { kind: "band"; x1: number; y1: number; x2: number; y2: number }

export function SlideStage({ tabId, scale }: { tabId: string; scale: number }) {
  const doc = useSlides((s) => s.docs[tabId])
  const [drag, setDrag] = useState<Drag | null>(null)
  const [guides, setGuides] = useState<{ vx: number[]; hy: number[] }>({ vx: [], hy: [] })
  const ref = useRef<HTMLDivElement>(null)

  const deck = doc?.deck
  const slide = deck?.slides.find((s) => s.id === doc?.slideId)
  const sel = new Set(doc?.elIds ?? [])

  /* stale slideId (slide removed by a remote op / another window)
   * renders a permanently blank stage — repair by re-selecting the
   * first slide so rail highlight and stage agree again */
  useEffect(() => {
    if (doc && deck && !slide && deck.slides[0])
      useSlides.getState().select(tabId, deck.slides[0].id, [])
  }, [doc, deck, slide, tabId])

  const toStage = useCallback((e: { clientX: number; clientY: number }) => {
    const r = ref.current!.getBoundingClientRect()
    return { x: (e.clientX - r.left) / scale, y: (e.clientY - r.top) / scale }
  }, [scale])

  /* pointer → drag state machine. mutate(commit:false) during move,
   * store.commit() once on release so undo sees a single step. */
  const onDown = (e: RPE<HTMLDivElement>) => {
    if (!doc || !deck || !slide || e.button !== 0) return
    setMenu(null)
    if ((e.target as HTMLElement).closest("[data-sel-chrome]")) return
    const p = toStage(e)
    /* click while text/table editing: inside the edited element does
     * nothing (caret placement), outside commits + clears editing.
     * blur() FIRST — the overlay commits in onBlur; clearing
     * editingElId unmounts it before the browser's own focus change
     * fires and the typed text is lost. */
    if (doc.editingElId) {
      const hit0 = hitTest(slide.elements, p.x, p.y)
      if (hit0?.id === doc.editingElId) return
      ;(document.activeElement as HTMLElement | null)?.blur()
      useSlides.getState().setEditing(tabId, undefined)
    }
    const hit = hitTest(slide.elements, p.x, p.y)
    const st = useSlides.getState()
    if (hit && !hit.locked) {
      const ids = sel.has(hit.id) && !e.shiftKey
        ? [...sel]
        : e.shiftKey
          ? [...sel, hit.id]
          : [hit.id]
      st.selectEls(tabId, ids)
      const start: Record<string, { l: number; t: number }> = {}
      for (const id of ids) {
        const el = slide.elements.find((x) => x.id === id)
        if (el) start[id] = { l: el.left, t: el.top }
      }
      const d: Drag = { kind: "move", ids, start }
      setDrag(d)
      beginTrack(e, d)
    } else {
      if (!e.shiftKey) st.selectEls(tabId, [])
      const d: Drag = { kind: "band", x1: p.x, y1: p.y, x2: p.x, y2: p.y }
      setDrag(d)
      beginTrack(e, d)
    }
  }

  const beginTrack = (e: RPE, d: Drag) => {
    const x0 = e.clientX, y0 = e.clientY
    const move = (ev: PointerEvent) => track(ev.clientX - x0, ev.clientY - y0, ev, d)
    const up = () => {
      window.removeEventListener("pointermove", move)
      window.removeEventListener("pointerup", up)
      setDrag(null); setGuides({ vx: [], hy: [] })
      if (d.kind === "band" && deck && slide) {
        const r = normalizeRect(d.x1, d.y1, d.x2, d.y2)
        useSlides.getState().selectEls(
          tabId,
          slide.elements.filter((el) => !el.hidden && rectsIntersect(r, el)).map((el) => el.id)
        )
      } else {
        useSlides.getState().commit(tabId)
      }
    }
    window.addEventListener("pointermove", move)
    window.addEventListener("pointerup", up)
  }

  const track = (dx: number, dy: number, ev: PointerEvent, d: Drag) => {
    if (!deck || !slide || !doc) return
    const st = useSlides.getState()
    if (d.kind === "band") {
      const p = toStage(ev)
      setDrag({ ...d, x2: p.x, y2: p.y })
      return
    }
    dx /= scale; dy /= scale
    if (d.kind === "move") {
      if (ev.shiftKey) { if (Math.abs(dx) > Math.abs(dy)) dy = 0; else dx = 0 }
      const moving = d.ids
        .map((id) => slide.elements.find((x) => x.id === id))
        .filter((x): x is SlideElement => !!x)
      const box = boundsOf(moving)
      const snap = snapDelta(
        { ...box, left: box.left + dx, top: box.top + dy },
        slide.elements.filter((e) => !d.ids.includes(e.id)),
        deck.size
      )
      setGuides({ vx: snap.vx, hy: snap.hy })
      st.mutate(tabId, (dd) => ({
        ...dd,
        slides: dd.slides.map((s) => s.id !== doc.slideId ? s : {
          ...s,
          elements: s.elements.map((e) =>
            d.ids.includes(e.id) && !e.locked && d.start[e.id]
              ? { ...e, left: d.start[e.id].l + dx + snap.dx, top: d.start[e.id].t + dy + snap.dy }
              : e
          ),
        }),
      }), false)
    } else if (d.kind === "resize") {
      const el = slide.elements.find((x) => x.id === d.id)
      if (!el) return
      const r = resizeRect(d.start, d.handle, dx, dy, ev.shiftKey)
      st.mutate(tabId, (dd) => ({
        ...dd,
        slides: dd.slides.map((s) => s.id !== doc.slideId ? s : {
          ...s,
          elements: s.elements.map((e) =>
            e.id === d.id ? { ...e, ...r, ...(e.type === "line" ? lineBox(e, r) : {}) } : e
          ),
        }),
      }), false)
    } else if (d.kind === "rotate") {
      const r = ref.current!.getBoundingClientRect()
      const px = r.left + d.cx * scale, py = r.top + d.cy * scale
      const deg = (Math.atan2(ev.clientY - py, ev.clientX - px) * 180) / Math.PI + 90
      const snapped = ev.shiftKey ? Math.round(deg / 15) * 15 : Math.round(deg)
      st.mutate(tabId, (dd) => ({
        ...dd,
        slides: dd.slides.map((s) => s.id !== doc.slideId ? s : {
          ...s,
          elements: s.elements.map((e) => e.id === d.id ? { ...e, rotate: snapped } : e),
        }),
      }), false)
    }
  }

  /* keep a line's x1..y2 inside its resized box */
  const lineBox = (el: SlideElement, r: Rect) => {
    if (el.type !== "line" || el.width === 0 || el.height === 0) return {}
    const sx = r.width / el.width, sy = r.height / el.height
    const px = (v: number) => r.left + (v - el.left) * sx
    const py = (v: number) => r.top + (v - el.top) * sy
    return { x1: px(el.x1), y1: py(el.y1), x2: px(el.x2), y2: py(el.y2) }
  }

  const startResize = (e: RPE, id: string, handle: HandleId) => {
    e.stopPropagation()
    const el = slide?.elements.find((x) => x.id === id)
    if (!el || el.locked) return
    const d: Drag = { kind: "resize", id, handle, start: { left: el.left, top: el.top, width: el.width, height: el.height } }
    setDrag(d)
    beginTrack(e, d)
  }

  const startRotate = (e: RPE, id: string) => {
    e.stopPropagation()
    const el = slide?.elements.find((x) => x.id === id)
    if (!el) return
    const d: Drag = {
      kind: "rotate", id,
      cx: el.left + el.width / 2, cy: el.top + el.height / 2,
    }
    setDrag(d)
    beginTrack(e, d)
  }

  useEffect(() => () => {}, [])

  /* file drops — OS files (images/svg → element, text → textbox) and
   * workspace file drags (images only, via download URL). Dropped at
   * the pointer position. */
  const [dropHint, setDropHint] = useState(false)
  const [menu, setMenu] = useState<{ x: number; y: number; elId: string } | null>(null)
  const onDrop = async (e: RDE<HTMLDivElement>) => {
    setDropHint(false)
    if (!deck) return
    const p = toStage(e)
    const st = useSlides.getState()
    const addEl = (el: SlideElement) => {
      st.mutate(tabId, (d) => ({
        ...d,
        slides: d.slides.map((s) =>
          s.id === doc?.slideId ? { ...s, elements: [...s.elements, el] } : s
        ),
      }))
      st.selectEls(tabId, [el.id])
    }
    const addImageSrc = (src: string) => {
      const img = new Image()
      img.onload = () => {
        const s = Math.min(1, 320 / Math.max(img.naturalWidth, img.naturalHeight))
        addEl(makeImage(src, p.x - (img.naturalWidth * s) / 2,
          p.y - (img.naturalHeight * s) / 2,
          img.naturalWidth * s, img.naturalHeight * s))
      }
      img.onerror = () => addEl(makeImage(src, p.x - 100, p.y - 60, 200, 120))
      img.src = src
    }
    // internal workspace drag carries FILE_DRAG_MIME
    try {
      const d = JSON.parse(e.dataTransfer.getData("application/x-sorcery-file"))
      if (d?.path && !d.dir) {
        e.preventDefault(); e.stopPropagation()
        if (/\.(png|jpe?g|gif|webp|svg|bmp|avif)$/i.test(d.path))
          addImageSrc(api.downloadUrl(d.ws, d.path))
        else toast.info(`can't drop ${d.path.split(".").pop()} onto a slide yet`)
        return
      }
    } catch { /* not our payload */ }
    const file = e.dataTransfer.files?.[0]
    if (!file) return
    e.preventDefault(); e.stopPropagation()
    if (file.type.startsWith("image/")) {
      const r = new FileReader()
      r.onload = () => addImageSrc(String(r.result))
      r.readAsDataURL(file)
    } else if (file.name.endsWith(".svg") || file.type === "text/plain") {
      const r = new FileReader()
      r.onload = () => {
        const el = makeText(p.x - 140, p.y - 40, 280, 80)
        addEl({ ...el, paragraphs: [{ runs: [{ text: String(r.result) }] }] })
      }
      r.readAsText(file)
    } else toast.info(`${file.name}: only images and text can go on a slide`)
  }

  if (!doc || !deck || !slide) return null
  const selEls = slide.elements.filter((e) => sel.has(e.id))
  const selBox = boundsOf(selEls)

  return (
    <div
      ref={ref}
      data-stage={tabId}
      className="relative select-none overflow-hidden"
      style={{
        width: deck.size.w, height: deck.size.h,
        transform: `scale(${scale})`, transformOrigin: "top left",
        borderRadius: 6, overflow: "hidden",
        boxShadow: dropHint
          ? "0 0 0 2px var(--primary), 0 2px 8px rgb(0 0 0 / 0.10)"
          : "0 1px 3px rgb(0 0 0 / 0.08), 0 0 0 1px rgb(0 0 0 / 0.04)",
        cursor: drag?.kind === "band" ? "crosshair" : "default",
        transition: "box-shadow 120ms",
        ...slideBackground(slide.background),
      }}
      onPointerDown={onDown}
      onContextMenu={(e) => {
        e.preventDefault()
        const p = toStage(e)
        const hit = hitTest(slide.elements, p.x, p.y)
        if (!hit) return setMenu(null)
        const st = useSlides.getState()
        if (!sel.has(hit.id)) st.selectEls(tabId, [hit.id])
        setMenu({ x: e.clientX, y: e.clientY, elId: hit.id })
      }}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes("Files") ||
            e.dataTransfer.types.includes("application/x-sorcery-file")) {
          e.preventDefault(); e.stopPropagation()
          e.dataTransfer.dropEffect = "copy"
          setDropHint(true)
        }
      }}
      onDragLeave={() => setDropHint(false)}
      onDrop={(e) => void onDrop(e)}
      onDoubleClick={(e) => {
        const p = toStage(e)
        const hit = hitTest(slide.elements, p.x, p.y)
        if (hit && (hit.type === "text" || hit.type === "shape"))
          useSlides.getState().setEditing(tabId, hit.id)
      }}
    >
      <EditCtx.Provider value={{ tabId, slideId: doc.slideId, scale }}>
        {slide.elements.map((el) => <ElementView key={el.id} el={el} />)}
      </EditCtx.Provider>

      {/* element context menu — right-click an element. Portal: the
          stage div is scale()-transformed, which would hijack `fixed`
          positioning and land the menu far from the pointer */}
      {menu && createPortal(
        <ElMenu tabId={tabId} menu={menu} close={() => setMenu(null)} />,
        document.body
      )}

      {/* selection chrome — all px sizes are /scale so the outline,
       * handles and rotate knob keep a constant on-screen size at any
       * zoom (the whole stage div is scale()-transformed) */}
      {selEls.length > 0 && !doc.editingElId && (
        <div data-sel-chrome style={{ position: "absolute", pointerEvents: "none",
          left: selBox.left, top: selBox.top, width: selBox.width, height: selBox.height,
          outline: `${1.5 / scale}px solid var(--primary, #4f8ff7)` }}>
          <div
            style={{ position: "absolute", left: "50%", top: -26 / scale,
              width: 10 / scale, height: 10 / scale,
              marginLeft: -5 / scale, borderRadius: "50%", background: "var(--primary, #4f8ff7)",
              cursor: "grab", pointerEvents: "auto" }}
            onPointerDown={(e) => selEls.length === 1 && startRotate(e, selEls[0].id)}
          />
          {selEls.length === 1 && selEls[0].type !== "line" && HANDLES.map((h) => (
            <div
              key={h}
              style={{
                position: "absolute", width: 9 / scale, height: 9 / scale, background: "#fff",
                border: `${1.5 / scale}px solid var(--primary, #4f8ff7)`,
                borderRadius: 1.5 / scale,
                left: `calc(${HANDLE[h].x * 100}% - ${4.5 / scale}px)`,
                top: `calc(${HANDLE[h].y * 100}% - ${4.5 / scale}px)`,
                cursor: HANDLE[h].cur, pointerEvents: "auto",
              }}
              onPointerDown={(e) => startResize(e, selEls[0].id, h)}
            />
          ))}
        </div>
      )}

      {/* snap guides */}
      {guides.vx.map((x) => (
        <div key={`x${x}`} style={{ position: "absolute", left: x, top: 0, width: 1 / scale, height: "100%",
          background: "rgba(96, 165, 250, 0.9)", pointerEvents: "none" }} />
      ))}
      {guides.hy.map((y) => (
        <div key={`y${y}`} style={{ position: "absolute", top: y, left: 0, height: 1 / scale, width: "100%",
          background: "rgba(96, 165, 250, 0.9)", pointerEvents: "none" }} />
      ))}

      {/* rubber band */}
      {drag?.kind === "band" && (() => {
        const r = normalizeRect(drag.x1, drag.y1, drag.x2, drag.y2)
        return (
          <div data-sel-chrome style={{ position: "absolute", ...r,
            pointerEvents: "none",
            background: "rgb(79 143 247 / 0.12)",
            outline: `${1 / scale}px solid var(--primary, #4f8ff7)` }} />
        )
      })()}
    </div>
  )
}

function slideBackground(bg?: import("../model/types").SlideBackground): CSSProperties {
  if (!bg) return { background: "#fff" }
  if (bg.type === "color") return { background: bg.color }
  if (bg.type === "image") return { background: `url(${bg.src}) center/cover` }
  if (bg.stops?.length) {
    const stops = bg.stops.map((s) => `${s.color} ${s.pos * 100}%`).join(", ")
    return bg.gradientType === "radial"
      ? { background: `radial-gradient(${stops})` }
      : { background: `linear-gradient(${(bg.angle ?? 90) + 90}deg, ${stops})` }
  }
  return { background: "#fff" }
}

/* element right-click menu — delete/duplicate/z-order/lock/hide, plus
 * table row/col ops anchored at the focused cell */
export function ElMenu({
  tabId, menu, close,
}: {
  tabId: string
  menu: { x: number; y: number; elId: string }
  close: () => void
}) {
  const doc = useSlides((s) => s.docs[tabId])
  if (!doc) return null
  const st = useSlides.getState()
  const slide = doc.deck.slides.find((s) => s.id === doc.slideId)
  const el = slide?.elements.find((e) => e.id === menu.elId)
  if (!el) return null

  const act = (fn: () => void) => () => { fn(); close() }
  const mut = (fn: (d: typeof doc.deck) => typeof doc.deck) =>
    act(() => st.mutate(tabId, fn))
  const cell = doc.cellSel ?? { r: 0, c: 0 }

  const Item = ({ label, onClick }: { label: string; onClick: () => void }) => (
    <button
      className="block w-full rounded px-2.5 py-1 text-left text-micro text-foreground hover:bg-accent"
      onMouseDown={(e) => e.preventDefault()}
      onClick={onClick}
    >
      {label}
    </button>
  )
  const Sep = () => <div className="my-1 h-px bg-border/50" />

  return (
    <div
      className="fixed inset-0 z-50"
      onPointerDown={close}
      onContextMenu={(e) => e.preventDefault()}
    >
      <div
        className="absolute w-44 rounded-md border border-border/60 bg-popover p-1 shadow-lg"
        style={{
          left: Math.min(menu.x, window.innerWidth - 190),
          top: Math.min(menu.y, window.innerHeight - 340),
        }}
        onPointerDown={(e) => e.stopPropagation()}
      >
        {(el.type === "text" || el.type === "shape") && (
          <Item label="edit text" onClick={act(() => st.setEditing(tabId, el.id))} />
        )}
        {el.type === "table" && (
          <Item label="edit cells" onClick={act(() => st.setEditing(tabId, el.id))} />
        )}
        <Item label="copy" onClick={act(() => clipSet([el], doc.slideId))} />
        <Item label="duplicate" onClick={act(() => {
          const copy = { ...JSON.parse(JSON.stringify(el)), id: uid(), left: el.left + 16, top: el.top + 16 } as SlideElement
          st.mutate(tabId, (d) => ({
            ...d,
            slides: d.slides.map((s) => s.id !== doc.slideId ? s : {
              ...s, elements: [...s.elements, copy],
            }),
          }))
          st.selectEls(tabId, [copy.id])
        })} />
        <Item label="delete" onClick={mut((d) => deleteElements(d, doc.slideId, [el.id]))} />
        <Sep />
        <Item label="bring forward" onClick={mut((d) => reorderElements(d, doc.slideId, [el.id], "forward"))} />
        <Item label="send backward" onClick={mut((d) => reorderElements(d, doc.slideId, [el.id], "backward"))} />
        <Item label="bring to front" onClick={mut((d) => reorderElements(d, doc.slideId, [el.id], "front"))} />
        <Item label="send to back" onClick={mut((d) => reorderElements(d, doc.slideId, [el.id], "back"))} />
        <Sep />
        <Item label={el.locked ? "unlock" : "lock"} onClick={act(() =>
          st.mutate(tabId, (d) => ({
            ...d,
            slides: d.slides.map((s) => s.id !== doc.slideId ? s : {
              ...s, elements: s.elements.map((e) => e.id === el.id ? { ...e, locked: !e.locked } : e),
            }),
          }))
        )} />
        <Item label={el.hidden ? "show" : "hide"} onClick={act(() =>
          st.mutate(tabId, (d) => ({
            ...d,
            slides: d.slides.map((s) => s.id !== doc.slideId ? s : {
              ...s, elements: s.elements.map((e) => e.id === el.id ? { ...e, hidden: !e.hidden } : e),
            }),
          }))
        )} />
        {el.type === "table" && (
          <>
            <Sep />
            <Item label="insert row above" onClick={mut((d) => tableEdit(d, doc.slideId, el.id, { kind: "insRow", at: cell.r }))} />
            <Item label="insert row below" onClick={mut((d) => tableEdit(d, doc.slideId, el.id, { kind: "insRow", at: cell.r + 1 }))} />
            <Item label="insert column left" onClick={mut((d) => tableEdit(d, doc.slideId, el.id, { kind: "insCol", at: cell.c }))} />
            <Item label="insert column right" onClick={mut((d) => tableEdit(d, doc.slideId, el.id, { kind: "insCol", at: cell.c + 1 }))} />
            <Item label="delete row" onClick={mut((d) => tableEdit(d, doc.slideId, el.id, { kind: "delRow", at: cell.r }))} />
            <Item label="delete column" onClick={mut((d) => tableEdit(d, doc.slideId, el.id, { kind: "delCol", at: cell.c }))} />
          </>
        )}
      </div>
    </div>
  )
}

/** thumbnail-size static render of a slide (rail + present dots) */
export function SlideThumb({ deck, slideId, w }: { deck: import("../model/types").DeckDoc; slideId: string; w: number }) {
  const slide = deck.slides.find((s) => s.id === slideId)
  if (!slide) return null
  const scale = w / deck.size.w
  return (
    <div
      style={{
        width: deck.size.w, height: deck.size.h,
        transform: `scale(${scale})`, transformOrigin: "top left",
        pointerEvents: "none", overflow: "hidden",
        ...slideBackground(slide.background),
      }}
    >
      {slide.elements.map((el) => <ElementView key={el.id} el={el} />)}
    </div>
  )
}
