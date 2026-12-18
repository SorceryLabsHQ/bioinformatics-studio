/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Leaf pieces of the canvas node card — status pill, port rows, param
 * editors, language badges. Extracted from flow-node.tsx: everything
 * here is a pure render of its props (ParamField's only store touch is
 * apply), so the main SorceryNode body stays about orchestration. */

import { useEffect, useState } from "react"
import { Handle, Position } from "@xyflow/react"
import {
  Ban,
  Check,
  CircleX,
  Clock,
  FileCode,
  Hourglass,
  Loader2,
  PlugZap,
  SkipForward,
  SquareFunction,
  Terminal,
  type LucideIcon,
} from "lucide-react"
import { cn } from "@/lib/utils"
import { dtypeInfo } from "./model/dtypes"
import { portHandleCls } from "./port-handle"
import { useCanvas } from "./store"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import type { PortSpec, RunbookNode } from "./model/types"

/** console floor for pack nodes — their natural-height measure clamps
 * the console to this so minH reflects title + handles + section
 * header, never log volume */
export const CONSOLE_MIN_PX = 48
/** viewer region's natural-height floor — matches the min-h-80 tailwind
 * class on the node-viewer div (320px) */
export const VIEWER_MIN_PX = 320

/* script nodes badge their language instead of the generic "script"
 * kind tag — py / R / sh with a language-flavored icon. lang comes
 * from the def (custom packs carry it), falling back to the node's
 * runtime ref so a node from an uninstalled pack still badges. */
export const LANG_BADGE: Record<string, { label: string; Icon: LucideIcon }> = {
  python: { label: "py", Icon: FileCode },
  r: { label: "R", Icon: SquareFunction },
  bash: { label: "sh", Icon: Terminal },
  sh: { label: "sh", Icon: Terminal },
  shell: { label: "sh", Icon: Terminal },
}

/* the floating status pill above the card — node_runs status + elapsed
 * for the node's latest attempt. Mirrors Bio's run chips: queued is a
 * muted clock, running spins, terminal states color the pill */
const RUN_PILL: Record<string, { label: string; Icon: LucideIcon; cls: string }> = {
  queued:    { label: "Queued",    Icon: Clock,       cls: "border-border/60 bg-card text-muted-foreground" },
  running:   { label: "Running",   Icon: Loader2,     cls: "border-blue-500/40 bg-blue-500/10 text-blue-600 dark:text-blue-400" },
  waiting:   { label: "Waiting",   Icon: Hourglass,   cls: "border-amber-500/40 bg-amber-500/10 text-amber-600 dark:text-amber-400" },
  completed: { label: "Completed", Icon: Check,       cls: "border-emerald-500/40 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400" },
  failed:    { label: "Failed",    Icon: CircleX,     cls: "border-destructive/40 bg-destructive/10 text-destructive" },
  cancelled: { label: "Cancelled", Icon: Ban,         cls: "border-border/60 bg-card text-muted-foreground" },
  skipped:   { label: "Skipped",   Icon: SkipForward, cls: "border-border/60 bg-card text-muted-foreground" },
}

/* SQLite datetime('now') writes UTC "YYYY-MM-DD HH:MM:SS" — the bare
 * parse treats it as local time and inflates elapsed by the zone offset */
export function sqlTs(t: string): number {
  return new Date(t.replace(" ", "T") + "Z").getTime()
}

export function fmtDur(ms: number): string {
  const s = ms / 1000
  if (s < 60) return `${s.toFixed(1)}s`
  return `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`
}

export function NodeStatusPill({
  runState,
  runTime,
}: {
  runState: string
  runTime?: { started_at?: string | null; ended_at?: string | null }
}) {
  const p = RUN_PILL[runState]
  const [now, setNow] = useState(() => Date.now())
  // live elapsed while running — re-render every half second
  useEffect(() => {
    if (runState !== "running" || !runTime?.started_at) return
    const id = setInterval(() => setNow(Date.now()), 500)
    return () => clearInterval(id)
  }, [runState, runTime?.started_at])
  if (!p) return null
  const start = runTime?.started_at ? sqlTs(runTime.started_at) : null
  const end = runTime?.ended_at
    ? sqlTs(runTime.ended_at)
    : runState === "running"
      ? now
      : null
  const dur = start != null && end != null && end >= start ? fmtDur(end - start) : null
  return (
    <div className="pointer-events-none absolute bottom-full left-1/2 z-10 mb-1.5 flex -translate-x-1/2 items-center gap-1 whitespace-nowrap">
      <span
        data-slot="node-status-pill"
        className={cn(
          "flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium shadow-sm",
          p.cls
        )}
      >
        <p.Icon
          className={cn("h-3 w-3", runState === "running" && "animate-spin")}
        />
        {p.label}
      </span>
      {dur && (
        <span className="flex items-center gap-1 rounded-full border border-border/60 bg-card px-2 py-0.5 text-[10px] font-medium text-muted-foreground shadow-sm">
          <Clock className="h-3 w-3" />
          {dur}
        </span>
      )}
    </div>
  )
}

