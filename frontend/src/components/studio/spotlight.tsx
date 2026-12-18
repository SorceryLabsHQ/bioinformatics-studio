/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* The spotlight — one portal rendering every mark studio_control
 * placed. Rings track their element live (layout shifts mid-pulse
 * follow the element, not the original rect) via rAF + ResizeObserver.
 * pulse marks auto-fade after ~3s; persist marks hold until
 * clear_marks. pointer-events: none — the agent points, it never
 * intercepts the user's clicks. */

import { useEffect, useRef, useState } from "react"
import { createPortal } from "react-dom"
import { useStudio, studioElement } from "@/lib/studio"
import { cn } from "@/lib/utils"

const PULSE_MS = 3200

interface Ring {
  controlId: string
  kind: "pulse" | "persist"
  rect: DOMRect
}

export function StudioSpotlight() {
  const marks = useStudio((s) => s.marks)
  const [rings, setRings] = useState<Ring[]>([])
  const raf = useRef(0)

  // expire pulse marks — persisted ones hold until clear_marks
  useEffect(() => {
    if (!marks.some((m) => m.kind === "pulse")) return
    const t = window.setTimeout(
      () =>
        useStudio.setState((s) => ({
          marks: s.marks.filter(
            (m) => m.kind !== "pulse" || Date.now() - m.t0 < PULSE_MS
          ),
        })),
      PULSE_MS + 60
    )
    return () => window.clearTimeout(t)
  }, [marks])

  // scroll targets into view once per mark — not per frame
  useEffect(() => {
    for (const m of marks)
      studioElement(m.controlId)?.scrollIntoView({ block: "nearest" })
  }, [marks])

  // track element rects every frame while any mark lives
  useEffect(() => {
    if (!marks.length) {
      setRings([])
      return
    }
    const tick = () => {
      setRings(
        marks.flatMap((m) => {
          const el = studioElement(m.controlId)
          if (!el || !el.isConnected) return []
          return [{ controlId: m.controlId, kind: m.kind, rect: el.getBoundingClientRect() }]
        })
      )
      raf.current = requestAnimationFrame(tick)
    }
    tick()
    return () => cancelAnimationFrame(raf.current)
  }, [marks])

  if (!rings.length) return null

  const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches

  return createPortal(
    <div
      data-slot="studio-spotlight"
      className="pointer-events-none fixed inset-0 z-[100]"
      aria-hidden
    >
      {/* dim — the "look here" moment */}
      <div className="absolute inset-0 bg-background/40" />
      {rings.map((r) => (
        <div
          key={r.controlId}
          data-control-mark={r.controlId}
          className={cn(
            "absolute rounded-md ring-2 ring-primary shadow-[0_0_24px_4px] shadow-primary/40 bg-transparent",
            r.kind === "pulse" && !reduced && "animate-pulse"
          )}
          style={{
            left: r.rect.left - 6,
            top: r.rect.top - 6,
            width: r.rect.width + 12,
            height: r.rect.height + 12,
          }}
        />
      ))}
      {/* clear affordance lives OUTSIDE pointer-events:none would
          need events — marks clear on clear_marks or expiry */}
    </div>,
    document.body
  )
}
