/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { createElement, useEffect, useState } from "react"
import {
  Bot,
  Boxes,
  ChevronRight,
  Database,
  FileCode,
  FlaskConical,
  GitFork,
  Hash,
  List,
  Loader2,
  NotebookPen,
  Repeat2,
  ShieldAlert,
  Wrench,
  Zap,
} from "lucide-react"
import type { LucideIcon } from "lucide-react"
import { cn } from "@/lib/utils"
import { toolIcon } from "@/components/chat/tool-info"
import { BLogoIcon } from "@/components/b-logo-icon"
import { AgentAvatar } from "@/lib/avatar"
import { useAgents } from "@/stores/agents"
import {
  fmtMs,
  fmtTime,
  fmtTok,
  spanElId,
  statusTone,
  TONE_DOT,
  type Span,
  type TraceScore,
} from "./model"

/** kind → icon. tool_call reuses the chat's per-tool icon map so a
 *  db_query looks identical in chat and in a campaign; everything
 *  else falls to the kind bucket. */
export function spanIcon(sp: Span): LucideIcon {
  switch (sp.kind) {
    case "loop": return Repeat2
    case "iteration": return Hash
    case "node_call": return Boxes
    case "agent_call": return Bot
    case "tool_call": return toolIcon(sp.name)
    case "gate": return ShieldAlert
    case "decide": return GitFork
    case "event": return Zap
    default: return Boxes
  }
}

/** language → badge text for script nodes — a 2-char chip reads
 *  faster than a generic code icon. */
const LANG_GLYPH: Record<string, string> = {
  python: "py",
  javascript: "js",
  typescript: "ts",
  shell: "sh",
  bash: "sh",
  zsh: "sh",
  r: "R",
  sql: "sql",
  julia: "jl",
}

type Glyph = { icon: LucideIcon; text?: undefined } | { text: string; icon?: undefined }

/** node_call identity — the journaled `ref` (`bio:dock:vina`,
 *  `sys:script:python`, `sys:data:list`) plus `lang` pick a per-node
 *  icon; a bare 'tool' kind gets the generic wrench. */
function nodeGlyph(sp: Span): Glyph {
  const ref = String(sp.attrs?.ref ?? "").toLowerCase()
  const lang = String(sp.attrs?.lang ?? "").toLowerCase()
  const kind = String(sp.attrs?.node_kind ?? "").toLowerCase()
  if (kind === "blueprint" || ref.startsWith("bp:")) return { icon: Boxes }
  const glyph = LANG_GLYPH[lang]
  if (glyph) return { text: glyph }
  if (ref.startsWith("sys:script:")) {
    const l = ref.split(":").pop() ?? ""
    return LANG_GLYPH[l] ? { text: LANG_GLYPH[l] } : { icon: FileCode }
  }
  if (ref === "sys:data:list" || ref === "sys:list") return { icon: List }
  if (ref.startsWith("sys:data") || ref.startsWith("sys:const") ||
      ref.startsWith("sys:value") || ref.startsWith("sys:tag"))
    return { icon: Database }
  if (ref.includes("notebook") || ref.startsWith("nb:"))
    return { icon: NotebookPen }
  if (ref.startsWith("bio:") ||
      /vina|meeko|prolif|pdb|dock|sdf|smiles|ligand|protein|chem/
        .test(ref))
    return { icon: FlaskConical }
  return { icon: Wrench }
}

/** the row glyph — a language chip for script nodes, a lucide icon
 *  for everything else. */
export function SpanGlyph({
  span, className,
}: {
  span: Span
  className?: string
}) {
  const g = span.kind === "node_call"
    ? nodeGlyph(span)
    : { icon: spanIcon(span) }
  if (g.text) {
    return (
      <span
        className={cn(
          "flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-[3px]",
          "bg-muted font-mono text-[7px] font-bold uppercase leading-none text-muted-foreground",
          className,
        )}
      >
        {g.text}
      </span>
    )
  }
  return createElement(g.icon as LucideIcon, {
    className: cn("h-3.5 w-3.5 shrink-0", className),
  })
}

/** one-line arg summary for a span — the same instinct as the chat's
 *  summarizeArgs: pick the fields that name the call. */
export function spanSummary(sp: Span): string {
  const parts: string[] = []
  if (sp.kind === "node_call" || sp.kind === "iteration") {
    if (sp.seq != null) parts.push(`it[${sp.seq}]`)
  }
  const inp = sp.input
  if (inp && typeof inp === "object" && !Array.isArray(inp)) {
    const ks = Object.keys(inp as Record<string, unknown>)
    if (ks.length)
      parts.push(ks.slice(0, 3).join(" ") + (ks.length > 3 ? " …" : ""))
  }
  if (sp.model) parts.push(sp.model)
  const decided = sp.attrs?.decided_by
  if (decided) parts.push(String(decided))
  return parts.filter(Boolean).join(" · ")
}

