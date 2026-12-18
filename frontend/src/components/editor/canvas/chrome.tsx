/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Canvas chrome — the control strip per CANVAS_AND_ORCHESTRATOR:
 * Run/Stop/Save/Export left; run-state pill, graph stats, validation
 * issues and the agentic (✦) indicator right. Run casts the live doc —
 * unsaved edits run as seen; the backend's run row is the truth. */

import { memo, useMemo, useState } from "react"
import { useReactFlow } from "@xyflow/react"
import {
  AlertTriangle,
  ArrowDownToLine,
  ArrowRightToLine,
  ChevronDown,
  CircleAlert,
  Download,
  LayoutGrid,
  Network,
  Play,
  RotateCcw,
  Save,
  Settings,
  Sparkles,
  Square,
} from "lucide-react"
import { cn } from "@/lib/utils"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { saveTab } from "@/lib/editor-bridge"
import { useCanvas, AGENT_RING_MS } from "./store"
import { PythonEnvSelect } from "./python-env-select"
import { RunbookSettingsDialog } from "./runbook-settings-dialog"
import { castTab, resetTabRun, runActive, stopTabRun } from "./run"
import { layoutOps, type LayoutKind } from "./model/layout"
import { validateGraph, type Issue } from "./model/validate"
import type { PaneTab } from "@/stores/panes"

