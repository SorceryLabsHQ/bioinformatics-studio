/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* SlidesView — the file editor for .pptx/.slides. Layout: slides rail |
 * stage | inspector, toolbar on top. Ingest: backups[tabId] carries
 * deck JSON (live edits + remote windows); buffers[tabId].content is
 * the real pptx bytes (base64). */

import { useCallback, useEffect, useRef, useState } from "react"
import { toast } from "sonner"
import { useWorkbench } from "@/lib/workbench"
import {
  ResizablePanelGroup, ResizablePanel, ResizableHandle,
} from "@/components/ui/resizable"
import type { PaneTab } from "@/stores/panes"
import { useSlides } from "./store"
import { canonical, makeText, newDeck, uid } from "./model/ops"
import { clipGet, clipSet } from "./model/clipboard"
import type { DeckDoc } from "./model/types"
import { readPptx } from "./model/pptx-read"
import { readPpt } from "./model/ppt-read"
import { useSurface } from "@/lib/studio"
import { usePanes } from "@/stores/panes"
import {
  slidesAgentCall, slidesAgentState, type SlidesAgentDeps,
} from "./agent"
import { saveSlides } from "./bridge"
import { domToPng } from "./view/snapshot"
import { api } from "@/lib/api"
import { SlideStage } from "./view/stage"
import { SlidesRail } from "./view/rail"
import { Toolbar, Inspector } from "./view/chrome"
import { PresentMode } from "./view/present"
import { RichTextOverlay } from "./view/rich-text"
import { subscribeCollab } from "./collab"

function b64ToBuf(b64: string): ArrayBuffer {
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out.buffer
}

