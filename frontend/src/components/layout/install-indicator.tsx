/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useEffect, useRef } from "react"
import {
  CheckCircle2, Loader2, Package, Square, Trash2, XCircle,
} from "lucide-react"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import { TooltipProvider } from "@/components/ui/tooltip"
import { useInstalls, taskPhase, type InstallTask } from "@/stores/installs"
import { InstallLogDialog } from "@/components/hub/install-log-dialog"
import { RailButton } from "@/components/layout/rail"

function TaskRow({ t }: { t: InstallTask }) {
  const setOpen = useInstalls((s) => s.setOpen)
  const dismiss = useInstalls((s) => s.dismiss)
  return (
    <div className="group flex items-center gap-2.5">
      <button
        className="flex min-w-0 flex-1 items-center gap-2.5 rounded-md px-1 py-0.5 text-left hover:bg-muted/60"
        onClick={() => setOpen(t.key, true)}
      >
        {t.status === "running" ? (
          <Loader2 className="h-4 w-4 shrink-0 animate-spin text-primary" />
        ) : t.status === "done" ? (
          <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-500" />
        ) : (
          <XCircle className="h-4 w-4 shrink-0 text-destructive" />
        )}
        <span className="min-w-0 flex-1">
          <span className="block truncate text-xs font-medium">{t.label}</span>
          <span className="block truncate text-micro text-muted-foreground">
            {t.status === "running"
              ? taskPhase(t)
              : t.status === "done"
                ? `${t.result?.installed ?? 0} nodes installed`
                : t.error ?? "failed"}
          </span>
        </span>
      </button>
      {t.status === "running" ? (
        <button
          className="shrink-0 text-muted-foreground/0 transition-colors hover:text-destructive group-hover:text-muted-foreground"
          title="Stop install"
          onClick={() => void useInstalls.getState().cancel(t.key)}
        >
          <Square className="h-3 w-3" />
        </button>
      ) : (
        <button
          className="shrink-0 text-muted-foreground/0 transition-colors hover:text-destructive group-hover:text-muted-foreground"
          title="Dismiss"
          onClick={() => dismiss(t.key)}
        >
          <Trash2 className="h-3.5 w-3.5" />
        </button>
      )}
    </div>
  )
}

/** Global install status — lives on the rail so a pack install keeps
 *  reporting (and its log stays one click away) no matter which page
 *  the user navigates to. The install itself runs backend-side; this
 *  only mirrors it. */
export function InstallIndicator() {
  const items = useInstalls((s) => s.items)
  const active = items.filter((t) => t.status === "running")

  /* bound at mount, not on first UI install — agent-driven installs
   * (hub.install events) must surface even when the user never pressed
   * an install button this session */
  useEffect(() => {
    useInstalls.getState().bind()
  }, [])

  /* finished tasks auto-dismiss after a beat so the rail doesn't
   * accumulate stale checkmarks */
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => {
    const stale = items.filter(
      (t) => t.status !== "running" && !t.open
    )
    if (stale.length && !active.length) {
      timer.current = setTimeout(
        () => stale.forEach((t) => useInstalls.getState().dismiss(t.key)),
        15_000
      )
      return () => {
        if (timer.current) clearTimeout(timer.current)
      }
    }
  }, [items, active.length])

  const openTask = items.find((t) => t.open)
  return (
    <>
      {items.length > 0 && (
        <TooltipProvider delayDuration={300}>
          <Popover>
            <PopoverTrigger asChild>
              <div>
                <RailButton
                  size="lg"
                  tooltipSide="right"
                  label={`Installs — ${
                    active.length > 0
                      ? `${active.length} running`
                      : `${items.length} finished`
                  }`}
                >
                  {active.length > 0 ? (
                    <Loader2 className="h-4 w-4 animate-spin text-primary" />
                  ) : items.some((t) => t.status === "error") ? (
                    <XCircle className="h-4 w-4 text-destructive" />
                  ) : (
                    <Package className="h-4 w-4" />
                  )}
                </RailButton>
              </div>
            </PopoverTrigger>
            <PopoverContent side="right" align="end" className="w-72 space-y-1 p-2">
              <div className="px-1 pb-1 text-xs font-medium">Package installs</div>
              <div className="max-h-64 space-y-1 overflow-y-auto">
                {[...items].reverse().map((t) => (
                  <TaskRow key={t.key} t={t} />
                ))}
              </div>
            </PopoverContent>
          </Popover>
        </TooltipProvider>
      )}
      {openTask && <InstallLogDialog task={openTask} />}
    </>
  )
}