/** A span rendered as a flat transcript row. Only node_call rows fold
 *  — an iteration's body can run a dozen calls, so each keeps a
 *  chevron (open by default when it failed or is selected); every
 *  other kind shows its details inline, always. */
export function TraceCard({
  span, scores, selected,
}: {
  span: Span
  scores: TraceScore[]
  selected: boolean
  onSelect?: () => void
  /** kept for call-site compatibility */
  openKey?: string
}) {
  const tone = statusTone(span.status)
  const running = span.status === "running"
  const collapsible = span.kind === "node_call"
  const [open, setOpen] = useState(selected || tone === "err")
  const expanded = !collapsible || open || selected
  const myScores = scores.filter((s) => s.span === span.id)
  const summary = spanSummary(span)
  /* the runner stripe — which interpreter/kind executed the node
   *  (sys:script:python → "python") recorded into attrs by the
   *  journal's scope projection */
  const stripe =
    span.kind === "node_call"
      ? String(span.attrs?.lang ?? span.attrs?.node_kind ?? "")
      : ""
  return (
    <div id={spanElId(span)} className="w-full text-micro">
      <div
        className={cn(
          "flex w-full items-center gap-1.5 rounded px-1.5 py-1 text-left",
          collapsible && "cursor-pointer hover:bg-muted/40",
          collapsible && expanded && !selected && "bg-muted/20",
          selected && "bg-primary/5",
        )}
        onClick={collapsible ? () => setOpen((v) => !v) : undefined}
      >
        {collapsible && (
          <ChevronRight
            className={cn(
              "h-3 w-3 shrink-0 text-muted-foreground/60 transition-transform",
              expanded && "rotate-90",
            )}
          />
        )}
        <SpanGlyph
          span={span}
          className={cn(
            "text-muted-foreground",
            selected && "text-primary",
          )}
        />
        <span className={cn("shrink-0 font-mono", selected && "text-primary")}>
          {span.name}
        </span>
        {stripe && (
          <span className="shrink-0 rounded bg-muted px-1 py-px font-mono text-[0.58rem] text-muted-foreground">
            {stripe}
          </span>
        )}
        {summary && (
          <span className="truncate text-muted-foreground/80">
            {summary}
          </span>
        )}
        {/* stat columns — fixed-width mono slots so every row's
            status / time / duration aligns down the feed */}
        <span className="ml-auto flex shrink-0 items-center gap-8 font-mono">
          {myScores.map((s, i) => (
            <span key={i} className="text-muted-foreground">
              {s.name}={String(s.value)}
            </span>
          ))}
          <span className="w-[8ch] text-right text-muted-foreground/70">
            {fmtTok(span.usage)}
          </span>
          <span
            className={cn(
              "flex w-[9ch] items-center gap-1",
              tone === "err" ? "text-destructive" : "text-muted-foreground",
            )}
          >
            {running ? (
              <>
                <Loader2 className="h-3 w-3 animate-spin text-blue-400" />
                running
              </>
            ) : (
              span.status && (
                <>
                  <span className={cn("h-1.5 w-1.5 rounded-full", TONE_DOT[tone])} />
                  {span.status}
                </>
              )
            )}
          </span>
          <span className="w-[8ch] text-right text-muted-foreground/70">
            {span.started ? fmtTime(span.started) : ""}
          </span>
          <span className="w-[5ch] text-right text-muted-foreground/70">
            {fmtMs(span.latencyMs)}
          </span>
        </span>
      </div>
      {expanded && (
      /* left stripe + soft fill: expanded content hangs off the row's
         icon, so a tall block still reads as belonging to THIS span */
      <div className="ml-[11px] space-y-2 rounded-r-md border-l-2 border-primary/35 bg-muted/15 py-1.5 pl-4">
        {span.input !== undefined && span.input !== null && (
          <Section label="Parameters">
            <Args input={span.input} />
          </Section>
        )}
        {span.output != null && (
          <Section label="Result">
            <div className="max-h-40 overflow-auto rounded border border-border/60 bg-background/70 p-1.5">
              <pre className="whitespace-pre-wrap break-all font-mono text-muted-foreground">
                {fmt(span.output)}
              </pre>
            </div>
          </Section>
        )}
        {hasExchange(span.attrs) ? (
          <ChatExchange
            prompt={span.attrs!.prompt}
            reply={span.attrs!.reply}
            agent={String(span.attrs!.proposed_by ?? "agent")}
          />
        ) : (
          span.attrs &&
          Object.keys(span.attrs).length > 0 && (
            <Section label="Attrs">
              <Args input={span.attrs} />
            </Section>
          )
        )}
        {hasExchange(span.attrs) && restAttrs(span.attrs!).length > 0 && (
          <Section label="Attrs">
            <Args input={Object.fromEntries(restAttrs(span.attrs!))} />
          </Section>
        )}
        {myScores.length > 0 && (
          <Section label="Scores">
            <div className="font-mono">
              {myScores.map((s, i) => (
                <div key={i} className="flex gap-1.5">
                  <span className="shrink-0 text-muted-foreground">
                    {s.name}:
                  </span>
                  <span>{String(s.value)}</span>
                  {s.source && (
                    <span className="ml-auto text-muted-foreground/70">
                      {s.source}
                    </span>
                  )}
                </div>
              ))}
            </div>
          </Section>
        )}
        {span.statusMessage && (
          <div className="border-l-2 border-destructive/40 pl-2 text-destructive">
            {span.statusMessage}
          </div>
        )}
        <div className="flex gap-3 text-[0.6rem] text-muted-foreground/60">
          {span.scope && <span>scope {span.scope}</span>}
          {span.started && <span>{span.started}</span>}
          {span.cost != null && <span>${span.cost.toFixed(4)}</span>}
        </div>
      </div>
      )}
    </div>
  )
}