export const CanvasChrome = memo(function CanvasChrome({
  tab,
  onOrganized,
}: {
  tab: PaneTab
  /* after the lattice moves, the canvas re-places the ghost fan so
   * previews follow their source instead of stranding — ghosts live
   * in the editor's overlay state, which chrome can't reach */
  onOrganized?: () => void
}) {
  const doc = useCanvas((s) => s.docs[tab.id])
  const rf = useReactFlow()
  const [layoutKind, setLayoutKind] = useState<LayoutKind>("dag-lr")
  const [rbSettingsOpen, setRbSettingsOpen] = useState(false)
  // dep on the model — NOT doc: selection/view changes rebuild doc every
  // click and would re-run O(E·V) validation each time
  const issues = useMemo(
    () => (doc?.model && !doc.broken ? validateGraph(doc.model) : []),
    [doc?.model, doc?.broken]
  )
  const agentActive = useMemo(
    () =>
      doc &&
      Object.values(doc.agentTouched).some((t) => Date.now() - t < AGENT_RING_MS),
    [doc?.agentTouched]
  )

  if (!doc) return null

  const active = runActive(doc.run)

  const organize = (kind: LayoutKind) => {
    setLayoutKind(kind)
    const ops = layoutOps(doc.model, kind)
    if (!ops.length) return
    useCanvas.getState().apply(tab.id, ops)
    onOrganized?.()
    // frame the result once the moves have flushed through xyflow
    requestAnimationFrame(() =>
      requestAnimationFrame(() => rf.fitView({ duration: 300, padding: 0.15 }))
    )
  }

  return (
    <>
    <div className="flex h-9 shrink-0 items-center gap-1 overflow-hidden border-b border-border/60 bg-background/60 px-2">
      <button
        disabled={!!doc.broken || active}
        title={
          doc.broken
            ? "Fix the runbook before running"
            : active
              ? "A run is already in flight"
              : "Run the whole graph (runs the live buffer, unsaved edits included)"
        }
        className="flex items-center gap-1 rounded px-1.5 py-1 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
        data-track="flow-run"
        data-tour="flow-run"
        onClick={() => void castTab(tab)}
      >
        <Play className="h-3.5 w-3.5" /> Run
      </button>
      <button
        disabled={!active || !doc.run?.id}
        title="Cancel the current run"
        className="flex items-center gap-1 rounded px-1.5 py-1 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
        data-track="flow-stop"
        onClick={() => void stopTabRun(tab)}
      >
        <Square className="h-3.5 w-3.5" /> Stop
      </button>
      <button
        disabled={active}
        title={
          active
            ? "Stop the run first — a live run repopulates this"
            : "Reset — delete every run this runbook has on the backend (logs, outputs, artifacts) and clear statuses, consoles and selection (the graph is untouched)"
        }
        className="flex items-center gap-1 rounded px-1.5 py-1 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
        onClick={() => void resetTabRun(tab)}
      >
        <RotateCcw className="h-3.5 w-3.5" /> Reset
      </button>
      <button
        title="Save (Ctrl+S)"
        className="flex items-center gap-1 rounded px-1.5 py-1 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground"
        data-track="flow-save"
        onClick={() => void saveTab(tab.id)}
      >
        <Save className="h-3.5 w-3.5" /> Save
      </button>
      <button
        title="Download the .runbook JSON"
        className="flex items-center gap-1 rounded px-1.5 py-1 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground"
        onClick={() => {
          const text = useCanvas.getState().serialize(tab.id)
          if (text == null) return
          const url = URL.createObjectURL(
            new Blob([text], { type: "application/json" })
          )
          const a = document.createElement("a")
          a.href = url
          a.download = tab.title
          a.click()
          URL.revokeObjectURL(url)
        }}
      >
        <Download className="h-3.5 w-3.5" /> Export
      </button>
      <div className="min-w-0 flex-1" />

      <PythonEnvSelect tabId={tab.id} />

      {/* every problem signal (compile errors, run error, validation
          issues) folds into ONE indicator — a long message can never
          push the strip out of shape again */}
      {(doc.errors.length > 0 || doc.run?.error || issues.length > 0) && (
        <ProblemsPopover
          tab={tab}
          issues={issues}
          errors={doc.errors}
          runError={doc.run?.error}
        />
      )}

      <span className="shrink-0 whitespace-nowrap text-[10px] text-muted-foreground">
        {doc.model.nodes.length} nodes · {doc.model.edges.length} edges
        {doc.run?.elapsed_s != null &&
          ` · ${doc.run.elapsed_s.toFixed(1)}s`}
      </span>

      {agentActive && (
        <span className="flex shrink-0 items-center gap-1 rounded-full bg-violet-500/15 px-2 py-0.5 text-[10px] font-medium text-violet-400">
          <Sparkles className="h-3 w-3" /> agent working
        </span>
      )}
      {/* error/dirty state frames the canvas as a colored border
          (canvas-editor.tsx) instead of a pill here — clean = none */}

      <div className="flex shrink-0 items-center">
        <button
          disabled={!doc.model.nodes.length}
          title={`Organize the graph — ${LAYOUT_LABELS[layoutKind]} (one undo step)`}
          className="flex items-center gap-1 rounded-l border-r-0 px-1.5 py-1 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
          onClick={() => organize(layoutKind)}
        >
          <Network className="h-3.5 w-3.5" /> Organize
        </button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              disabled={!doc.model.nodes.length}
              title="Choose a layout"
              className="rounded-r px-0.5 py-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
            >
              <ChevronDown className="h-3 w-3" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-56">
            <DropdownMenuItem onClick={() => organize("dag-lr")}>
              <ArrowRightToLine className="mr-2 h-3.5 w-3.5" />
              <div className="flex flex-col">
                <span>Layers — left to right</span>
                <span className="text-[10px] text-muted-foreground">
                  Dependency depth as columns
                </span>
              </div>
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => organize("dag-tb")}>
              <ArrowDownToLine className="mr-2 h-3.5 w-3.5" />
              <div className="flex flex-col">
                <span>Layers — top to bottom</span>
                <span className="text-[10px] text-muted-foreground">
                  Dependency depth as rows
                </span>
              </div>
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => organize("grid")}>
              <LayoutGrid className="mr-2 h-3.5 w-3.5" />
              <div className="flex flex-col">
                <span>Grid</span>
                <span className="text-[10px] text-muted-foreground">
                  Even rows, ignores edges
                </span>
              </div>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <button
        title="Runbook settings — name, author, tags, environment"
        className="flex shrink-0 items-center gap-1 rounded px-1.5 py-1 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        onClick={() => setRbSettingsOpen(true)}
      >
        <Settings className="h-3.5 w-3.5" /> Settings
      </button>
    </div>
    <RunbookSettingsDialog
      tab={tab}
      open={rbSettingsOpen}
      onOpenChange={setRbSettingsOpen}
    />
    </>
  )
})

