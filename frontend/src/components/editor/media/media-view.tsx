/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useCallback, useEffect, useRef, useState, lazy, Suspense } from "react"
import { Code2, Image as ImageIcon, Maximize, ZoomIn, ZoomOut } from "lucide-react"
import { cn } from "@/lib/utils"
import { useWorkbench } from "@/lib/workbench"
import { mediaFlavor, type MediaFlavor } from "@/lib/editor-kind"
import type { PaneTab } from "@/stores/panes"

// svg is text at heart — the source toggle swaps the preview for a
// real editor (lazy, keeps monaco out of the media chunk)
const CodeEditor = lazy(() =>
  import("@/components/editor/code/code-editor").then((m) => ({
    default: m.CodeEditor,
  }))
)

/* Media preview — the image/audio/video host for file tabs. Raster
 * conventions follow VS Code's media-preview extension: starts in
 * "fit", zoom walks a fixed ladder, past 3x the render goes pixelated,
 * the status bar carries zoom% (click resets to fit) + natural size. */

const ZOOM_LEVELS = [
  0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1, 1.5, 2, 3, 5, 7, 10, 15, 20,
]
const MIN_SCALE = 0.1
const MAX_SCALE = 20
const PIXELATION_THRESHOLD = 3

const MIME: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg",
  gif: "image/gif", webp: "image/webp", bmp: "image/bmp",
  ico: "image/x-icon", avif: "image/avif", svg: "image/svg+xml",
  mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg",
  m4a: "audio/mp4", flac: "audio/flac", aac: "audio/aac",
  mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime",
  m4v: "video/mp4",
}

/** Buffer text → renderable src. Binary files arrive base64; svg is
 * utf-8 text, encoded into a data URL (<img> never executes scripts). */
export function mediaSrc(path: string, content: string, encoding?: string): string {
  const ext = path.split(".").pop()?.toLowerCase() ?? ""
  const mime = MIME[ext] ?? "application/octet-stream"
  if (encoding === "base64") return `data:${mime};base64,${content}`
  // utf-8 content (svg always; any other ext means the file was
  // utf-8-decodable text — encode it, btoa would throw past latin-1)
  return `data:${mime};charset=utf-8,${encodeURIComponent(content)}`
}

const checkerboard: React.CSSProperties = {
  backgroundImage:
    "conic-gradient(#555 0 25%, #777 0 50%, #555 0 75%, #777 0)",
  backgroundSize: "16px 16px",
  opacity: 0.35,
}

function ImagePreview({ src, name }: { src: string; name: string }) {
  const [scale, setScale] = useState<number | "fit">("fit")
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null)
  const [tick, setTick] = useState(0)
  const scrollRef = useRef<HTMLDivElement>(null)
  const imgRef = useRef<HTMLImageElement>(null)

  useEffect(() => {
    setScale("fit")
    setNatural(null)
  }, [src])

  /* pane resizes don't re-render by themselves — the fit % would go
   * stale, so a ResizeObserver ticks the label while we're in fit */
  useEffect(() => {
    const el = scrollRef.current
    if (!el || scale !== "fit") return
    const ro = new ResizeObserver(() => setTick((t) => t + 1))
    ro.observe(el)
    return () => ro.disconnect()
  }, [scale])

  const applyZoom = useCallback((next: number | "fit") => {
    if (next !== "fit") {
      next = Math.min(MAX_SCALE, Math.max(MIN_SCALE, next))
      // keep the viewport's center anchored while scaling
      const el = scrollRef.current
      if (el) {
        const dx = (el.scrollLeft + el.clientWidth / 2) / el.scrollWidth
        const dy = (el.scrollTop + el.clientHeight / 2) / el.scrollHeight
        requestAnimationFrame(() => {
          el.scrollLeft = el.scrollWidth * dx - el.clientWidth / 2
          el.scrollTop = el.scrollHeight * dy - el.clientHeight / 2
        })
      }
    }
    setScale(next)
  }, [])

  const zoomStep = useCallback(
    (dir: 1 | -1) => {
      let cur = scale
      if (cur === "fit") {
        // first zoom out of fit starts at the image's current display ratio
        const img = imgRef.current
        cur = img?.naturalWidth
          ? img.clientWidth / img.naturalWidth
          : 1
      }
      const idx = ZOOM_LEVELS.findIndex((z) =>
        dir === 1 ? z > cur : z >= cur
      )
      const next =
        dir === 1
          ? idx === -1
            ? MAX_SCALE // already at/past the top — stay, never wrap
            : ZOOM_LEVELS[idx]
          : (ZOOM_LEVELS[idx - 1] ?? MIN_SCALE)
      applyZoom(next)
    },
    [scale, applyZoom]
  )

  /* ctrl+wheel zoom, like the canvas and media-preview */
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return
      e.preventDefault()
      zoomStep(e.deltaY < 0 ? 1 : -1)
    }
    el.addEventListener("wheel", onWheel, { passive: false })
    return () => el.removeEventListener("wheel", onWheel)
  }, [zoomStep])

  const pixelated =
    scale !== "fit" && scale >= PIXELATION_THRESHOLD
  void tick // fit % reads live layout — the tick forces re-render on resize
  const zoomLabel =
    scale === "fit"
      ? natural && imgRef.current?.clientWidth
        ? `${Math.round((imgRef.current.clientWidth / natural.w) * 100)}%`
        : "—"
      : `${Math.round(scale * 100)}%`

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-1 border-b border-border/40 px-2 py-1">
        <button
          type="button"
          aria-label="zoom out"
          className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
          onClick={() => zoomStep(-1)}
        >
          <ZoomOut className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          title="reset zoom to fit"
          className="min-w-12 rounded px-1 py-0.5 text-center font-mono text-micro text-muted-foreground hover:bg-accent hover:text-foreground"
          onClick={() => applyZoom("fit")}
        >
          {zoomLabel}
        </button>
        <button
          type="button"
          aria-label="zoom in"
          className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
          onClick={() => zoomStep(1)}
        >
          <ZoomIn className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          aria-label="fit to window"
          title="fit to window"
          className={cn(
            "rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground",
            scale === "fit" && "bg-accent text-foreground"
          )}
          onClick={() => applyZoom("fit")}
        >
          <Maximize className="h-3.5 w-3.5" />
        </button>
        <span className="ml-auto truncate text-micro text-muted-foreground">
          {name}
        </span>
      </div>

      <div
        ref={scrollRef}
        className="relative min-h-0 flex-1 overflow-auto"
        onDoubleClick={() => applyZoom(scale === "fit" ? 1 : "fit")}
      >
        <div className="absolute inset-0" style={checkerboard} />
        <div
          className={cn(
            "relative flex min-h-full min-w-full items-center justify-center p-4",
            scale === "fit" && "h-full"
          )}
        >
          <img
            ref={imgRef}
            src={src}
            alt={name}
            draggable={false}
            onLoad={(e) => {
              const img = e.currentTarget
              // svg with only a viewBox reports 0×0 — fall back to the
              // rendered box so zoom has something to scale
              setNatural(
                img.naturalWidth
                  ? { w: img.naturalWidth, h: img.naturalHeight }
                  : { w: img.clientWidth || 300, h: img.clientHeight || 150 }
              )
            }}
            className={cn(
              "select-none",
              scale === "fit" && "max-h-full max-w-full object-contain",
              pixelated && "[image-rendering:pixelated]"
            )}
            style={
              scale === "fit" || !natural
                ? undefined
                : { width: natural.w * scale }
            }
          />
        </div>
      </div>

      <div className="flex items-center justify-end gap-3 border-t border-border/40 px-2 py-1 font-mono text-micro text-muted-foreground">
        {natural && (
          <span>
            {natural.w} × {natural.h}
          </span>
        )}
      </div>
    </div>
  )
}

