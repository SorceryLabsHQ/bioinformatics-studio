/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Toolbar (top) + Inspector (right rail). Toolbar = insert ops,
 * undo/redo, z-order, align, zoom, present. Inspector edits the
 * selected element's geometry + style, or slide background/notes when
 * nothing is selected. */

import { useRef, useState, type ReactNode } from "react"
import {
  AlignCenter, AlignCenterHorizontal, AlignEndHorizontal,
  AlignLeft, AlignRight, AlignStartHorizontal,
  ArrowRight, Bold, ChevronRight,
  Circle, Cloud, Diamond, Eye, EyeOff, Heart, Hexagon,
  Image as ImageIcon, Italic, Link2, Lock, Minus, MoreHorizontal,
  MousePointer2, Music,
  Pentagon, Play, Presentation, Redo2, SeparatorHorizontal, Shapes, Square,
  Star, Table2, Type, Triangle, Underline, Undo2, Unlock, Video, ZoomIn, ZoomOut,
} from "lucide-react"
import { cn } from "@/lib/utils"
import { useSlides } from "../store"
import {
  makeImage, makeLine, makeShape, makeTable, makeText,
  slideAt, tableEdit, updateElements, uid, TABLE_THEMES, TABLE_THEME_DEFS,
} from "../model/ops"
import type { ShapeKind, SlideElement } from "../model/types"
import { OFFICE_FONTS, STUDIO_FONTS } from "./fonts"

/* ---------- shared bits -------------------------------------------------- */

function Btn({ title, onClick, children, active, disabled }: {
  title: string; onClick: () => void; children: ReactNode
  active?: boolean; disabled?: boolean
}) {
  return (
    <button
      title={title} disabled={disabled}
      onMouseDown={(e) => e.preventDefault()}
      onClick={onClick}
      className={cn(
        "inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground",
        active && "bg-accent text-foreground",
        disabled && "opacity-40"
      )}
    >
      {children}
    </button>
  )
}

const Sep = () => <span className="mx-1 h-4 w-px shrink-0 bg-border/60" />

/* labelled row for dropdown menus — same chrome as the rail/element
 * context menus */
function MenuItem({ icon, label, disabled, onClick }: {
  icon: ReactNode; label: string; disabled?: boolean; onClick: () => void
}) {
  return (
    <button
      disabled={disabled}
      className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-caption text-foreground hover:bg-accent disabled:opacity-40"
      onMouseDown={(e) => e.preventDefault()}
      onClick={onClick}
    >
      {icon}
      {label}
    </button>
  )
}

/* ---------- toolbar ------------------------------------------------------- */