function Section({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <div className="mb-0.5 text-[0.6rem] uppercase tracking-wide text-muted-foreground/70">
        {label}
      </div>
      {children}
    </div>
  )
}

function Args({ input }: { input: unknown }) {
  if (input && typeof input === "object" && !Array.isArray(input)) {
    const entries = Object.entries(input as Record<string, unknown>)
    if (entries.length)
      return (
        <div className="max-h-48 overflow-auto font-mono">
          {entries.map(([k, v]) => (
            <div key={k} className="flex gap-1.5">
              <span className="shrink-0 text-muted-foreground">{k}:</span>
              <span className="whitespace-pre-wrap break-all">{fmt(v)}</span>
            </div>
          ))}
        </div>
      )
  }
  return (
    <div className="max-h-32 overflow-auto">
      <pre className="whitespace-pre-wrap break-all text-muted-foreground">
        {fmt(input)}
      </pre>
    </div>
  )
}

function fmt(v: unknown): string {
  if (typeof v === "string") {
    /* a string that IS json gets the pretty-print its content
       deserves — params/results often carry serialized payloads */
    const t = v.trim()
    if (t.startsWith("{") || t.startsWith("[")) {
      try {
        return JSON.stringify(JSON.parse(t), null, 2)
      } catch {
        return v
      }
    }
    return v
  }
  try {
    return JSON.stringify(v, null, 2)
  } catch {
    return String(v)
  }
}

/* ---- AI proposal exchange: prompt + reply read as chat, not JSON ---- */

/** attrs holds an AI exchange when the span journaled a decide call —
 *  proposal spans from ai-proposed campaigns, plan-mode seeds. */
export function hasExchange(
  attrs?: Record<string, unknown>,
): attrs is Record<string, unknown> & { prompt: unknown } {
  return attrs != null && attrs.prompt != null
}

function restAttrs(attrs: Record<string, unknown>): [string, unknown][] {
  return Object.entries(attrs).filter(([k]) => k !== "prompt" && k !== "reply")
}

/** prompt/reply are dicts in the journal, but tolerate a JSON string. */
function asObj(v: unknown): Record<string, unknown> | null {
  if (v == null) return null
  if (typeof v === "string") {
    try {
      const p = JSON.parse(v)
      return p && typeof p === "object" && !Array.isArray(p)
        ? (p as Record<string, unknown>)
        : null
    } catch {
      return null
    }
  }
  return typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null
}

/* the trace file only knows `ai:rt-…` — resolve the routine row for
 * its real avatar seed/name, lazily loaded once like the tab bar does */
let agentsLoading = false
function useAgentAvatar(agent: string) {
  const rid = agent.replace(/^ai:/, "")
  const row = useAgents((s) => s.agents.find((a) => a.id === rid))
  useEffect(() => {
    if (!row && !agentsLoading) {
      agentsLoading = true
      useAgents
        .getState()
        .load()
        .finally(() => {
          agentsLoading = false
        })
    }
  }, [row])
  return { name: row?.name ?? rid, seed: row?.avatarSeed || row?.name || rid }
}