export function nodeLang(node: RunbookNode, defLang?: string): string | undefined {
  if (defLang) return defLang
  /* pack nodes carry `language` on the doc — the catalog may not be
   * loaded (customDef miss) yet the stripe/badge must still render */
  if (node.language) return node.language
  return node.ref.startsWith("sys:script:")
    ? node.ref.slice("sys:script:".length)
    : undefined
}

export function PortRow({ port, dir, plugged = false, onTogglePlug }: {
  port: PortSpec
  dir: "in" | "out"
  /** persisted in node.ui.plugs_in / plugs_out — survives saves */
  plugged?: boolean
  onTogglePlug?: () => void
}) {
  const info = dtypeInfo(port.dtype)
  const plugEl = (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          className={cn(
            "nodrag shrink-0 rounded p-0.5 transition-colors hover:bg-accent",
            plugged
              ? "text-primary"
              : "text-muted-foreground/40 hover:text-foreground"
          )}
          onClick={(e) => {
            e.stopPropagation()
            onTogglePlug?.()
          }}
        >
          <PlugZap className="h-2.5 w-2.5" />
        </button>
      </TooltipTrigger>
      <TooltipContent side="top" className="max-w-56">
        {dir === "in"
          ? plugged
            ? "Exposed — a blueprint can change this input's value from outside"
            : "Plug to expose this input — a blueprint can set its value from outside instead of using the node's own"
          : plugged
            ? "Traced — a blueprint can surface this output as a socket"
            : "Plug to trace this output — a blueprint can surface its value as a socket"}
      </TooltipContent>
    </Tooltip>
  )
  const dtypeEl = (
    <span
      className="shrink-0 text-[9px] font-medium"
      style={{ color: info.color }}
    >
      {info.label}
      {port.multi ? "[]" : ""}
    </span>
  )
  return (
    <div
      className={cn(
        "relative flex h-5 items-center gap-1.5 px-2",
        // out rows right-align — name + dtype pack against the right
        // edge beside the socket
        dir === "out" && "justify-end",
        // plugged = the whole row wears the theme accent so the
        // active state is readable at a glance, not just a lit icon
        plugged && "bg-primary/10"
      )}
      title={port.description || info.description}
    >
      {/* The Handle IS the port dot — a separate visual dot + a tiny
       * half-clipped handle was unhittable (users grabbed the static
       * span). 12px on the border line + connectionRadius=30 upstream
       * gives a forgiving target; .connectionindicator gets a ring so
       * valid sockets light up mid-drag. */}
      <Handle
        type={dir === "in" ? "target" : "source"}
        position={dir === "in" ? Position.Left : Position.Right}
        id={port.id}
        className={portHandleCls(dir)}
        style={{ background: info.color }}
      />
      {/* dtype hugs the socket on both sides: in → (dot) DTYPE name,
       * out → name DTYPE (dot). Hub/custom ports carry a human `name`
       * distinct from the generated handle id — show it when present,
       * with the port's own description trailing in muted text. */}
      {dir === "in" && dtypeEl}
      {dir === "out" && onTogglePlug && plugEl}
      {dir === "out" && port.description && (
        <span
          className={cn(
            "min-w-0 truncate text-[8px] font-light",
            plugged ? "text-primary/70" : "text-muted-foreground/60"
          )}
          title={port.description}
        >
          {port.description}
        </span>
      )}
      <span
        className={cn(
          "min-w-0 truncate text-[10px]",
          plugged ? "font-medium text-primary" : "text-foreground/80",
          dir === "out" && "text-right"
        )}
      >
        {port.name ?? port.id}
        {port.required && <span className="text-destructive">*</span>}
      </span>
      {dir === "out" && dtypeEl}
      {dir === "in" && port.description && (
        <span
          className={cn(
            "min-w-0 truncate text-[8px] font-light",
            plugged ? "text-primary/70" : "text-muted-foreground/60"
          )}
          title={port.description}
        >
          {port.description}
        </span>
      )}
      {dir === "in" && onTogglePlug && plugEl}
    </div>
  )
}