/** Media editor — image preview, native audio/video players. View-only:
 * binary buffers can't be edited in Monaco anyway. */
export function MediaView({ tab }: { tab: PaneTab }) {
  const buf = useWorkbench((s) => s.buffers[tab.id])
  const [source, setSource] = useState(false)
  const flavor: MediaFlavor = mediaFlavor(tab.path)
  const isSvg = tab.path?.toLowerCase().endsWith(".svg") ?? false

  if (!buf)
    return (
      <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
        Loading…
      </div>
    )

  // svg source mode — edits flow through the buffer/dirty/save path
  // like any code file; saves land in utf-8 (svg is always text)
  if (isSvg && source)
    return (
      <div className="flex h-full flex-col">
        <SvgToggleBar onToggle={() => setSource(false)} />
        <div className="min-h-0 flex-1">
          <Suspense
            fallback={
              <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
                Loading editor…
              </div>
            }
          >
            <CodeEditor tab={tab} kind="media" />
          </Suspense>
        </div>
      </div>
    )

  const src = mediaSrc(tab.path ?? tab.title, buf.content, buf.encoding)

  if (flavor === "image")
    return (
      <div className="relative h-full">
        <ImagePreview src={src} name={tab.title} />
        {isSvg && <SvgToggle onToggle={() => setSource(true)} />}
      </div>
    )

  const Tag = flavor
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 p-6">
      <span className="text-xs text-muted-foreground">{tab.title}</span>
      <Tag
        src={src}
        controls
        className={cn(flavor === "video" && "max-h-full max-w-full")}
      />
    </div>
  )
}

function SvgToggle({ onToggle }: { onToggle: () => void }) {
  return (
    <button
      type="button"
      aria-label="edit svg source"
      title="edit svg source"
      className="absolute right-2 top-10 z-10 rounded bg-background/80 p-1 text-muted-foreground ring-1 ring-border/40 hover:text-foreground"
      onClick={onToggle}
    >
      <Code2 className="h-3.5 w-3.5" />
    </button>
  )
}

function SvgToggleBar({ onToggle }: { onToggle: () => void }) {
  return (
    <div className="flex items-center gap-2 border-b border-border/40 px-2 py-1">
      <button
        type="button"
        aria-label="show preview"
        className="flex items-center gap-1 rounded px-1.5 py-0.5 text-micro text-muted-foreground hover:bg-accent hover:text-foreground"
        onClick={onToggle}
      >
        <ImageIcon className="h-3 w-3" />
        preview
      </button>
      <span className="ml-auto text-micro text-muted-foreground">svg source</span>
    </div>
  )
}