export function ChatExchange({
  prompt,
  reply,
  agent,
}: {
  prompt: unknown
  reply: unknown
  agent: string
}) {
  const p = asObj(prompt)
  const r = asObj(reply)
  const av = useAgentAvatar(agent)
  const history = Array.isArray(p?.history)
    ? (p!.history as Record<string, unknown>[])
    : []
  const binds = Array.isArray(p?.binds) ? p!.binds : []
  const domains = Array.isArray(p?.domains) ? p!.domains : []
  const replyBinds = asObj(r?.bindings) ?? {}
  const rawReply = r == null && reply != null ? fmt(reply) : null
  return (
    <div className="space-y-2">
      {/* sent → the contract handed to the agent reads as the user msg */}
      <div className="ml-auto w-fit max-w-[85%] rounded-md border border-border/60 bg-muted/30 p-2">
        <div className="mb-1 flex items-center gap-1.5 text-[0.6rem] uppercase tracking-wide text-muted-foreground/70">
          <BLogoIcon className="h-3 w-3" />
          <span>prompt → {av.name}</span>
          {p?.iteration != null && <span>iter {String(p.iteration)}</span>}
        </div>
        {typeof p?.task === "string" && (
          <p className="whitespace-pre-wrap text-foreground/90">{p.task}</p>
        )}
        {(binds.length > 0 || domains.length > 0) && (
          <div className="mt-1 flex flex-wrap gap-1 font-mono text-[0.6rem]">
            {binds.map((b, i) => (
              <span
                key={`b${i}`}
                className="rounded bg-background px-1 py-px text-muted-foreground"
              >
                {String(b)}
              </span>
            ))}
            {domains.map((d, i) => (
              <span
                key={`d${i}`}
                className="rounded bg-background px-1 py-px text-amber-600 dark:text-amber-400"
              >
                domain {fmt(d)}
              </span>
            ))}
          </div>
        )}
        {history.length > 0 && (
          <div className="mt-1.5 border-t border-border/40 pt-1">
            <div className="mb-0.5 text-[0.6rem] uppercase tracking-wide text-muted-foreground/60">
              history ({history.length})
            </div>
            <div className="space-y-px font-mono text-[0.62rem]">
              {history.map((h, i) => (
                <div key={i} className="flex items-baseline gap-2">
                  <span className="w-8 shrink-0 text-muted-foreground/60">
                    it{String(h.iter)}
                  </span>
                  <span className="min-w-0 flex-1 truncate">
                    {fmtBindingValues(h.bindings)}
                  </span>
                  {h.energy != null && (
                    <span className="shrink-0 text-primary/80">
                      {String(h.energy)}
                    </span>
                  )}
                  {h.outcome != null && (
                    <span
                      className={cn(
                        "shrink-0",
                        h.outcome === "failed"
                          ? "text-destructive"
                          : "text-muted-foreground/70",
                      )}
                    >
                      {String(h.outcome)}
                    </span>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
      {/* reply ← what the agent came back with reads as its msg */}
      <div className="w-fit max-w-[85%] rounded-md border border-primary/30 bg-primary/5 p-2">
        <div className="mb-1 flex items-center gap-1.5 text-[0.6rem] uppercase tracking-wide text-muted-foreground/70">
          <span className="shrink-0 overflow-hidden rounded-full">
            <AgentAvatar name={av.seed} size={12} />
          </span>
          <span>{av.name} →</span>
          {r?.done === true && <span className="text-amber-500">done</span>}
        </div>
        {typeof r?.note === "string" && (
          <p className="whitespace-pre-wrap text-foreground/90 italic">
            {r.note}
          </p>
        )}
        {Object.keys(replyBinds).length > 0 && (
          <div className="mt-1 space-y-px font-mono text-[0.62rem]">
            {Object.entries(replyBinds).map(([slot, v]) => (
              <div key={slot} className="flex gap-1.5">
                <span className="shrink-0 text-muted-foreground">{slot}:</span>
                <span className="break-all">{fmt(v)}</span>
              </div>
            ))}
          </div>
        )}
        {rawReply && (
          <pre className="whitespace-pre-wrap break-all text-muted-foreground">
            {rawReply}
          </pre>
        )}
      </div>
    </div>
  )
}

/** history rows bind by slot — flatten to the values for a one-line read. */
function fmtBindingValues(b: unknown): string {
  const o = asObj(b)
  if (!o) return fmt(b)
  return Object.values(o).map((v) => fmt(v)).join("  ")
}
