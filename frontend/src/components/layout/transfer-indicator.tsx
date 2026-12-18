/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useEffect, useRef } from "react"
import { CheckCircle2, XCircle } from "lucide-react"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import { Progress } from "@/components/ui/progress"
import { TooltipProvider } from "@/components/ui/tooltip"
import { useTransfers, type Transfer } from "@/stores/transfers"
import { RailButton } from "@/components/layout/rail"

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`
  return `${(n / 1024 ** 3).toFixed(2)} GB`
}

function pct(t: Transfer): number {
  return t.total > 0 ? Math.min(100, Math.round((t.loaded / t.total) * 100)) : 0
}

/** Aggregate of the in-flight uploads — the headline number on the rail. */
function overall(items: Transfer[]): { loaded: number; total: number } {
  const active = items.filter((t) => t.status === "active")
  return {
    loaded: active.reduce((n, t) => n + t.loaded, 0),
    total: active.reduce((n, t) => n + t.total, 0),
  }
}

function TransferRow({ t }: { t: Transfer }) {
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-3 text-xs">
        <span className="truncate">{t.label}</span>
        <span className="shrink-0 text-muted-foreground">
          {t.status === "error" ? (
            <span className="text-destructive">failed</span>
          ) : t.status === "done" ? (
            "done"
          ) : (
            `${pct(t)}%`
          )}
        </span>
      </div>
      <Progress value={pct(t)} className="h-1.5" />
      <div className="text-micro text-muted-foreground">
        {t.status === "error"
          ? t.error
          : `${fmtBytes(t.loaded)} / ${fmtBytes(t.total)}`}
      </div>
    </div>
  )
}

export function TransferIndicator() {
  const items = useTransfers((s) => s.items)
  const active = items.filter((t) => t.status === "active")
  const done = items.length - active.length
  const { loaded, total } = overall(items)

  /* finished work lingers briefly so a completed 100% is visible, then
   * the indicator clears itself */
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => {
    if (items.length && !active.length) {
      timer.current = setTimeout(
        () => useTransfers.getState().clearFinished(),
        4000
      )
      return () => { if (timer.current) clearTimeout(timer.current) }
    }
  }, [items.length, active.length])

  if (!items.length) return null

  const headline =
    active.length > 0
      ? `${total > 0 ? Math.round((loaded / total) * 100) : 0}% — ${active.length} upload${active.length > 1 ? "s" : ""}`
      : `${done} upload${done > 1 ? "s" : ""} finished`

  return (
    <TooltipProvider delayDuration={300}>
      <Popover>
        <PopoverTrigger asChild>
          <div>
            <RailButton
              size="lg"
              tooltipSide="right"
              label={`Transfers — ${headline}`}
            >
              {active.length > 0 ? (
                <span className="text-micro font-semibold tabular-nums leading-none text-primary">
                  {total > 0 ? Math.round((loaded / total) * 100) : 0}%
                </span>
              ) : items.some((t) => t.status === "error") ? (
                <XCircle className="h-4 w-4 text-destructive" />
              ) : (
                <CheckCircle2 className="h-4 w-4 text-primary" />
              )}
            </RailButton>
          </div>
        </PopoverTrigger>
        <PopoverContent side="right" align="end" className="w-72 space-y-3 p-3">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium">Transfers</span>
            {done > 0 && (
              <button
                className="text-micro text-muted-foreground hover:text-foreground"
                onClick={() => useTransfers.getState().clearFinished()}
              >
                clear finished
              </button>
            )}
          </div>
          <div className="max-h-64 space-y-3 overflow-y-auto">
            {[...items].reverse().map((t) => (
              <TransferRow key={t.id} t={t} />
            ))}
          </div>
          {active.length > 0 && (
            <div className="border-t border-border pt-2 text-micro text-muted-foreground">
              {fmtBytes(loaded)} / {fmtBytes(total)}
            </div>
          )}
        </PopoverContent>
      </Popover>
    </TooltipProvider>
  )
}