export function Toolbar({ tabId }: { tabId: string; dirty: boolean }) {
  const doc = useSlides((s) => s.docs[tabId])
  const fileRef = useRef<HTMLInputElement>(null)
  const mediaRef = useRef<HTMLInputElement>(null)
  const mediaKind = useRef<"video" | "audio">("video")
  const [shapesOpen, setShapesOpen] = useState(false)
  const [moreOpen, setMoreOpen] = useState(false)
  if (!doc) return null
  const st = useSlides.getState()
  const deck = doc.deck
  const sel = doc.elIds
  const center = { x: deck.size.w / 2, y: deck.size.h / 2 }

  const add = (el: SlideElement) => {
    st.mutate(tabId, (d) => ({
      ...d,
      slides: d.slides.map((s) =>
        s.id === doc.slideId ? { ...s, elements: [...s.elements, el] } : s
      ),
    }))
    st.selectEls(tabId, [el.id])
    // a new text box goes straight into edit mode — typing should
    // just work instead of requiring a discoverable double-click
    if (el.type === "text") st.setEditing(tabId, el.id)
  }

  const SHAPES: { k: ShapeKind; icon: ReactNode; name: string }[] = [
    { k: "rect", icon: <Square className="h-3.5 w-3.5" />, name: "rectangle" },
    { k: "roundRect", icon: <Square className="h-3.5 w-3.5 rounded" />, name: "rounded" },
    { k: "ellipse", icon: <Circle className="h-3.5 w-3.5" />, name: "ellipse" },
    { k: "triangle", icon: <Triangle className="h-3.5 w-3.5" />, name: "triangle" },
    { k: "diamond", icon: <Diamond className="h-3.5 w-3.5" />, name: "diamond" },
    { k: "star5", icon: <Star className="h-3.5 w-3.5" />, name: "star" },
    { k: "chevron", icon: <ChevronRight className="h-3.5 w-3.5" />, name: "chevron" },
    { k: "arrow", icon: <ArrowRight className="h-3.5 w-3.5" />, name: "arrow" },
    { k: "hexagon", icon: <Hexagon className="h-3.5 w-3.5" />, name: "hexagon" },
    { k: "pentagon", icon: <Pentagon className="h-3.5 w-3.5" />, name: "pentagon" },
    { k: "heart", icon: <Heart className="h-3.5 w-3.5" />, name: "heart" },
    { k: "cloud", icon: <Cloud className="h-3.5 w-3.5" />, name: "cloud" },
  ]

  const zoom = (v: number) => st.setZoom(tabId, v)

  const addLine = () =>
    add(makeLine(center.x - 120, center.y, center.x + 120, center.y))
  const addDivider = () =>
    add({
      ...makeShape("rect", center.x - 200, center.y - 1, 400, 2),
      fill: { type: "solid", color: "#9ca3af" },
      outline: undefined,
    })
  const pickMedia = (k: "video" | "audio") => {
    mediaKind.current = k
    mediaRef.current?.click()
  }
  const addLink = () => {
    const url = window.prompt("Link URL (https://…) — empty clears")
    if (url === null) return
    st.mutate(tabId, (d) => updateElements(d, doc.slideId, sel, { link: url || undefined }))
  }

  return (
    <div className="flex h-10 shrink-0 items-center gap-0.5 overflow-x-auto border-b border-border/60 bg-background/60 px-2">
      <Btn title="select (v)" active onClick={() => st.selectEls(tabId, [])}>
        <MousePointer2 className="h-3.5 w-3.5" />
      </Btn>
      <Sep />
      <Btn title="insert text box (T)" onClick={() => add(makeText(center.x - 160, center.y - 40, 320, 80))}>
        <Type className="h-3.5 w-3.5" />
      </Btn>
      <Btn title="insert image" onClick={() => fileRef.current?.click()}>
        <ImageIcon className="h-3.5 w-3.5" />
      </Btn>
      <input
        ref={fileRef} type="file" accept="image/*" className="hidden"
        onChange={async (e) => {
          const f = e.target.files?.[0]
          e.target.value = ""
          if (!f) return
          const data = await new Promise<string>((res) => {
            const r = new FileReader()
            r.onload = () => res(String(r.result))
            r.readAsDataURL(f)
          })
          const dims = await new Promise<{ w: number; h: number }>((res) => {
            const img = new Image()
            img.onload = () => res({ w: img.naturalWidth, h: img.naturalHeight })
            img.src = data
          })
          const s = Math.min(1, (deck.size.w * 0.6) / dims.w, (deck.size.h * 0.6) / dims.h)
          add(makeImage(data, center.x - (dims.w * s) / 2, center.y - (dims.h * s) / 2, dims.w * s, dims.h * s))
        }}
      />
      <Btn title="insert table" onClick={() => add(makeTable(center.x - 180, center.y - 80, 360))}>
        <Table2 className="h-3.5 w-3.5" />
      </Btn>
      <span className="relative">
        <Btn title="insert shape" active={shapesOpen} onClick={() => setShapesOpen((v) => !v)}>
          <Shapes className="h-3.5 w-3.5" />
        </Btn>
        {shapesOpen && (
          <>
            <span className="fixed inset-0 z-30" onClick={() => setShapesOpen(false)} />
            <div className="absolute left-0 top-full z-40 mt-1 grid w-52 grid-cols-4 gap-0.5 rounded-md border border-border/60 bg-popover p-1.5 shadow-lg">
              {SHAPES.map((s) => (
                <button
                  key={s.k} title={s.name}
                  className="flex flex-col items-center gap-0.5 rounded px-1 py-1.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    setShapesOpen(false)
                    add(makeShape(s.k, center.x - 80, center.y - 60, 160, 120))
                  }}
                >
                  {s.icon}
                  <span className="text-micro leading-none">{s.name}</span>
                </button>
              ))}
            </div>
          </>
        )}
      </span>
      {/* less-used inserts live in the overflow menu — keeps the bar
       * at a glanceable width instead of 15+ icon buttons in a row */}
      <span className="relative">
        <Btn title="more inserts" active={moreOpen} onClick={() => setMoreOpen((v) => !v)}>
          <MoreHorizontal className="h-3.5 w-3.5" />
        </Btn>
        {moreOpen && (
          <>
            <span className="fixed inset-0 z-30" onClick={() => setMoreOpen(false)} />
            <div className="absolute left-0 top-full z-40 mt-1 w-44 rounded-md border border-border/60 bg-popover p-1 shadow-lg">
              <MenuItem icon={<Minus className="h-3.5 w-3.5" />} label="line"
                onClick={() => { setMoreOpen(false); addLine() }} />
              <MenuItem icon={<SeparatorHorizontal className="h-3.5 w-3.5" />} label="divider"
                onClick={() => { setMoreOpen(false); addDivider() }} />
              <MenuItem icon={<Video className="h-3.5 w-3.5" />} label="video"
                onClick={() => { setMoreOpen(false); pickMedia("video") }} />
              <MenuItem icon={<Music className="h-3.5 w-3.5" />} label="audio"
                onClick={() => { setMoreOpen(false); pickMedia("audio") }} />
              <MenuItem icon={<Link2 className="h-3.5 w-3.5" />} label="link on selection"
                disabled={!sel.length}
                onClick={() => { setMoreOpen(false); addLink() }} />
            </div>
          </>
        )}
      </span>
      <input
        ref={mediaRef} type="file" accept="video/*,audio/*" className="hidden"
        onChange={async (e) => {
          const f = e.target.files?.[0]
          e.target.value = ""
          if (!f) return
          const data = await new Promise<string>((res) => {
            const r = new FileReader()
            r.onload = () => res(String(r.result))
            r.readAsDataURL(f)
          })
          add({
            id: uid(), type: mediaKind.current, src: data,
            left: center.x - 200, top: center.y - 120,
            width: 400, height: mediaKind.current === "video" ? 225 : 40, rotate: 0,
          } as SlideElement)
        }}
      />
      <Sep />
      <Btn title="undo (⌘Z)" disabled={!st.canUndo(tabId)} onClick={() => st.undo(tabId)}>
        <Undo2 className="h-3.5 w-3.5" />
      </Btn>
      <Btn title="redo (⌘⇧Z)" disabled={!st.canRedo(tabId)} onClick={() => st.redo(tabId)}>
        <Redo2 className="h-3.5 w-3.5" />
      </Btn>
      <Sep />
      <span className="flex-1" />
      <Btn title="zoom out" onClick={() => zoom(Math.max(0.1, (doc.zoom || 1) - 0.1))}>
        <ZoomOut className="h-3.5 w-3.5" />
      </Btn>
      <button
        className="rounded px-1 font-mono text-micro text-muted-foreground hover:bg-accent"
        onClick={() => zoom(0)}
        title="fit to view"
      >
        {doc.zoom > 0 ? `${Math.round(doc.zoom * 100)}%` : "fit"}
      </button>
      <Btn title="zoom in" onClick={() => zoom(Math.min(4, (doc.zoom || 1) + 0.1))}>
        <ZoomIn className="h-3.5 w-3.5" />
      </Btn>
      <Sep />
      <Btn title="present from current slide" onClick={() => st.setPresenting(tabId, true)}>
        <Play className="h-3.5 w-3.5" />
      </Btn>
      <Btn title="present from start" onClick={() => st.setPresenting(tabId, true, 0)}>
        <Presentation className="h-3.5 w-3.5" />
      </Btn>
      <LayersButton tabId={tabId} />
    </div>
  )
}