/* A param's dtype: the port that shares its id if one exists (sys:data
 * nodes wire param "value" to the out port), else inferred from the JS
 * type so the row can label it like a port. */
export function paramDtype(node: RunbookNode, k: string, v: unknown): string {
  const port = [...node.in, ...node.out].find((p) => p.id === k)
  if (port) return port.dtype
  if (typeof v === "boolean") return "bool"
  if (typeof v === "number") return Number.isInteger(v) ? "int" : "float"
  if (typeof v === "string") return "string"
  if (Array.isArray(v)) return "list"
  if (v !== null && typeof v === "object") return "dict"
  return "any"
}

/** ports and params share the node's body. A param whose id backs a port
 * (sys:data's `value`) renders Bio-style: a `Value` caption, the editor
 * full-width below it, and the port's Handle on the edge — collapsing
 * `dtype value` and `name | input` into one block. Non-port params stay
 * compact: `name | dtype | editor` on one row. */
export function ParamRow({
  tabId,
  nodeId,
  k,
  v,
  dtype,
  port,
  dir,
  plugIn,
  onTogglePlugIn,
}: {
  tabId: string
  nodeId: string
  k: string
  v: unknown
  dtype: string
  port?: PortSpec
  dir?: "in" | "out"
  /** value-carrier rows can mark plugs_in — a blueprint can then feed
   *  this literal from outside (the "plug the data node" affordance) */
  plugIn?: boolean
  onTogglePlugIn?: () => void
}) {
  const info = dtypeInfo(dtype)
  const plugInEl = onTogglePlugIn ? (
    <button
      type="button"
      title={
        plugIn
          ? "Unplug — blueprint falls back to this node's own value"
          : "Plug to expose this value — a blueprint can set it from outside"
      }
      onClick={(e) => {
        e.stopPropagation()
        onTogglePlugIn()
      }}
      className="absolute -left-1 top-1/2 -translate-y-1/2 rounded p-0.5"
    >
      <PlugZap
        className={cn(
          "h-2.5 w-2.5",
          plugIn ? "text-primary" : "text-muted-foreground/40"
        )}
      />
    </button>
  ) : null
  if (port && dir)
    return (
      <div className="relative px-2 py-1.5">
        <Handle
          type={dir === "in" ? "target" : "source"}
          position={dir === "in" ? Position.Left : Position.Right}
          id={port.id}
          className={portHandleCls(dir)}
          style={{ background: info.color }}
        />
        {plugInEl}
        <div className="text-[10px] text-muted-foreground">
          {k[0].toUpperCase() + k.slice(1)}
        </div>
        <div className="mt-1">
          {typeof v === "boolean" ? (
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-medium">
                {v ? "True" : "False"}
              </span>
              <ParamField tabId={tabId} nodeId={nodeId} k={k} v={v} />
            </div>
          ) : (
            <ParamField
              tabId={tabId}
              nodeId={nodeId}
              k={k}
              v={v}
              cls="h-7 rounded-md px-2 text-[11px]"
            />
          )}
        </div>
      </div>
    )
  return (
    <div className="flex h-5 items-center gap-1.5 px-2">
      <span className="w-14 shrink-0 truncate text-[10px] text-foreground/80">
        {k}
      </span>
      <span
        className="shrink-0 text-[9px] font-medium"
        style={{ color: info.color }}
        title={info.description}
      >
        {info.label}
      </span>
      <div
        className={cn(
          "min-w-0 flex-1",
          typeof v === "boolean" && "flex justify-end"
        )}
      >
        <ParamField tabId={tabId} nodeId={nodeId} k={k} v={v} />
      </div>
    </div>
  )
}

/** composite values (list/dict) are dtype-stable: a list field always
 * commits a list, a dict field a dict — a datatype node's output type
 * is its identity, and a scalar-shaped typo must never flip the widget
 * off it. forgiving in the list case because nobody hand-types JSON
 * brackets: bare `15.1, 54.0, 17.1` wraps into the list it obviously
 * is, bare words type-infer per item, a lone scalar becomes a
 * one-element list. a malformed JSON attempt (brackets present but
 * broken) refuses rather than guesses — undefined means no commit */
