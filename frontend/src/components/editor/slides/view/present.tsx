/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Present mode — fullscreen overlay, arrow/space navigation, Esc exits. */

import { useEffect } from "react"
import { X } from "lucide-react"
import { useSlides } from "../store"
import { SlideThumb } from "./stage"

export function PresentMode({ tabId }: { tabId: string }) {
  const doc = useSlides((s) => s.docs[tabId])
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const d = useSlides.getState().docs[tabId]
      if (!d?.presenting) return
      const n = d.deck.slides.length
      if (e.key === "ArrowRight" || e.key === " " || e.key === "PageDown")
        useSlides.getState().setPresenting(
          tabId, true, Math.min((d.presentIdx ?? 0) + 1, n - 1))
      else if (e.key === "ArrowLeft" || e.key === "PageUp")
        useSlides.getState().setPresenting(
          tabId, true, Math.max((d.presentIdx ?? 0) - 1, 0))
      else if (e.key === "Escape" || e.key === "End")
        useSlides.getState().setPresenting(
          tabId, e.key === "End" ? false : false)
    }
    window.addEventListener("keydown", onKey, true)
    return () => window.removeEventListener("keydown", onKey, true)
  }, [tabId])

  if (!doc?.presenting) return null
  const idx = Math.min(doc.presentIdx ?? 0, doc.deck.slides.length - 1)
  const slide = doc.deck.slides[idx]

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black"
      onClick={() =>
        useSlides.getState().setPresenting(
          tabId, true, Math.min(idx + 1, doc.deck.slides.length - 1))
      }
    >
      <button
        className="absolute right-4 top-4 rounded-full bg-white/10 p-2 text-white/70 hover:text-white"
        onClick={(e) => {
          e.stopPropagation()
          useSlides.getState().setPresenting(tabId, false)
        }}
      >
        <X className="h-4 w-4" />
      </button>
      <div style={{ width: "min(100vw, 177.8vh)", aspectRatio: `${doc.deck.size.w}/${doc.deck.size.h}` }}>
        <SlideThumb
          deck={doc.deck} slideId={slide.id}
          w={Math.min(window.innerWidth, window.innerHeight * (doc.deck.size.w / doc.deck.size.h))}
        />
      </div>
      <div className="absolute bottom-4 left-1/2 -translate-x-1/2 rounded bg-white/10 px-2 py-0.5 text-xs text-white/70">
        {idx + 1} / {doc.deck.slides.length}
      </div>
      {slide.notes && (
        <div className="absolute bottom-4 left-4 max-w-xs rounded bg-white/10 px-2 py-1 text-xs text-white/60">
          {slide.notes}
        </div>
      )}
    </div>
  )
}