/* "N elements" → PowerPoint-style selection pane: topmost first,
 * click to select, eye toggles visibility, lock toggles locked. */
function LayersButton({ tabId }: { tabId: string }) {
  const doc = useSlides((s) => s.docs[tabId])
  const [open, setOpen] = useState(false)
  if (!doc) return null
  const st = useSlides.getState()
  const slide = slideAt(doc.deck, doc.slideId)
  const els = slide?.elements ?? []
  const sel = new Set(doc.elIds)

  const toggle = (id: string, key: "hidden" | "locked") =>
    st.mutate(tabId, (d) => ({
      ...d,
      slides: d.slides.map((s) => s.id !== doc.slideId ? s : {
        ...s,
        elements: s.elements.map((e) =>
          e.id === id ? { ...e, [key]: !e[key] } : e
        ),
      }),
    }))

  return (
    <span className="relative ml-1">
      <button
        className="rounded px-1 font-mono text-micro text-muted-foreground/60 hover:bg-accent hover:text-foreground"
        onClick={() => setOpen((v) => !v)}
        title="element layers"
      >
        {els.length} elements
      </button>
      {open && (
        <>
          <span className="fixed inset-0 z-30" onClick={() => setOpen(false)} />
          <div className="absolute right-0 top-full z-40 mt-1 w-56 rounded-md border border-border/60 bg-popover p-1 shadow-lg">
            {els.length === 0 && (
              <p className="px-2 py-1.5 text-micro text-muted-foreground">empty slide</p>
            )}
            {[...els].reverse().map((e) => (
              <div
                key={e.id}
                className={cn(
                  "flex cursor-pointer items-center gap-1 rounded px-1.5 py-1 text-micro hover:bg-accent",
                  sel.has(e.id) && "bg-accent/60",
                  e.hidden && "opacity-50"
                )}
                onClick={() => {
                  st.selectEls(tabId, [e.id])
                  setOpen(false)
                }}
              >
                <span className="min-w-0 flex-1 truncate">
                  {e.name ?? e.type}
                  {e.type === "text" && e.paragraphs?.[0]?.runs?.[0]?.text
                    ? ` — ${e.paragraphs[0].runs[0].text.slice(0, 18)}`
                    : ""}
                </span>
                <button
                  title={e.hidden ? "show" : "hide"}
                  className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                  onClick={(ev) => { ev.stopPropagation(); toggle(e.id, "hidden") }}
                >
                  {e.hidden ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                </button>
                <button
                  title={e.locked ? "unlock" : "lock"}
                  className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                  onClick={(ev) => { ev.stopPropagation(); toggle(e.id, "locked") }}
                >
                  {e.locked ? <Lock className="h-3.5 w-3.5" /> : <Unlock className="h-3.5 w-3.5" />}
                </button>
              </div>
            ))}
          </div>
        </>
      )}
    </span>
  )
}


/* ---------- inspector ------------------------------------------------------ */
/* Framer-style property panel: uppercase section labels, pill inputs
 * with prefix badges, swatch pickers, segmented controls. Same patch()
 * calls as before — purely a layout change. */

function Sec({ title }: { title: string }) {
  return (
    <p className="pt-2 text-micro font-semibold uppercase tracking-wider text-muted-foreground/80 first:pt-0">
      {title}
    </p>
  )
}

function Field({ label, suffix, v, onChange, min, step = 1 }: {
  label: string; suffix?: string; v: number
  onChange: (n: number, commit?: boolean) => void; min?: number; step?: number
}) {
  /* Figma-style scrub: drag the label L/R to adjust — transient during
   * the drag, ONE history commit on release. Typing still works; the
   * input tag itself is untouched. */
  const scrub = (e: React.PointerEvent) => {
    e.preventDefault()
    const x0 = e.clientX
    const v0 = v
    let last = v0
    const move = (ev: PointerEvent) => {
      last = v0 + Math.round((ev.clientX - x0) / 4) * step
      if (min !== undefined) last = Math.max(min, last)
      onChange(last, false)
    }
    const up = () => {
      window.removeEventListener("pointermove", move)
      window.removeEventListener("pointerup", up)
      onChange(last, true)
    }
    window.addEventListener("pointermove", move)
    window.addEventListener("pointerup", up)
  }
  return (
    <label className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md bg-muted/60 px-2 py-1 focus-within:ring-1 focus-within:ring-primary/50">
      <span
        title="drag to adjust"
        onPointerDown={scrub}
        className="shrink-0 cursor-ew-resize select-none text-micro font-medium text-muted-foreground/70 hover:text-foreground"
      >
        {label}
      </span>
      <input
        type="number" value={Math.round(v * 100) / 100} step={step} min={min}
        onChange={(e) => {
          const n = Number(e.target.value)
          if (Number.isFinite(n)) onChange(n, true)
        }}
        className="w-full min-w-0 bg-transparent text-caption outline-none"
      />
      {suffix && <span className="shrink-0 text-micro text-muted-foreground/50">{suffix}</span>}
    </label>
  )
}

function Swatch({ v, onChange }: { v?: string; onChange: (c: string) => void }) {
  return (
    <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md bg-muted/60 px-2 py-1 hover:bg-muted">
      <span
        className="h-3.5 w-3.5 shrink-0 rounded-sm border border-border/60"
        style={{ background: v ?? "transparent" }}
      />
      <span className="min-w-0 flex-1 truncate text-caption text-muted-foreground">
        {v ?? "none"}
      </span>
      <input
        type="color" value={v ?? "#000000"}
        onChange={(e) => onChange(e.target.value)}
        className="sr-only"
      />
    </label>
  )
}

function Seg<T extends string>({ opts, v, labels, onChange }: {
  opts: T[]; v: string | undefined; labels?: Record<string, ReactNode>
  onChange: (o: T) => void
}) {
  return (
    <div className="flex flex-1 rounded-md bg-muted/60 p-0.5">
      {opts.map((o) => (
        <button
          key={o} title={o}
          onClick={() => onChange(o)}
          className={cn(
            "flex flex-1 items-center justify-center rounded px-1 py-1 text-micro font-medium capitalize text-muted-foreground transition-colors",
            v === o && "bg-background text-foreground shadow-sm"
          )}
        >
          {labels?.[o] ?? o}
        </button>
      ))}
    </div>
  )
}

export function Inspector({ tabId }: { tabId: string }) {
  const doc = useSlides((s) => s.docs[tabId])
  if (!doc) return null
  const st = useSlides.getState()
  const slide = slideAt(doc.deck, doc.slideId)
  const selEls = slide?.elements.filter((e) => doc.elIds.includes(e.id)) ?? []
  const el = selEls[0]
  const many = selEls.length > 1

  const patch = (p: Partial<SlideElement>, commit = true) =>
    st.mutate(tabId, (d) => updateElements(d, doc.slideId, selEls.map((x) => x.id), p), commit)

  const hasText = el && (el.type === "text" || el.type === "shape")

  return (
    <div className="flex h-full w-full shrink-0 flex-col border-l border-border/40 bg-card">
      {/* panel chrome — same header row the app rails/panels use */}
      <div className="flex shrink-0 items-center justify-between border-b border-border px-3 py-1.5">
        <span className="truncate text-xs font-medium uppercase tracking-wide text-muted-foreground">
          {many ? `${selEls.length} elements` : el ? (el.name ?? el.type) : "Slide"}
        </span>
        <span className="rounded-full bg-muted px-1.5 py-0.5 font-mono text-micro leading-none text-muted-foreground">
          {slide?.elements.length ?? 0}
        </span>
      </div>
      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-3">
      {!el && slide && (
        <>
          <Sec title="Slide" />
          <div className="flex gap-1.5">
            <Swatch
              v={slide.background?.type === "color" ? slide.background.color : "#ffffff"}
              onChange={(c) =>
                st.mutate(tabId, (d) => ({
                  ...d,
                  slides: d.slides.map((s) =>
                    s.id === doc.slideId
                      ? { ...s, background: { type: "color", color: c } }
                      : s
                  ),
                }))
              }
            />
          </div>
          <Sec title="Notes" />
          <textarea
            className="w-full rounded-md bg-muted/60 px-2 py-1.5 text-caption outline-none focus:ring-1 focus:ring-primary/50"
            rows={4} value={slide.notes ?? ""} placeholder="speaker notes…"
            onChange={(e) =>
              st.mutate(tabId, (d) => ({
                ...d,
                slides: d.slides.map((s) =>
                  s.id === doc.slideId ? { ...s, notes: e.target.value } : s
                ),
              }))
            }
          />
          <p className="pt-1 text-micro text-muted-foreground/60">
            {slide.elements.length} elements · click one to edit it
          </p>
        </>
      )}

      {el && (
        <>
          <Sec title="Geometry" />
          <div className="flex gap-1.5">
            <Field label="X" v={el.left} onChange={(n, c) => patch({ left: n }, c)} />
            <Field label="Y" v={el.top} onChange={(n, c) => patch({ top: n }, c)} />
          </div>
          <div className="flex gap-1.5">
            <Field label="W" v={el.width} min={4} onChange={(n, c) => patch({ width: Math.max(4, n) }, c)} />
            <Field label="H" v={el.height} min={4} onChange={(n, c) => patch({ height: Math.max(4, n) }, c)} />
          </div>
          <div className="flex gap-1.5">
            <Field label="°" v={el.rotate} onChange={(n, c) => patch({ rotate: n }, c)} />
            <Field label="%" v={(el.opacity ?? 1) * 100} min={0} step={5}
              onChange={(n, c) => patch({ opacity: Math.max(0, Math.min(100, n)) / 100 }, c)} />
          </div>

          {(el.type === "shape" || el.type === "text") && (
            <>
              <Sec title="Fill" />
              <div className="flex gap-1.5">
                <Swatch
                  v={el.fill?.type === "solid" ? el.fill.color : undefined}
                  onChange={(c) => patch({ fill: { type: "solid", color: c } })}
                />
                <button
                  className={cn("rounded-md px-2 py-1 text-micro text-muted-foreground hover:bg-muted",
                    el.fill?.type === "none" && "bg-muted text-foreground")}
                  onClick={() => patch({ fill: { type: "none" } })}
                >
                  none
                </button>
              </div>
              <Sec title="Stroke" />
              <div className="flex gap-1.5">
                <Swatch
                  v={el.outline?.color}
                  onChange={(c) => patch({ outline: { ...el.outline, color: c, width: el.outline?.width ?? 1 } })}
                />
                <Field label="W" v={el.outline?.width ?? 0} min={0}
                  onChange={(n, c) => patch({ outline: n <= 0 ? undefined : { ...el.outline, width: n } }, c)} />
              </div>
            </>
          )}

          {hasText && (
            <>
              <Sec title="Text" />
              <div className="flex gap-1.5">
                <Field label="pt" v={el.fontSize ?? 18} min={6}
                  onChange={(n, c) => patch({ fontSize: Math.max(6, n) }, c)} />
                <Swatch v={el.color} onChange={(c) => patch({ color: c })} />
              </div>
              <select
                value={el.fontFamily ?? ""}
                onChange={(e) =>
                  patch({ fontFamily: e.target.value || undefined })
                }
                className="w-full rounded-md bg-muted/60 px-2 py-1 text-caption outline-none focus:ring-1 focus:ring-primary/50"
              >
                <option value="">default font</option>
                <optgroup label="Studio">
                  {STUDIO_FONTS.map((f) => (
                    <option key={f} value={f}>{f}</option>
                  ))}
                </optgroup>
                <optgroup label="Office">
                  {OFFICE_FONTS.map((f) => (
                    <option key={f} value={f}>{f}</option>
                  ))}
                </optgroup>
              </select>
              <div className="flex gap-1.5">
                <Seg
                  opts={["bold", "italic", "underline"]}
                  labels={{
                    bold: <Bold className="h-3.5 w-3.5" />,
                    italic: <Italic className="h-3.5 w-3.5" />,
                    underline: <Underline className="h-3.5 w-3.5" />,
                  }}
                  v={(() => {
                    const paras = el.paragraphs ?? []
                    const f = (k: "bold" | "italic" | "underline") =>
                      paras.length > 0 && paras.every((p) => p.runs.every((r) => r[k]))
                    return f("bold") ? "bold" : f("italic") ? "italic" : f("underline") ? "underline" : ""
                  })()}
                  onChange={(f) => {
                    const paras = el.paragraphs ?? []
                    const every = paras.every((p) => p.runs.every((r) => r[f]))
                    patch({
                      paragraphs: paras.map((p) => ({
                        ...p,
                        runs: p.runs.map((r) => ({ ...r, [f]: !every })),
                      })),
                    })
                  }}
                />
              </div>
              <div className="flex gap-1.5">
                <Seg opts={["left", "center", "right"]} v={el.align ?? "left"}
                  labels={{
                    left: <AlignLeft className="h-3.5 w-3.5" />,
                    center: <AlignCenter className="h-3.5 w-3.5" />,
                    right: <AlignRight className="h-3.5 w-3.5" />,
                  }}
                  onChange={(a) => patch({ align: a })} />
                <Seg opts={["top", "middle", "bottom"]} v={el.valign ?? "top"}
                  labels={{
                    top: <AlignStartHorizontal className="h-3.5 w-3.5" />,
                    middle: <AlignCenterHorizontal className="h-3.5 w-3.5" />,
                    bottom: <AlignEndHorizontal className="h-3.5 w-3.5" />,
                  }}
                  onChange={(v) => patch({ valign: v })} />
              </div>
            </>
          )}

          {el.type === "image" && (
            <>
              <Sec title="Image" />
              <Seg opts={["cover", "contain", "stretch"]} v={el.sizing}
                labels={{ cover: "fill", contain: "fit", stretch: "stretch" }}
                onChange={(s) => patch({ sizing: s })} />
            </>
          )}

          {el.type === "line" && (
            <>
              <Sec title="Line" />
              <div className="flex gap-1.5">
                <Swatch v={el.color} onChange={(c) => patch({ color: c })} />
                <Field label="W" v={el.lineWidth} min={0.5} step={0.5}
                  onChange={(n, c) => patch({ lineWidth: Math.max(0.5, n) }, c)} />
              </div>
              <Seg opts={["solid", "dashed", "dotted"]} v={el.style ?? "solid"}
                labels={{ solid: "—", dashed: "- -", dotted: "···" }}
                onChange={(s) => patch({ style: s })} />
              <div className="flex gap-1.5">
                <Seg opts={["none", "arrow", "triangle", "oval"]} v={el.arrowStart ?? "none"}
                  labels={{ none: "·", arrow: "←", triangle: "◂", oval: "○" }}
                  onChange={(a) => patch({ arrowStart: a })} />
                <Seg opts={["none", "arrow", "triangle", "oval"]} v={el.arrowEnd ?? "none"}
                  labels={{ none: "·", arrow: "→", triangle: "▸", oval: "○" }}
                  onChange={(a) => patch({ arrowEnd: a })} />
              </div>
            </>
          )}

          {el.type === "table" && (
            <>
              <Sec title="Table" />
              {/* themes rewrite cell fills/colors/bold — a mutate like
               * any other edit, so they undo and export like normal
               * formatting instead of living in a render-only field */}
              <div className="flex flex-wrap gap-1">
                {TABLE_THEMES.map((t) => (
                  <button
                    key={t}
                    className="flex items-center gap-1.5 rounded-md bg-muted/60 px-2 py-1 text-micro capitalize text-muted-foreground transition-colors hover:bg-muted"
                    onClick={() =>
                      st.mutate(tabId, (d) =>
                        tableEdit(d, doc.slideId, el.id, { kind: "theme", theme: t })
                      )
                    }
                  >
                    <span
                      className="h-2.5 w-2.5 rounded-sm border border-border/50"
                      style={{ background: TABLE_THEME_DEFS[t].chip }}
                    />
                    {t}
                  </button>
                ))}
              </div>
              <div className="flex gap-1.5">
                <Swatch v={el.border?.color}
                  onChange={(c) => patch({ border: { ...el.border, color: c, width: el.border?.width ?? 1 } })} />
                <Field label="pt" v={el.fontSize ?? 14} min={6}
                  onChange={(n, c) => patch({ fontSize: Math.max(6, n) }, c)} />
              </div>
              {/* row/col of the focused cell — drag borders on the
               * stage does the same interactively */}
              <div className="flex gap-1.5">
                <Field
                  label={`row ${doc.cellSel?.r ?? 0} H`}
                  v={(el.rowHeights[doc.cellSel?.r ?? 0] ?? 1 / el.rows.length) * el.height}
                  min={10}
                  onChange={(n, c) =>
                    st.mutate(tabId, (d) =>
                      tableEdit(d, doc.slideId, el.id, {
                        kind: "rowSize", r: doc.cellSel?.r ?? 0, px: Math.max(10, n),
                      }), c)
                  } />
                <Field
                  label={`col ${doc.cellSel?.c ?? 0} W`}
                  v={(el.colWidths[doc.cellSel?.c ?? 0] ?? 1 / el.colWidths.length) * el.width}
                  min={10}
                  onChange={(n, c) =>
                    st.mutate(tabId, (d) =>
                      tableEdit(d, doc.slideId, el.id, {
                        kind: "colSize", c: doc.cellSel?.c ?? 0, px: Math.max(10, n),
                      }), c)
                  } />
              </div>
            </>
          )}

          <Sec title="Layer" />
          <div className="flex flex-wrap gap-1.5">
            <button
              className={cn("rounded-md px-2.5 py-1 text-micro transition-colors",
                el.locked
                  ? "bg-primary/15 text-primary"
                  : "bg-muted/60 text-muted-foreground hover:bg-muted")}
              onClick={() => patch({ locked: !el.locked })}
            >
              {el.locked ? "unlock" : "lock"}
            </button>
            <button
              className={cn("rounded-md px-2.5 py-1 text-micro transition-colors",
                el.hidden
                  ? "bg-primary/15 text-primary"
                  : "bg-muted/60 text-muted-foreground hover:bg-muted")}
              onClick={() => patch({ hidden: !el.hidden })}
            >
              {el.hidden ? "show" : "hide"}
            </button>
            <button
              className="rounded-md bg-muted/60 px-2.5 py-1 text-micro text-muted-foreground transition-colors hover:bg-muted"
              onClick={() => {
                const copy = { ...JSON.parse(JSON.stringify(el)), id: uid(),
                  left: el.left + 16, top: el.top + 16 } as SlideElement
                st.mutate(tabId, (d) => ({
                  ...d,
                  slides: d.slides.map((s) => s.id !== doc.slideId ? s : {
                    ...s, elements: [...s.elements, copy],
                  }),
                }))
                st.selectEls(tabId, [copy.id])
              }}
            >
              duplicate
            </button>
          </div>
        </>
      )}
      </div>
    </div>
  )
}