const LAYOUT_LABELS: Record<LayoutKind, string> = {
  "dag-lr": "layers, left to right",
  "dag-tb": "layers, top to bottom",
  grid: "grid",
}

/* Problems popover — every red/amber signal in the strip, one click
 * away: apply/compile errors and the run error under "Errors", graph
 * validation under "Validation" (click a row to select the offending
 * node and pan it into view; errors sort above warnings). The trigger
 * shows only a count, so the chrome stays one line no matter how long
 * a compiler message runs. */
function ProblemsPopover({
  tab,
  issues,
  errors,
  runError,
}: {
  tab: PaneTab
  issues: Issue[]
  errors: { message: string }[]
  runError?: string
}) {
  const rf = useReactFlow()
  const sorted = useMemo(
    () =>
      [...issues].sort(
        (a, b) => (a.severity === "warning" ? 1 : 0) - (b.severity === "warning" ? 1 : 0)
      ),
    [issues]
  )
  const fatal = errors.map((e) => e.message).concat(runError ? [runError] : [])
  const total = fatal.length + issues.length
  const onlyWarnings =
    fatal.length === 0 && issues.every((i) => i.severity === "warning")

  const jump = (issue: Issue) => {
    if (!issue.node) return
    const s = useCanvas.getState()
    const n = s.docs[tab.id]?.model.nodes.find((x) => x.id === issue.node)
    s.select(tab.id, [issue.node])
    if (n)
      rf.setCenter(n.ui.x + (n.ui.w ?? 176) / 2, n.ui.y + (n.ui.h ?? 72) / 2, {
        zoom: 1.1,
        duration: 250,
      })
  }

  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          title="Show problems"
          className={cn(
            "flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[10px] transition-colors",
            onlyWarnings
              ? "text-amber-500 hover:bg-amber-500/10"
              : "text-destructive hover:bg-destructive/10"
          )}
        >
          <AlertTriangle className="h-3 w-3" />
          {total} {total === 1 ? "problem" : "problems"}
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80 p-0">
        <div className="border-b border-border px-3 py-2 text-xs font-medium">
          Problems
        </div>
        <div className="max-h-64 overflow-y-auto p-1">
          {fatal.length > 0 && (
            <>
              <div className="px-2 pt-1.5 pb-0.5 text-[9px] font-medium tracking-wider text-muted-foreground uppercase">
                Errors
              </div>
              {fatal.map((msg, i) => (
                <div
                  key={`err-${i}`}
                  className="flex items-start gap-2 rounded-md px-2 py-1.5"
                >
                  <CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-destructive" />
                  <span className="min-w-0 flex-1 text-xs leading-snug break-words">
                    {msg}
                  </span>
                </div>
              ))}
            </>
          )}
          {issues.length > 0 && (
            <>
              <div className="px-2 pt-1.5 pb-0.5 text-[9px] font-medium tracking-wider text-muted-foreground uppercase">
                Validation
              </div>
              {sorted.map((issue, i) => {
                const warn = issue.severity === "warning"
                const Icon = warn ? AlertTriangle : CircleAlert
                return (
                  <button
                    key={`${issue.code}:${issue.node ?? ""}:${issue.socket ?? ""}:${i}`}
                    disabled={!issue.node}
                    onClick={() => jump(issue)}
                    className={cn(
                      "flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left",
                      issue.node && "transition-colors hover:bg-accent"
                    )}
                  >
                    <Icon
                      className={cn(
                        "mt-0.5 h-3.5 w-3.5 shrink-0",
                        warn ? "text-amber-500" : "text-destructive"
                      )}
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block text-xs leading-snug">
                        {issue.message}
                      </span>
                      {issue.node && (
                        <span className="mt-0.5 block font-mono text-micro text-muted-foreground">
                          {issue.node}
                          {issue.socket ? `.${issue.socket}` : ""}
                        </span>
                      )}
                    </span>
                  </button>
                )
              })}
            </>
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
}