export function parseComposite(text: string, current: unknown): unknown {
  const isArray = Array.isArray(current)
  const trimmed = text.trim()
  if (!trimmed) return isArray ? [] : undefined
  try {
    const v = JSON.parse(trimmed)
    if (isArray) return Array.isArray(v) ? v : [v]
    if (v !== null && typeof v === "object" && !Array.isArray(v)) return v
    return undefined
  } catch {
    /* forgiving paths below */
  }
  if (!isArray) return undefined
  /* bracket characters mean the user was attempting JSON and broke it —
   * guessing at half-parsed structure is worse than refusing */
  if (/[[\]{}]/.test(trimmed)) return undefined
  /* bracket-wrap covers typed literals: `15.1, 54.0` is valid JSON
   * once the brackets nobody types are put back */
  try {
    const v = JSON.parse(`[${trimmed}]`)
    if (Array.isArray(v)) return v
  } catch {
    /* fall to word splitting */
  }
  const parts = trimmed.split(",").map((s) => s.trim()).filter(Boolean)
  if (!parts.length) return []
  return parts.map((p) => {
    if (/^-?\d+$/.test(p)) return parseInt(p, 10)
    if (/^-?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(p)) return parseFloat(p)
    if (p === "true") return true
    if (p === "false") return false
    if (p === "null") return null
    const q = p.match(/^"(.*)"$/) ?? p.match(/^'(.*)'$/)
    return q ? q[1] : p
  })
}

/** params are scalars only — complex params get JSON editing later;
 * `cls` restyles the input (data nodes render a roomier editor) */
export function ParamField({
  tabId,
  nodeId,
  k,
  v,
  cls,
}: {
  tabId: string
  nodeId: string
  k: string
  v: unknown
  cls?: string
}) {
  const apply = useCanvas((s) => s.apply)
  const commit = (value: unknown) => {
    // blur-with-no-change mustn't push a phantom undo entry — the text
    // comparison keeps dirty clean, but the undo stack would still grow
    if (Object.is(value, v)) return
    apply(tabId, [{ op: "set_param", id: nodeId, key: k, value }])
  }

  if (typeof v === "boolean")
    return (
      <button
        className={cn(
          "nodrag h-4 w-8 rounded-full transition-colors",
          v ? "bg-primary" : "bg-muted"
        )}
        onClick={() => commit(!v)}
      >
        <span
          className={cn(
            "block h-3 w-3 rounded-full bg-background transition-transform",
            v ? "translate-x-4" : "translate-x-0.5"
          )}
        />
      </button>
    )
  if (typeof v === "number")
    return (
      <input
        className={cn(
          "nodrag h-5 w-full rounded border border-border/60 bg-transparent px-1 text-[10px] outline-none focus:border-primary/60",
          cls
        )}
        type="number"
        defaultValue={v}
        key={String(v)}
        onBlur={(e) => {
          // empty/invalid input → NaN → JSON.stringify(NaN) is "null",
          // silently turning a number param into null on blur
          if (Number.isNaN(e.target.valueAsNumber)) return
          commit(e.target.valueAsNumber)
        }}
        onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
      />
    )
  if (typeof v === "string")
    return (
      <input
        className={cn(
          "nodrag h-5 w-full rounded border border-border/60 bg-transparent px-1 text-[10px] outline-none focus:border-primary/60",
          cls
        )}
        defaultValue={v}
        key={v}
        placeholder={k}
        onBlur={(e) => commit(e.target.value)}
        onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
      />
    )
  const json = JSON.stringify(v)
  // roomy mode (data-node body): objects edit as a textarea like Bio's
  // dict node; Enter stays free, blur commits
  if (cls)
    return (
      <textarea
        className={cn(
          "nodrag w-full resize-y rounded border border-border/60 bg-transparent px-2 py-1.5 font-mono text-[11px] outline-none focus:border-primary/60",
          cls
        )}
        rows={3}
        defaultValue={json}
        key={json}
        onBlur={(e) => {
          const parsed = parseComposite(e.target.value, v)
          /* refusal snaps the field back to the true value — silent
           * acceptance of unparseable text is how the widget used to
           * flip a list node into a string node */
          if (parsed === undefined) e.target.value = json ?? ""
          else commit(parsed)
        }}
      />
    )
  return (
    <input
      className="nodrag h-5 w-full rounded border border-border/60 bg-transparent px-1 font-mono text-[10px] outline-none focus:border-primary/60"
      defaultValue={json}
      key={json}
      onBlur={(e) => {
        const parsed = parseComposite(e.target.value, v)
        if (parsed === undefined) e.target.value = json ?? ""
        else commit(parsed)
      }}
      onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
    />
  )
}
