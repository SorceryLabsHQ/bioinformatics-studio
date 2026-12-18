/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Slides rail — thumbnails with add/duplicate/delete and drag-to-
 * reorder. Thumbnails reuse the same element renderers scaled down. */

import { useEffect, useRef, useState, type DragEvent as RDE } from "react"
import { Copy, Plus, Trash2 } from "lucide-react"
import { cn } from "@/lib/utils"
import { useSlides } from "../store"
import { addSlide, deleteSlide, duplicateSlide, moveSlide } from "../model/ops"
import { SlideThumb } from "./stage"

export function SlidesRail({ tabId }: { tabId: string }) {
  const doc = useSlides((s) => s.docs[tabId])
  const [dropIdx, setDropIdx] = useState<number | null>(null)
  const [menu, setMenu] = useState<{ x: number; y: number; idx: number } | null>(null)
  /* thumbnails follow the resizable panel's live width — minus the
   * number column, gap and panel padding */
  const railRef = useRef<HTMLDivElement>(null)
  const [w, setW] = useState(148)
  useEffect(() => {
    const el = railRef.current
    if (!el) return
    const ro = new ResizeObserver(() =>
      setW(Math.max(80, el.clientWidth - 46))
    )
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  if (!doc) return null
  const deck = doc.deck
  const st = useSlides.getState()

  const menuIdx = menu?.idx ?? -1
  const menuSlide = deck.slides[menuIdx]
  const act = (fn: () => void) => () => { fn(); setMenu(null) }
  const Item = ({ label, onClick, disabled }: {
    label: string; onClick: () => void; disabled?: boolean
  }) => (
    <button
      className="block w-full rounded px-2.5 py-1 text-left text-micro text-foreground hover:bg-accent disabled:opacity-40"
      disabled={disabled}
      onMouseDown={(e) => e.preventDefault()}
      onClick={onClick}
    >
      {label}
    </button>
  )

  const onDragStart = (e: RDE<HTMLDivElement>, idx: number) => {
    e.dataTransfer.setData("application/x-slide-idx", String(idx))
    e.dataTransfer.effectAllowed = "move"
  }

  const newSlide = () => {
    let nid = ""
    st.mutate(tabId, (d) => {
      const r = addSlide(d, doc.slideId)
      nid = r.id
      return r.deck
    })
    st.select(tabId, nid, [])
  }

  return (
    <div className="flex h-full w-full flex-col bg-card">
      {/* panel chrome — same header row the app rails/panels use */}
      <div className="flex shrink-0 items-center justify-between border-b border-border px-3 py-1.5">
        <span className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
          Slides
        </span>
        <span className="flex items-center gap-1">
          <span className="rounded-full bg-muted px-1.5 py-0.5 font-mono text-micro leading-none text-muted-foreground">
            {deck.slides.length}
          </span>
          <button
            title="add slide"
            className="flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
            onClick={newSlide}
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
        </span>
      </div>
      <div
        ref={railRef}
        className="flex-1 space-y-1 overflow-y-auto p-2"
        onDragOver={(e) => {
          e.preventDefault()
          const r = e.currentTarget.getBoundingClientRect()
          const y = e.clientY - r.top + e.currentTarget.scrollTop
          const row = Math.floor(y / (w * (deck.size.h / deck.size.w) + 30))
          setDropIdx(Math.max(0, Math.min(row, deck.slides.length)))
        }}
        onDragLeave={() => setDropIdx(null)}
        onDrop={(e) => {
          e.preventDefault()
          const from = Number(e.dataTransfer.getData("application/x-slide-idx"))
          if (Number.isFinite(from) && dropIdx != null) {
            const id = deck.slides[from]?.id
            if (id) st.mutate(tabId, (d) => moveSlide(d, id, dropIdx))
          }
          setDropIdx(null)
        }}
      >
        {deck.slides.map((s, i) => {
          const active = s.id === doc.slideId
          return (
            <div key={s.id}>
              {dropIdx === i && <div className="mb-1 h-0.5 rounded-full bg-primary" />}
              <div
                className="group flex items-start gap-1.5"
                /* select on pointerdown, not click — the thumbnail is
                 * draggable, so a click with even 1px of motion becomes
                 * a drag and the click event never fires (selection
                 * silently lost). Fires before dragstart, covers the
                 * number column too */
                onPointerDown={(e) => {
                  if (e.button === 2) return // contextmenu handles it
                  if (document.activeElement instanceof HTMLElement)
                    document.activeElement.blur()
                  st.select(tabId, s.id, [])
                }}
              >
                <span
                  className={cn(
                    "w-4 shrink-0 cursor-pointer pt-1 text-right font-mono text-micro leading-none",
                    active ? "font-semibold text-primary" : "text-muted-foreground/60"
                  )}
                >
                  {i + 1}
                </span>
                <div
                  draggable
                  onDragStart={(e) => onDragStart(e, i)}
                  className={cn(
                    "relative min-w-0 flex-1 cursor-pointer overflow-hidden rounded-md bg-white shadow-sm ring-1 transition-shadow",
                    active
                      ? "shadow-md ring-2 ring-primary"
                      : "ring-border/60 hover:shadow-md hover:ring-foreground/25"
                  )}
                  style={{ height: w * (deck.size.h / deck.size.w) }}
                  onContextMenu={(e) => {
                    e.preventDefault()
                    st.select(tabId, s.id, [])
                    setMenu({ x: e.clientX, y: e.clientY, idx: i })
                  }}
                >
                  <SlideThumb deck={deck} slideId={s.id} w={w} />
                  <span className="absolute right-1 top-1 hidden gap-0.5 group-hover:flex">
                    <button
                      title="duplicate"
                      className="flex size-6 items-center justify-center rounded bg-background/95 text-muted-foreground shadow-sm ring-1 ring-border/60 hover:text-foreground"
                      onClick={(e) => {
                        e.stopPropagation()
                        let nid = s.id
                        st.mutate(tabId, (d) => {
                          const r = duplicateSlide(d, s.id)
                          nid = r.id
                          return r.deck
                        })
                        st.select(tabId, nid, [])
                      }}
                    >
                      <Copy className="h-3 w-3" />
                    </button>
                    <button
                      title="delete"
                      className="flex size-6 items-center justify-center rounded bg-background/95 text-muted-foreground shadow-sm ring-1 ring-border/60 hover:text-destructive"
                      onClick={(e) => {
                        e.stopPropagation()
                        st.mutate(tabId, (d) => deleteSlide(d, s.id))
                        const next = useSlides.getState().docs[tabId]?.deck.slides[i] ??
                          useSlides.getState().docs[tabId]?.deck.slides[i - 1]
                        if (next) st.select(tabId, next.id, [])
                      }}
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  </span>
                </div>
              </div>
            </div>
          )
        })}
        {dropIdx === deck.slides.length && <div className="h-0.5 rounded-full bg-primary" />}

      {/* right-click menu — slide ops. `fixed` is safe here: the rail
          isn't inside the scaled stage transform */}
      {menu && menuSlide && (
        <div
          className="fixed inset-0 z-50"
          onPointerDown={() => setMenu(null)}
          onContextMenu={(e) => e.preventDefault()}
        >
          <div
            className="absolute w-40 rounded-md border border-border/60 bg-popover p-1 shadow-lg"
            style={{
              left: Math.min(menu.x, window.innerWidth - 180),
              top: Math.min(menu.y, window.innerHeight - 220),
            }}
            onPointerDown={(e) => e.stopPropagation()}
          >
            <Item label="new slide" onClick={act(() => {
              let nid = ""
              st.mutate(tabId, (d) => {
                const r = addSlide(d, menuSlide.id)
                nid = r.id
                return r.deck
              })
              st.select(tabId, nid, [])
            })} />
            <Item label="duplicate" onClick={act(() => {
              let nid = menuSlide.id
              st.mutate(tabId, (d) => {
                const r = duplicateSlide(d, menuSlide.id)
                nid = r.id
                return r.deck
              })
              st.select(tabId, nid, [])
            })} />
            <div className="my-1 h-px bg-border/50" />
            <Item label="move up" disabled={menuIdx <= 0} onClick={act(() =>
              st.mutate(tabId, (d) => moveSlide(d, menuSlide.id, menuIdx - 1))
            )} />
            <Item label="move down" disabled={menuIdx >= deck.slides.length - 1} onClick={act(() =>
              st.mutate(tabId, (d) => moveSlide(d, menuSlide.id, menuIdx + 1))
            )} />
            <div className="my-1 h-px bg-border/50" />
            <Item label="delete" disabled={deck.slides.length <= 1} onClick={act(() => {
              st.mutate(tabId, (d) => deleteSlide(d, menuSlide.id))
              const next = useSlides.getState().docs[tabId]?.deck.slides[menuIdx] ??
                useSlides.getState().docs[tabId]?.deck.slides[menuIdx - 1]
              if (next) st.select(tabId, next.id, [])
            })} />
          </div>
        </div>
      )}
      </div>
    </div>
  )
}