export function SlidesView({ tab }: { tab: PaneTab }) {
  const tabId = tab.id
  const doc = useSlides((s) => s.docs[tabId])
  const backups = useWorkbench((s) => s.backups[tabId])
  const buf = useWorkbench((s) => s.buffers[tabId])
  const [loadErr, setLoadErr] = useState("")
  const stageWrap = useRef<HTMLDivElement>(null)
  const [fit, setFit] = useState(1)

  /* ---- ingest: deck JSON (backup = live text) or pptx bytes (buffer) ---- */
  useEffect(() => {
    let dead = false
    ;(async () => {
      try {
        const live = backups ?? buf?.content
        if (live == null) return
        if (live === "") {
          /* newly created file — start a fresh widescreen deck; the
           * first save writes real .pptx bytes via the bridge */
          useSlides.getState().ingest(tabId, newDeck())
          return
        }
        /* don't trust buf.encoding here — after saveFile the buffer
         * can carry fresh pptx bytes while the encoding flag is
         * stale/utf-8, and JSON.parse on "UEsDB…" throws. Branch on
         * the content itself: deck JSON starts with '{'. */
        if (!live.trimStart().startsWith("{")) {
          const bytes = b64ToBuf(live)
          /* sniff the container, not the extension: OLE2 magic
           * (D0CF11E0) → legacy .ppt read best-effort (no master/layout
           * inheritance); ZIP magic → .pptx. This also keeps a .ppt tab
           * loadable after a save rewrites it as pptx bytes. */
          const b = new Uint8Array(bytes.slice(0, 4))
          const deck = b[0] === 0xd0 && b[1] === 0xcf && b[2] === 0x11 && b[3] === 0xe0
            ? readPpt(bytes)
            : await readPptx(bytes)
          if (!dead) useSlides.getState().ingest(tabId, deck)
          return
        }
        // utf-8: .slides JSON or a live backup (deck JSON)
        const parsed = JSON.parse(live) as DeckDoc
        if (parsed.v !== 1 || !Array.isArray(parsed.slides)) {
          // .slides file that's actually empty → fresh deck
          if (live.trim() === "") useSlides.getState().ingest(tabId, newDeck())
          else setLoadErr("unrecognized slides document")
          return
        }
        useSlides.getState().ingest(tabId, parsed)
      } catch (e) {
        if (!dead)
          setLoadErr(
            e instanceof Error ? e.message : "couldn't parse presentation"
          )
      }
    })()
    return () => {
      dead = true
    }
  }, [tabId, backups, buf?.content, buf?.encoding, tab.path])

  /* ---- zoom-to-fit ------------------------------------------------------- */
  useEffect(() => {
    const el = stageWrap.current
    if (!el || !doc) return
    const update = () => {
      const r = el.getBoundingClientRect()
      const s = Math.min(
        (r.width - 48) / doc.deck.size.w,
        (r.height - 48) / doc.deck.size.h
      )
      setFit(Math.max(0.05, s))
    }
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [doc?.deck.size.w, doc?.deck.size.h, doc])

  /* ---- keyboard ----------------------------------------------------------- */
  const onKey = useCallback(
    (e: KeyboardEvent) => {
      const d = useSlides.getState().docs[tabId]
      if (!d || d.editingElId) return
      /* typing targets keep their keys — the tagName check misses
       * contenteditable surfaces (the chat composer is a ProseMirror
       * div, so arrows nudged shapes and Backspace deleted them
       * while chatting next to an open deck) */
      const el = e.target as HTMLElement
      if (
        el.tagName === "INPUT" ||
        el.tagName === "TEXTAREA" ||
        el.tagName === "SELECT" ||
        el.isContentEditable ||
        !!el.closest?.("[contenteditable]")
      )
        return
      const mod = e.metaKey || e.ctrlKey
      if (mod && e.key.toLowerCase() === "z" && !e.shiftKey) {
        e.preventDefault(); useSlides.getState().undo(tabId)
      } else if ((mod && e.key.toLowerCase() === "y") || (mod && e.shiftKey && e.key.toLowerCase() === "z")) {
        e.preventDefault(); useSlides.getState().redo(tabId)
      } else if (e.key === "Delete" || e.key === "Backspace") {
        if (!d.elIds.length) return
        e.preventDefault()
        useSlides.getState().mutate(tabId, (dd) => ({
          ...dd,
          slides: dd.slides.map((s) => s.id !== d.slideId ? s : {
            ...s, elements: s.elements.filter((x) => !d.elIds.includes(x.id)),
          }),
        }))
        useSlides.getState().selectEls(tabId, [])
      } else if (mod && (e.key.toLowerCase() === "c" || e.key.toLowerCase() === "x")) {
        /* element clipboard, not the OS one — Cmd+C on a shape would
         * otherwise copy rendered DOM as text/html and Cmd+V would
         * paste that markup into whatever had focus */
        const slide = d.deck.slides.find((s) => s.id === d.slideId)
        const els = slide?.elements.filter((x) => d.elIds.includes(x.id)) ?? []
        if (!els.length) return
        e.preventDefault()
        clipSet(els, d.slideId)
        if (e.key.toLowerCase() === "x") {
          useSlides.getState().mutate(tabId, (dd) => ({
            ...dd,
            slides: dd.slides.map((s) => s.id !== d.slideId ? s : {
              ...s, elements: s.elements.filter((x) => !d.elIds.includes(x.id)),
            }),
          }))
          useSlides.getState().selectEls(tabId, [])
        }
      } else if (mod && e.key.toLowerCase() === "v") {
        const clip = clipGet()
        if (!clip?.els.length) return
        e.preventDefault()
        const sameSlide = clip.fromSlide === d.slideId
        const copies = clip.els.map((x) => ({
          ...x, id: uid(),
          left: x.left + (sameSlide ? 16 : 0),
          top: x.top + (sameSlide ? 16 : 0),
        }))
        useSlides.getState().mutate(tabId, (dd) => ({
          ...dd,
          slides: dd.slides.map((s) => s.id !== d.slideId ? s : {
            ...s, elements: [...s.elements, ...copies],
          }),
        }))
        useSlides.getState().selectEls(tabId, copies.map((c) => c.id))
      } else if (mod && e.key.toLowerCase() === "a") {
        e.preventDefault()
        const slide = d.deck.slides.find((s) => s.id === d.slideId)
        useSlides.getState().selectEls(tabId, slide?.elements.map((x) => x.id) ?? [])
      } else if (mod && e.key.toLowerCase() === "d") {
        e.preventDefault()
        const slide = d.deck.slides.find((s) => s.id === d.slideId)
        const els = slide?.elements.filter((x) => d.elIds.includes(x.id)) ?? []
        if (!els.length) return
        const copies = els.map((x) => ({
          /* new id per copy — keeping the original's makes React render
           * one ElementView for both (duplicate key) and every id-based
           * op (move/update/select) hits the pair as one */
          ...JSON.parse(JSON.stringify(x)), id: uid(),
          left: x.left + 16, top: x.top + 16,
        }))
        useSlides.getState().mutate(tabId, (dd) => ({
          ...dd,
          slides: dd.slides.map((s) => s.id !== d.slideId ? s : {
            ...s, elements: [...s.elements, ...copies],
          }),
        }))
        useSlides.getState().selectEls(tabId, copies.map((c) => c.id))
      } else if (e.key.startsWith("Arrow")) {
        if (!d.elIds.length) {
          /* nothing selected → rail-style navigation: Up/Left prev
           * slide, Down/Right next slide */
          const idx = d.deck.slides.findIndex((s) => s.id === d.slideId)
          const next =
            e.key === "ArrowDown" || e.key === "ArrowRight"
              ? idx + 1
              : idx - 1
          const target = d.deck.slides[next]
          if (target) {
            e.preventDefault()
            useSlides.getState().select(tabId, target.id, [])
          }
          return
        }
        e.preventDefault()
        const step = e.shiftKey ? 10 : 1
        const dx = e.key === "ArrowLeft" ? -step : e.key === "ArrowRight" ? step : 0
        const dy = e.key === "ArrowUp" ? -step : e.key === "ArrowDown" ? step : 0
        useSlides.getState().mutate(tabId, (dd) => ({
          ...dd,
          slides: dd.slides.map((s) => s.id !== d.slideId ? s : {
            ...s,
            elements: s.elements.map((x) =>
              d.elIds.includes(x.id) && !x.locked
                ? { ...x, left: x.left + dx, top: x.top + dy } : x
            ),
          }),
        }))
      } else if (!mod && !e.shiftKey && e.key.toLowerCase() === "t") {
        /* T → centered text box, straight into edit mode (same as the
         * toolbar button) */
        e.preventDefault()
        const el = makeText(
          d.deck.size.w / 2 - 160, d.deck.size.h / 2 - 40, 320, 80
        )
        const st = useSlides.getState()
        st.mutate(tabId, (dd) => ({
          ...dd,
          slides: dd.slides.map((s) =>
            s.id === d.slideId ? { ...s, elements: [...s.elements, el] } : s
          ),
        }))
        st.selectEls(tabId, [el.id])
        st.setEditing(tabId, el.id)
      } else if (e.key === "Escape") {
        if (d.presenting) useSlides.getState().setPresenting(tabId, false)
        else useSlides.getState().selectEls(tabId, [])
      }
    },
    [tabId]
  )
  useEffect(() => {
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [onKey])

  /* multi-user live ops (collab.slides via /ws) — one app-level sub */
  useEffect(() => subscribeCollab(), [])

  /* ---- agent surface: slides:<tabId> — getState reports the deck
   * outline, call() drives the ops adapter (deps read live store state
   * so the registry never holds a stale closure) */
  const agentDeps = (): SlidesAgentDeps => ({
    meta: () => ({ path: tab.path, title: tab.title, ws: tab.ws }),
    doc: () => useSlides.getState().docs[tabId],
    mutate: (fn) => useSlides.getState().mutate(tabId, fn),
    select: (slideId, elIds) => useSlides.getState().select(tabId, slideId, elIds),
    selectEls: (elIds) => useSlides.getState().selectEls(tabId, elIds),
    setEditing: (elId) => useSlides.getState().setEditing(tabId, elId),
    setZoom: (z) => useSlides.getState().setZoom(tabId, z),
    setPresenting: (on, idx) => useSlides.getState().setPresenting(tabId, on, idx),
    undo: () => useSlides.getState().undo(tabId),
    redo: () => useSlides.getState().redo(tabId),
    save: () => saveSlides(tabId, false),
    /* rasterize the mounted stage — the registry's element hook
     * (stageWrap) is where the slide DOM lives */
    snapshotPng: async () => {
      const el = stageWrap.current?.querySelector<HTMLElement>("[data-stage]")
      if (!el) throw new Error("the slide stage isn't on screen")
      return domToPng(el, 2)
    },
    uploadImage: async (blob, name) => {
      const att = await api.agentUpload(
        new File([blob], name, { type: "image/png" }))
      const path = att?.path as string | undefined
      if (!path) throw new Error("snapshot upload returned no path")
      return { path }
    },
  })
  const activateTab = () => {
    const loc = usePanes.getState().findTab(tabId)
    if (loc) usePanes.getState().activate(loc.area, loc.paneId, tabId)
  }
  useSurface({
    id: `slides:${tabId}`,
    kind: "surface",
    label: tab.title || "Slides",
    keywords: [
      "slides", "pptx", "ppt", "deck", "presentation", "powerpoint",
      ...(tab.path ? [tab.path, tab.path.split("/").pop() ?? ""] : []),
    ],
    element: () => stageWrap.current,
    /* "open" on a mounted deck = bring its tab to front, same as the
     * ngl viewer's scroll-into-view fallback */
    open: activateTab,
    select: activateTab,
    getState: () => slidesAgentState(agentDeps()),
    call: (op, args) => slidesAgentCall(agentDeps(), op, args),
  })

  /* ---- render ------------------------------------------------------------- */
  if (!buf) {
    return (
      <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
        Loading…
      </div>
    )
  }
  if (loadErr) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 text-xs text-muted-foreground">
        <p>{loadErr}</p>
        {tab.path?.endsWith(".ppt") && (
          <p className="text-micro">keynote/libreoffice can convert: File → Export To → PowerPoint</p>
        )}
      </div>
    )
  }
  if (!doc) {
    return (
      <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
        Parsing presentation…
      </div>
    )
  }

  const scale = doc.zoom > 0 ? doc.zoom : fit
  const dirty = canonical(doc.deck) !== doc.savedJson

  return (
    <div className="flex h-full flex-col bg-background">
      <Toolbar tabId={tabId} dirty={dirty} />
      {doc.pendingRemote && (
        <div className="flex items-center gap-3 border-b border-border/40 bg-amber-500/10 px-3 py-1.5 text-micro">
          <span>Remote changes arrived while you had edits.</span>
          <button
            className="rounded bg-accent px-2 py-0.5 hover:bg-accent/70"
            onClick={() => {
              useSlides.getState().adoptRemote(tabId)
              toast.info("adopted remote version — your edits were replaced")
            }}
          >
            adopt remote
          </button>
        </div>
      )}
      <ResizablePanelGroup orientation="horizontal" className="min-h-0 flex-1">
        <ResizablePanel id="rail" defaultSize="14%" minSize="10%" maxSize="30%">
          <SlidesRail tabId={tabId} />
        </ResizablePanel>
        <ResizableHandle withHandle />
        <ResizablePanel id="stage" defaultSize="68%" minSize="40%">
          <div
            ref={stageWrap}
            className="relative h-full min-w-0 overflow-auto bg-muted/40"
            style={{ scrollbarWidth: "thin" }}
          >
            {/* w-max grows past the viewport when zoomed in (scrollable);
             * min-w/h-full keeps justify-center centering the slide
             * when it fits. The old absolute+translate hack clipped the
             * slide's top/left edge at high zoom. */}
            <div className="flex min-h-full w-max min-w-full items-center justify-center">
              <div className="p-6">
                <SlideStage tabId={tabId} scale={scale} />
              </div>
            </div>
            {doc.editingElId && <RichTextOverlay tabId={tabId} scale={scale} />}
          </div>
        </ResizablePanel>
        <ResizableHandle withHandle />
        <ResizablePanel id="inspector" defaultSize="18%" minSize="12%" maxSize="32%">
          <Inspector tabId={tabId} />
        </ResizablePanel>
      </ResizablePanelGroup>
      {doc.presenting && <PresentMode tabId={tabId} />}
    </div>
  )
}

export { canonical }
export default SlidesView
