/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Guided product tour — a step list plus a dimmed overlay whose
 * spotlight hole tracks the target element, with a card that follows
 * it. quickstart-tour.tsx declares the steps and decides when to run.
 *
 * Targets are plain CSS selectors; landmark elements carry
 * `data-tour="…"` attributes so restyles don't silently break steps.
 * While a step is active the target rect is re-read every frame —
 * panel resizes don't emit window resize events and the ring must
 * follow live layout. Pure CSS transitions, no animation lib. */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react"
import { createPortal } from "react-dom"
import { X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { BLogoIcon } from "@/components/b-logo-icon"
import { cn } from "@/lib/utils"
import { track } from "@/lib/posthog"

export interface TourStep {
  /** CSS selector of the element to spotlight — a missing or
   *  zero-size target falls back to a centered card */
  selector: string
  /** card body — <TourStepContent> gives the standard title + text */
  content: ReactNode
  /** preferred side for the card relative to the target */
  position?: "top" | "bottom" | "left" | "right"
  /** padding (px) between the target rect and the spotlight edge */
  padding?: number
  /** set false to hide the "Skip tour" link on this step */
  showSkip?: boolean
  /** fired when the step becomes current — reveal whatever container
   *  holds the target (open its panel, expand the terminal dock, …) */
  onEnter?: () => void
}

interface TourState {
  active: boolean
  /** 0-based step index, -1 when inactive */
  index: number
  total: number
  start: (steps: TourStep[]) => void
  end: () => void
  next: () => void
  prev: () => void
}

const TourContext = createContext<TourState | null>(null)

export function useTour() {
  const ctx = useContext(TourContext)
  if (!ctx) throw new Error("useTour must be used within <TourProvider>")
  return ctx
}

export function TourStepContent({
  title,
  children,
}: {
  title: string
  children: ReactNode
}) {
  return (
    <div className="space-y-1">
      <h3 className="text-sm font-medium">{title}</h3>
      <p className="text-xs leading-relaxed text-muted-foreground">
        {children}
      </p>
    </div>
  )
}

const GAP = 12

/* Card placement relative to the target rect — pure so it stays
 * testable. Prefers the requested side, falls back to clamping inside
 * the viewport; a null element centers the card. */
export function placeCard(
  el: { top: number; left: number; width: number; height: number } | null,
  position: TourStep["position"],
  card: { width: number; height: number },
  viewport: { width: number; height: number },
): { top: number; left: number } {
  if (!el) {
    return {
      top: Math.max(GAP, (viewport.height - card.height) / 2),
      left: Math.max(GAP, (viewport.width - card.width) / 2),
    }
  }
  const rightHalf = el.left + el.width / 2 > viewport.width / 2
  let top = el.top
  let left = el.left
  switch (position ?? "bottom") {
    case "top":
      top = el.top - GAP - card.height
      left = rightHalf ? el.left + el.width - card.width : el.left
      break
    case "bottom":
      top = el.top + el.height + GAP
      left = rightHalf ? el.left + el.width - card.width : el.left
      break
    case "left":
      left = el.left - GAP - card.width
      top = el.top + el.height / 2 - card.height / 2
      break
    case "right":
      left = el.left + el.width + GAP
      top = el.top + el.height / 2 - card.height / 2
      break
  }
  top = Math.max(GAP, Math.min(top, viewport.height - card.height - GAP))
  left = Math.max(GAP, Math.min(left, viewport.width - card.width - GAP))
  return { top, left }
}

function sameRect(a: DOMRect | null, b: DOMRect | null) {
  if (!a || !b) return a === b
  return (
    a.top === b.top &&
    a.left === b.left &&
    a.width === b.width &&
    a.height === b.height
  )
}

export function TourProvider({ children }: { children: ReactNode }) {
  const [steps, setSteps] = useState<TourStep[]>([])
  const [index, setIndex] = useState(-1)
  const [rect, setRect] = useState<DOMRect | null>(null)
  const [cardSize, setCardSize] = useState({ width: 320, height: 160 })
  const cardRef = useRef<HTMLDivElement | null>(null)
  const active = index >= 0

  const end = useCallback(() => {
    // X / "Skip tour" / Escape — the mid-tour abandon signal
    track("tour_abandoned", { step: index + 1, total: steps.length })
    setIndex(-1)
  }, [index, steps.length])
  const start = useCallback((s: TourStep[]) => {
    setSteps(s)
    setIndex(s.length ? 0 : -1)
  }, [])
  const next = useCallback(() => {
    if (index >= steps.length - 1) track("tour_completed")
    setIndex((i) => (i >= steps.length - 1 ? -1 : i + 1))
  }, [index, steps.length])
  const prev = useCallback(() => setIndex((i) => (i > 0 ? i - 1 : i)), [])

  // per-step enter hook — reveal whatever container holds the target
  useEffect(() => {
    if (active) steps[index]?.onEnter?.()
    // steps identity changes every render in the caller — only the
    // index transition should re-fire onEnter
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [index, active])

  // track the target's rect every frame while active — panels resize
  // without emitting window resize, and scrollIntoView animates
  useEffect(() => {
    if (!active) {
      setRect(null)
      return
    }
    let raf = 0
    let scrolled = false
    const tick = () => {
      const el = document.querySelector(steps[index]?.selector ?? "")
      let r = el?.getBoundingClientRect() ?? null
      if (r && r.width < 2 && r.height < 2) r = null
      if (r && !scrolled && (r.top < 0 || r.bottom > window.innerHeight)) {
        el?.scrollIntoView({ block: "nearest" })
        scrolled = true
      }
      setRect((prev) => (sameRect(prev, r) ? prev : r))
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [active, index, steps])

  // measure the card so placement can clamp to the viewport
  useEffect(() => {
    const el = cardRef.current
    if (!el) return
    const ro = new ResizeObserver(([e]) =>
      setCardSize({
        width: e.contentRect.width,
        height: e.contentRect.height,
      }),
    )
    ro.observe(el)
    return () => ro.disconnect()
  }, [active, index])

  // arrow keys walk the tour, escape ends it
  useEffect(() => {
    if (!active) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "ArrowRight") next()
      else if (e.key === "ArrowLeft") prev()
      else if (e.key === "Escape") end()
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [active, next, prev, end])

  const step = active ? steps[index] : undefined
  const pad = step?.padding ?? 8
  const pos = useMemo(
    () =>
      placeCard(rect, step?.position, cardSize, {
        width: window.innerWidth,
        height: window.innerHeight,
      }),
    [rect, step?.position, cardSize],
  )
  const last = index === steps.length - 1

  const value = useMemo<TourState>(
    () => ({ active, index, total: steps.length, start, end, next, prev }),
    [active, index, steps.length, start, end, next, prev],
  )

  return (
    <TourContext.Provider value={value}>
      {children}
      {active &&
        step &&
        createPortal(
          <div
            className="fixed inset-0 z-[90]"
            role="dialog"
            aria-modal="true"
            aria-label="Product tour"
          >
            {/* dim with a spotlight hole punched through an SVG mask —
                the svg swallows clicks so the tour drives */}
            <svg className="animate-in fade-in absolute inset-0 h-full w-full duration-200">
              <defs>
                <mask id="sorcery-tour-mask">
                  <rect width="100%" height="100%" fill="white" />
                  {rect && (
                    <rect
                      x={rect.left - pad}
                      y={rect.top - pad}
                      width={rect.width + pad * 2}
                      height={rect.height + pad * 2}
                      rx={10}
                      fill="black"
                    />
                  )}
                </mask>
              </defs>
              <rect
                width="100%"
                height="100%"
                fill="rgb(0 0 0 / 0.5)"
                mask="url(#sorcery-tour-mask)"
              />
            </svg>
            {rect && (
              <div
                aria-hidden
                className={cn(
                  "ring-primary shadow-primary/40 absolute rounded-lg ring-2",
                  "shadow-[0_0_24px_4px] transition-all duration-300",
                )}
                style={{
                  left: rect.left - pad,
                  top: rect.top - pad,
                  width: rect.width + pad * 2,
                  height: rect.height + pad * 2,
                }}
              />
            )}
            <div
              ref={cardRef}
              className={cn(
                "bg-popover text-popover-foreground absolute w-80 overflow-hidden rounded-xl",
                "ring-foreground/10 animate-in fade-in text-sm shadow-lg ring-1",
                "transition-[top,left] duration-300",
              )}
              style={{ top: pos.top, left: pos.left }}
            >
              {/* slim header — B mark + wordmark left, step pill right */}
              <div className="border-border/60 flex items-center justify-between border-b py-2 pl-3 pr-2">
                <div className="flex items-center gap-1.5">
                  <BLogoIcon className="h-4 w-4" />
                  <span className="font-serif text-xs tracking-tight">
                    Sorcery Studio
                  </span>
                </div>
                <div className="bg-background/70 ring-foreground/10 flex items-center gap-1 rounded-full py-0.5 pl-2.5 pr-1 ring-1 backdrop-blur-sm">
                  <span className="text-muted-foreground text-xs tabular-nums">
                    {index + 1} / {steps.length}
                  </span>
                  <button
                    aria-label="End tour"
                    onClick={end}
                    className="text-muted-foreground hover:bg-accent hover:text-foreground inline-flex h-5 w-5 items-center justify-center rounded-full transition-colors"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              </div>
              <div className="p-4">
              <div key={index} className="animate-in fade-in duration-200">
                {step.content}
              </div>
              <div className="mt-4 flex items-center justify-between">
                {(step.showSkip ?? true) && !last ? (
                  <button
                    onClick={end}
                    className="text-muted-foreground hover:text-foreground text-xs transition-colors"
                  >
                    Skip tour
                  </button>
                ) : (
                  <span />
                )}
                <div className="flex gap-2">
                  {index > 0 && (
                    <Button variant="outline" size="sm" onClick={prev}>
                      Back
                    </Button>
                  )}
                  <Button size="sm" onClick={next}>
                    {last ? "Finish" : "Next"}
                  </Button>
                </div>
              </div>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </TourContext.Provider>
  )
}
