/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useEffect, useMemo, useState } from "react"
import {
  BarChart3,
  GitFork,
  ListTree,
  RefreshCw,
  RotateCcw,
  Rows3,
  ScrollText,
  ShieldAlert,
  Zap,
} from "lucide-react"
import { cn } from "@/lib/utils"
import { api } from "@/lib/api"
import type { PaneTab } from "@/stores/panes"
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@/components/ui/tabs"
import { ScrollArea } from "@/components/ui/scroll-area"
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from "@/components/ui/resizable"
import {
  Handle,
  Position,
  ReactFlow,
  MarkerType,
  type Edge,
  type Node,
  type NodeProps,
} from "@xyflow/react"
import "@xyflow/react/dist/style.css"
import { useResolvedMode, useNodePattern } from "@/lib/appearance"
import { patternFor } from "@/components/editor/canvas/model/dtypes"
import { Input } from "@/components/ui/input"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import {
  agentText,
  bodyDag,
  docForRun,
  feedItems,
  fmtMs,
  fmtTime,
  iterScores,
  parseTrace,
  spanElId,
  spanKey,
  statusTone,
  type DagNode,
  type FeedItem,
  type Section,
  type Span,
  type TraceDoc,
  type TraceEvent,
  type TraceScore,
  TONE_DOT,
} from "./model"
import { ChatExchange, SpanGlyph, TraceCard, hasExchange } from "./trace-card"
import { ChartPanel, Histogram, LatencyChart, ScoreChart } from "./charts"

type SubTab = "trace" | "summary" | "log" | "graph"

/** .tracebook/.minitrace viewer — read-only projection of the
 *  append-only journal. No close record yet → the campaign is still
 *  running → live-tail by re-reading the file. */
export function TraceView({ tab }: { tab: PaneTab }) {
  const [doc, setDoc] = useState<TraceDoc | null>(null)
  const [err, setErr] = useState("")
  /* view state survives a reload — component remounts lose useState,
     so sub-tab / selection / open accordions live in sessionStorage
     keyed by the file. */
  const subKey = `traceview:sub:${tab.ws}:${tab.path}`
  const [sub, setSubState] = useState<SubTab>(() => {
    try {
      const v = sessionStorage.getItem(subKey)
      return v === "summary" || v === "log" || v === "graph"
        ? v
        : "trace"
    } catch { return "trace" }
  })
  const setSub = (s: SubTab) => {
    setSubState(s)
    try { sessionStorage.setItem(subKey, s) } catch { /* noop */ }
  }
  const selKey = `traceview:sel:${tab.ws}:${tab.path}`
  const openKey = `traceview:open:${tab.ws}:${tab.path}`
  const [refreshing, setRefreshing] = useState(false)
  /* which campaign run Summary/Graph project — .tracebook appends a
   * section per run; null = the latest section */
  const [runSel, setRunSel] = useState<string | null>(null)
  /* reset remounts the feed so TraceCard accordions re-read a cleared
   * openKey — sessionStorage alone wouldn't reach mounted cards */
  const [viewNonce, setViewNonce] = useState(0)
  const [sel, setSelState] = useState<string | null>(() => {
    try { return sessionStorage.getItem(selKey) } catch { return null }
  })
  const setSel = (k: string | null) => {
    setSelState(k)
    try {
      if (k == null) sessionStorage.removeItem(selKey)
      else sessionStorage.setItem(selKey, k)
    } catch { /* private-mode storage — in-memory pick still works */ }
  }

  const load = async () => {
    setRefreshing(true)
    try {
      const ws = tab.ws!
      const p = tab.path!
      const r = await api.readFile(ws, p)
      const texts = [r.content]
      if (p.endsWith(".tracebook")) {
        // detail files live in the <stem>/ folder next to the index —
        // merge them so node/tool/agent calls join the span tree
        try {
          const dir = p.slice(0, -".tracebook".length)
          const entries = await api.listDir(ws, dir)
          for (const e of entries) {
            if (!e.name.endsWith(".minitrace")) continue
            try {
              texts.push((await api.readFile(ws, e.path)).content)
            } catch {
              /* unreadable detail — the index still stands */
            }
          }
        } catch {
          /* no detail folder — index-only trace */
        }
      }
      setDoc(parseTrace(texts))
      setErr("")
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setRefreshing(false)
    }
  }
  /* clear every persisted view bit for this file — selection, open
   * accordions, sub-tab — then re-read the trace fresh */
  const resetView = () => {
    try {
      sessionStorage.removeItem(selKey)
      sessionStorage.removeItem(openKey)
      sessionStorage.removeItem(subKey)
    } catch { /* private-mode storage */ }
    setSubState("trace")
    setSelState(null)
    setViewNonce((n) => n + 1)
    void load()
  }
  useEffect(() => {
    void load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.ws, tab.path])

  // live tail — the file is still appending until a `close` line lands
  const running = !!doc && doc.closes.length === 0
  useEffect(() => {
    if (!running) return
    const t = setInterval(() => void load(), 2500)
    return () => clearInterval(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [running, tab.ws, tab.path])

  useEffect(() => {
    if (!sel || !doc) return
    const sp = doc.spans.find((s) => spanKey(s) === sel)
    if (!sp) return
    document
      .getElementById(spanElId(sp))
      ?.scrollIntoView({ block: "nearest", behavior: "smooth" })
  }, [sel, doc])

  // a .minitrace IS one run — the side panel navigates its calls,
  // not a run list; a .tracebook keeps runs-only rows
  const detailView = tab.path?.endsWith(".minitrace") ?? false

  /** spans visible in the card feed — everything when nothing's
   *  selected, just the selected subtree when an iteration/loop is
   *  picked, so each run reads as its own transcript. Only applies
   *  to a tracebook: a minitrace IS a single run — picking a call in
   *  the sub-menu highlights + scrolls instead of filtering. */
  const focusSpan = useMemo(
    () =>
      detailView
        ? null
        : doc?.spans.find((s) => spanKey(s) === sel) ?? null,
    [doc, sel, detailView],
  )
  /** the transcript — spans + events interleaved chronologically; a
   *  tree pick narrows it to that run's subtree so each iteration
   *  reads as its own chat. */
  const feed = useMemo(() => {
    if (!doc) return [] as FeedItem[]
    if (!focusSpan) return feedItems(doc)
    const inside = new Set<Span>()
    const walk = (s: Span) => {
      inside.add(s)
      s.children.forEach(walk)
    }
    walk(focusSpan)
    const ids = new Set([...inside].map((s) => s.id))
    const sub: TraceDoc = {
      ...doc,
      spans: doc.spans.filter((s) => inside.has(s)),
      events: doc.events.filter((e) => e.span && ids.has(e.span)),
    }
    return feedItems(sub)
  }, [doc, focusSpan])

  const activeRun =
    runSel ?? doc?.sections[doc.sections.length - 1]?.runId
  /* Summary/Graph project ONE campaign — spans/items/scores all
   * carry run ids now; the pick narrows to it (latest by default) */
  const runDoc = useMemo(
    () => (doc ? docForRun(doc, activeRun ?? undefined) : null),
    [doc, activeRun],
  )

  if (err)
    return (
      <div className="flex h-full items-center justify-center text-xs text-destructive">
        {err}
      </div>
    )
  if (!doc)
    return (
      <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
        Reading trace…
      </div>
    )

  return (
    <Tabs
      value={sub}
      onValueChange={(v) => setSub(v as SubTab)}
      className="flex h-full min-h-0 flex-col gap-0 bg-background"
    >
      {/* sub-tabs — Tracing stays its own surface; Graph/Summary are
          separate projections over the same doc. No filename header —
          the pane tab already names the file. */}
      {/* sub-tab strip — h-9 matches the workbench tab bar above it */}
      <div className="flex h-9 items-center gap-1 border-b border-border/60 px-2">
        <TabsList variant="line" className="h-6">
          <TabsTrigger value="trace" className="h-5 px-2 text-micro">
            <ListTree className="h-3 w-3" /> Trace
          </TabsTrigger>
          <TabsTrigger value="summary" className="h-5 px-2 text-micro">
            <Rows3 className="h-3 w-3" /> Summary
          </TabsTrigger>
          <TabsTrigger value="log" className="h-5 px-2 text-micro">
            <ScrollText className="h-3 w-3" /> Log
          </TabsTrigger>
          <TabsTrigger value="graph" className="h-5 px-2 text-micro">
            <BarChart3 className="h-3 w-3" /> Graph
          </TabsTrigger>
        </TabsList>
        <span className="ml-auto flex items-center gap-1">
          <button
            className="nodrag flex items-center gap-1 rounded px-1.5 py-0.5 text-micro text-muted-foreground/70 hover:bg-muted hover:text-foreground disabled:opacity-40"
            title="re-read the trace file"
            disabled={refreshing}
            onClick={() => void load()}
          >
            <RefreshCw
              className={cn("h-3 w-3", refreshing && "animate-spin")}
            />
            refresh
          </button>
          <button
            className="nodrag flex items-center gap-1 rounded px-1.5 py-0.5 text-micro text-muted-foreground/70 hover:bg-muted hover:text-foreground"
            title="reset the view — clears selection and open cards, re-reads the file"
            onClick={resetView}
          >
            <RotateCcw className="h-3 w-3" />
            reset
          </button>
        </span>
      </div>
      <TabsContent value="trace" className="min-h-0">
        <div className="flex h-full min-h-0 gap-2 p-2">
            {/* span tree — hierarchy */}
            <ScrollArea className="w-64 shrink-0 rounded-md border border-border/60">
              <div className="p-1.5">
                {doc.roots.length === 0 && (
                  <div className="px-2 py-4 text-center text-micro text-muted-foreground">
                    no spans yet
                  </div>
                )}
                {doc.roots.map((r, i) => (
                  <TreeNode
                    key={r.id}
                    span={r}
                    depth={0}
                    sel={sel}
                    expand={detailView}
                    onSelect={(k) => setSel(sel === k ? null : k)}
                    label={`run ${
                      (doc.sections.findIndex((s) => s.runId === r.runId) >= 0
                        ? doc.sections.findIndex((s) => s.runId === r.runId)
                        : i) + 1
                    }`}
                  />
                ))}
              </div>
            </ScrollArea>
            {/* card feed — chronology; a tree pick narrows it to that
                run's subtree so each iteration reads as its own
                transcript */}
            <ScrollArea className="min-w-0 flex-1 rounded-md border border-border/60">
              {/* picking the same run row again toggles the focus off —
                  no banner needed */}
              <div key={viewNonce} className="space-y-1.5 p-2">
                {feed.map((it, i) =>
                  it.t === "event" ? (
                    <EventRow key={`ev-${i}`} event={it.event} />
                  ) : (
                    <FeedSpan
                      key={spanKey(it.span)}
                      span={it.span}
                      doc={doc}
                      sel={sel}
                      openKey={openKey}
                    />
                  ),
                )}
              </div>
            </ScrollArea>
        </div>
      </TabsContent>
      <TabsContent value="summary" className="min-h-0 p-2">
        <div className="h-full rounded-md border border-border/60">
          {runDoc && (
            <Summary
              doc={runDoc}
              runs={doc.sections}
              runId={activeRun}
              onRun={setRunSel}
              onSelect={(id) => { setSel(id); setSub("trace") }}
            />
          )}
        </div>
      </TabsContent>
      <TabsContent value="log" className="min-h-0 p-2">
        <div className="h-full rounded-md border border-border/60">
          <LogView doc={doc} />
        </div>
      </TabsContent>
      <TabsContent value="graph" className="min-h-0 p-2">
        <div className="h-full rounded-md border border-border/60">
          {runDoc && (
            <GraphView
              doc={runDoc}
              runs={doc.sections}
              runId={activeRun}
              onRun={setRunSel}
            />
          )}
        </div>
      </TabsContent>
    </Tabs>
  )
}

/** one feed entry — the span's card, preceded by any text the agent
 *  generated. Transcript order matches a real chat: the assistant
 *  says something, then calls tools/nodes, then decides. */
function FeedSpan({
  span, doc, sel, openKey,
}: {
  span: Span
  doc: TraceDoc
  sel: string | null
  openKey?: string
}) {
  const text = agentText(span)
  return (
    <>
      {text && (
        <div className="whitespace-pre-wrap border-l-2 border-primary/30 px-2.5 py-1 text-micro leading-relaxed text-muted-foreground">
          {text}
        </div>
      )}
      {/* an AI exchange isn't a call to expand — it IS the chat. Render
          the prompt/reply as flat bubbles so the transcript reads like
          the app's conversation, not like an accordion to open. */}
      {hasExchange(span.attrs) ? (
        <div className="px-1 py-0.5">
          <ChatExchange
            prompt={span.attrs.prompt}
            reply={span.attrs.reply}
            agent={String(span.attrs.proposed_by ?? "agent")}
          />
        </div>
      ) : (
        /* card clicks only toggle the accordion — `sel` stays owned by
            the tree, otherwise picking a card would refilter the feed
            down to just that call and drop its siblings */
        <TraceCard
          span={span}
          scores={doc.scores}
          selected={sel === spanKey(span)}
          onSelect={() => {}}
          openKey={openKey}
        />
      )}
    </>
  )
}

/** an event as an inline transcript marker — propose/rule_eval/
 *  budget_hit read like the "thinking" lines between chat calls;
 *  `say` events are agent text emitted between calls, rendered as
 *  the same quote block a text-bearing span gets. */
function EventRow({ event }: { event: TraceEvent }) {
  const r = event.raw
  const kind = event.kind ?? "event"
  if (kind === "say") {
    const text = r.text ?? r.content ?? r.message
    return (
      <div className="flex items-baseline gap-2 border-l-2 border-primary/30 py-1 pl-2.5 pr-1.5 text-micro leading-relaxed text-muted-foreground">
        <span className="min-w-0 flex-1 whitespace-pre-wrap">
          {typeof text === "string" ? text : String(text ?? "")}
        </span>
        {/* same column slots as the card rows so this timestamp sits
            in the shared time column */}
        <span className="flex shrink-0 items-center gap-8 font-mono">
          <span className="w-[8ch]" /><span className="w-[9ch]" />
          <span className="w-[8ch] text-right text-muted-foreground/60">
            {event.ts ? fmtTime(event.ts) : ""}
          </span>
          <span className="w-[5ch]" />
        </span>
      </div>
    )
  }
  const Icon =
    kind === "propose" || kind === "decide" ? GitFork
    : kind === "rule_eval" || kind === "gate_open" ? ShieldAlert
    : Zap
  const parts: string[] = []
  if (r.policy) parts.push(String(r.policy))
  if (Array.isArray(r.candidates))
    parts.push(`${r.candidates.length} cand`)
  if (r.seed != null) parts.push(`seed ${r.seed}`)
  if (r.rule) parts.push(String(r.rule))
  if (r.result != null) parts.push(`→ ${String(r.result)}`)
  if (r.decided_by) parts.push(String(r.decided_by))
  return (
    <div className="flex items-center gap-1.5 py-0.5 pl-2 pr-1.5 text-micro text-muted-foreground">
      <Icon className="h-3 w-3 shrink-0 text-amber-500/80" />
      <span className="shrink-0 font-mono">{kind}</span>
      <span className="truncate">{parts.join(" · ")}</span>
      {/* same column slots as the card rows — time aligns in the
          shared column, status/duration stay empty */}
      <span className="ml-auto flex shrink-0 items-center gap-8 font-mono">
        <span className="w-[8ch]" /><span className="w-[9ch]" />
        <span className="w-[8ch] text-right text-muted-foreground/60">
          {event.ts ? fmtTime(event.ts) : ""}
        </span>
        <span className="w-[5ch]" />
      </span>
    </div>
  )
}

/** the side list. Two modes: a .tracebook shows runs only (chat-list
 *  style — internals stay out until a run is picked); a .minitrace is
 *  itself a single run, so it expands into the full call tree as the
 *  run's sub-menu. */
function TreeNode({
  span, depth, sel, expand, onSelect, label,
}: {
  span: Span
  depth: number
  sel: string | null
  expand: boolean
  onSelect: (id: string) => void
  label?: string
}) {
  const tone = statusTone(span.status)
  const kids = expand
    ? span.children
    : span.children.filter((c) => c.kind === "iteration")
  return (
    <div>
      <button
        className={cn(
          /* file-explorer row shape: h-7 full-bleed, text-xs, muted
             until selected — selected gets the accent fill + inset
             primary bar */
          "flex h-7 w-full cursor-pointer items-center gap-1.5 pr-2 text-left text-xs select-none",
          sel === spanKey(span)
            ? "bg-accent text-foreground shadow-[inset_2px_0_0_var(--primary)]"
            : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
        )}
        style={{ paddingLeft: depth * 12 + 6 }}
        onClick={() => onSelect(spanKey(span))}
      >
        <span className={cn("h-1.5 w-1.5 shrink-0 rounded-full", TONE_DOT[tone])} />
        <SpanGlyph span={span} />
        <span className="min-w-0 truncate font-mono" title={span.name}>
          {label ?? span.name}
        </span>
        {span.latencyMs != null && (
          <span className="ml-auto shrink-0 text-[0.6rem] text-muted-foreground/60">
            {fmtMs(span.latencyMs)}
          </span>
        )}
      </button>
      {kids.map((c) => (
        <TreeNode
          key={spanKey(c)}
          span={c}
          depth={depth + 1}
          sel={sel}
          expand={expand}
          onSelect={onSelect}
        />
      ))}
    </div>
  )
}

/** the run selector — one option per appended campaign section;
 *  rendered only when the file actually holds more than one run. */
function RunPicker({ runs, runId, onRun }: {
  runs: Section[]
  runId?: string | null
  onRun: (id: string) => void
}) {
  if (runs.length < 2) return null
  return (
    <select
      className="ml-auto h-5 rounded border border-border/60 bg-background px-1 font-mono text-micro text-muted-foreground"
      value={runId ?? ""}
      onChange={(e) => onRun(e.target.value)}
      title="campaign run — the .tracebook appends one section per run"
    >
      {runs.map((s, i) => (
        <option key={s.runId} value={s.runId}>
          run {i + 1} · {s.runId.replace(/^run_/, "").slice(0, 8)}
        </option>
      ))}
    </select>
  )
}

/** the campaign facts the old header carried — run identity, fan-out,
 *  rollup counts — as the Summary tab's top block. */
function CampaignInfo({ doc, runs, runId, onRun }: {
  doc: TraceDoc
  runs?: Section[]
  runId?: string | null
  onRun?: (id: string) => void
}) {
  const sec = doc.sections[0]
  const meta = (sec?.meta ?? {}) as Record<string, unknown>
  const iters = doc.spans.filter((s) => s.kind === "iteration")
  const ok = iters.filter((s) => statusTone(s.status) === "ok").length
  const bad = iters.length - ok
  const llm = doc.spans.filter((s) => s.kind === "agent_call")
  const tok = llm.reduce(
    (n, s) => n + (s.usage?.in ?? 0) + (s.usage?.out ?? 0), 0)
  const facts: [string, string][] = []
  if (sec?.runId) facts.push(["run", sec.runId])
  if (sec?.runbook) facts.push(["runbook", sec.runbook])
  if (sec?.nodeId) facts.push(["node", sec.nodeId])
  if (sec?.bodySha) facts.push(["body sha", sec.bodySha.slice(0, 12)])
  if (meta.parallel) facts.push(["fan-out", `∥ xargs ${meta.xargs ?? "?"}`])
  if (typeof meta.batch === "number" && meta.batch > 1)
    facts.push(["batch", String(meta.batch)])
  if (typeof meta.item_slot === "string")
    facts.push(["bind", meta.item_slot])
  if (iters.length)
    facts.push(["iterations", `${iters.length} (${ok} ok${bad ? `, ${bad} failed` : ""})`])
  if (llm.length)
    facts.push(["llm", `${llm.length} call${llm.length > 1 ? "s" : ""} · ${tok.toLocaleString()} tok`])
  const status = doc.closes[0]?.status
  if (status) facts.push(["status", status])
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-1 border-b border-border/60 px-3 py-2">
      {facts.map(([k, v]) => (
        <span key={k} className="text-micro text-muted-foreground">
          <span className="text-muted-foreground/60">{k}</span>{" "}
          <span className="font-mono text-foreground/80">{v}</span>
        </span>
      ))}
      {runs && onRun && (
        <RunPicker runs={runs} runId={runId} onRun={onRun} />
      )}
    </div>
  )
}

function Summary({ doc, runs, runId, onRun, onSelect }: {
  doc: TraceDoc
  runs?: Section[]
  runId?: string | null
  onRun?: (id: string) => void
  onSelect: (id: string) => void
}) {
  // one row per iteration — item lines when they exist (the ledger),
  // iteration spans otherwise. Items carry scope like `sweep[3]` —
  // match it to the iteration span so every row is clickable and can
  // carry that run's score + duration.
  const iterByScope = new Map(
    doc.spans
      .filter((s) => s.kind === "iteration")
      .map((s) => [s.scope ?? "", s] as const),
  )
  const scoreBySpan = useMemo(() => {
    const m = new Map<string, TraceScore[]>()
    for (const sc of doc.scores) {
      if (!sc.span) continue
      const arr = m.get(sc.span) ?? []
      arr.push(sc)
      m.set(sc.span, arr)
    }
    /* score records predate run attribution — files written before
     * run_id lose them in the per-run filter; the iteration span's
     * own attrs.scores carries the same values, so seed a fallback
     * for spans that have no score record */
    for (const s of doc.spans) {
      if (s.kind !== "iteration" || m.has(s.id)) continue
      const a = s.attrs?.scores
      if (a && typeof a === "object" && !Array.isArray(a)) {
        m.set(
          s.id,
          Object.entries(a as Rec).map(([name, value]) => ({
            span: s.id, runId: s.runId, name, value, raw: s.raw,
          })),
        )
      }
    }
    return m
  }, [doc])
  const rows = (doc.items.length
    ? doc.items.map((it) => ({
        key: `item-${it.i}`,
        i: it.i,
        status: it.status,
        binds: it.binds,
        outs: it.outs,
        error: it.error,
        span: iterByScope.get(it.scope ?? ""),
      }))
    : doc.spans
        .filter((s) => s.kind === "iteration")
        .map((s) => ({
          key: s.id,
          i: s.seq ?? 0,
          status: s.status,
          binds: s.input,
          outs: s.output,
          error: s.statusMessage,
          span: s as Span | undefined,
        }))
        .sort((a, b) => a.i - b.i)
  ).map((r) => {
    /* the candidate lives on the iteration's proposal child —
     * item rows and bare iteration spans both miss it, so the table
     * can show WHAT changed this iteration and who proposed it */
    const prop = r.span?.children.find((c) => c.kind === "proposal")
    const propBinds = prop?.attrs?.bindings
    const binds =
      r.binds && typeof r.binds === "object" &&
      Object.keys(r.binds as Rec).length > 0
        ? r.binds
        : propBinds ?? r.binds
    return {
      ...r,
      binds,
      proposer: prop?.attrs?.proposed_by as string | undefined,
      spanId: r.span ? spanKey(r.span) : undefined,
    }
  })
  const hasProposer = rows.some((r) => r.proposer)
  /* columns are leaf paths — a nested object like
   *  {report: {summary: {name, score}}} becomes columns
   *  report.summary.name / report.summary.score so values land in
   *  real table cells instead of truncated JSON blobs */
  const cols = useMemo(() => {
    const flat = (v: unknown, prefix = ""): [string, unknown][] => {
      if (v && typeof v === "object" && !Array.isArray(v)) {
        const o = v as Rec
        /* artifact refs / previews stay one cell */
        if (o.sha !== undefined || o.preview !== undefined)
          return [[prefix, v]]
        return Object.entries(o).flatMap(([k, x]) =>
          flat(x, prefix ? `${prefix}.${k}` : k))
      }
      return [[prefix, v]]
    }
    const b = new Set<string>()
    const o = new Set<string>()
    for (const r of rows) {
      for (const [k] of flat(r.binds)) b.add(k)
      for (const [k] of flat(r.outs)) o.add(k)
    }
    return { binds: [...b], outs: [...o], flat }
  }, [rows])
  const scoreCols = useMemo(() => {
    const s = new Set<string>()
    for (const sc of doc.scores) if (sc.name) s.add(sc.name)
    /* same legacy fallback as scoreBySpan — iteration attrs carry
     * the score keys when records are unattributed */
    for (const sp of doc.spans) {
      const a = sp.attrs?.scores
      if (sp.kind === "iteration" && a && typeof a === "object")
        for (const k of Object.keys(a as Rec)) s.add(k)
    }
    return [...s]
  }, [doc])
  /* the winner — the select span's kept[0] proposal, parented back to
   * its iteration; no select row → fall back to the best (min) primary
   * score, the docking convention */
  const nodePattern = useNodePattern()
  const bestKey = useMemo(() => {
    const sel = doc.spans.find((s) => s.kind === "select")
    const kept = sel?.attrs?.kept
    if (Array.isArray(kept) && kept.length) {
      const prop = doc.spans.find(
        (s) => s.kind === "proposal" && String(s.input) === String(kept[0]),
      )
      const it = prop
        ? doc.spans.find(
            (s) => s.id === prop.parent && s.runId === prop.runId,
          )
        : undefined
      if (it) return spanKey(it)
    }
    let best: Span | undefined
    let bestV = Infinity
    for (const scs of scoreBySpan.values())
      for (const sc of scs) {
        if (sc.name !== scoreCols[0] || !sc.span) continue
        const v = Number(sc.value)
        if (!Number.isNaN(v) && v < bestV) {
          bestV = v
          best = doc.spans.find((s) => s.id === sc.span)
        }
      }
    return best ? spanKey(best) : null
  }, [doc, scoreCols, scoreBySpan])
  const bestStyle = useMemo(
    () => patternFor(nodePattern, "rgba(34, 197, 94, 0.30)"),
    [nodePattern],
  )
  return (
    <ScrollArea className="h-full">
      <CampaignInfo doc={doc} runs={runs} runId={runId} onRun={onRun} />
      <Table className="font-mono text-micro">
        <TableHeader>
          <TableRow className="text-[0.6rem] uppercase tracking-wide">
            <TableHead className="h-7 w-10 px-2">#</TableHead>
            {cols.binds.map((c) => (
              <TableHead key={c} className="h-7 px-2" title={c}>
                {leaf(c)}
              </TableHead>
            ))}
            {hasProposer && (
              <TableHead className="h-7 px-2">proposed by</TableHead>
            )}
            {cols.outs.map((c) => (
              <TableHead key={c} className="h-7 px-2" title={c}>
                {leaf(c)}
              </TableHead>
            ))}
            {scoreCols.map((c) => <TableHead key={c} className="h-7 px-2 text-right">{c}</TableHead>)}
            <TableHead className="h-7 px-2">status</TableHead>
            <TableHead className="h-7 px-2 text-right">started</TableHead>
            <TableHead className="h-7 px-2 text-right">dur</TableHead>
            <TableHead className="h-7 px-2">error</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((r) => {
            const sc = r.span ? scoreBySpan.get(r.span.id) ?? [] : []
            const fb = new Map(cols.flat(r.binds))
            const fo = new Map(cols.flat(r.outs))
            return (
            <TableRow
              key={r.key}
              className={cn(r.spanId && "cursor-pointer")}
              /* the campaign's best candidate wears the canvas node
                 pattern in pink — same texture, loud color */
              style={r.spanId === bestKey ? bestStyle : undefined}
              onClick={() => r.spanId && onSelect(r.spanId)}
            >
              <TableCell className="px-2 py-1 text-muted-foreground">
                {r.i}
                {r.spanId === bestKey && (
                  <span className="ml-1 rounded-sm bg-emerald-500/15 px-1 text-emerald-600 dark:text-emerald-400">
                    best
                  </span>
                )}
              </TableCell>
              {cols.binds.map((c) => (
                <TableCell key={c} className="max-w-52 truncate px-2 py-1">
                  <Cell v={fb.get(c)} />
                </TableCell>
              ))}
              {hasProposer && (
                <TableCell className="max-w-32 truncate px-2 py-1 text-muted-foreground" title={r.proposer}>
                  {r.proposer
                    ? r.proposer.replace(/^ai:/, "").replace(/^rt-builtin-/, "")
                    : ""}
                </TableCell>
              )}
              {cols.outs.map((c) => (
                <TableCell key={c} className="max-w-52 truncate px-2 py-1">
                  <Cell v={fo.get(c)} />
                </TableCell>
              ))}
              {scoreCols.map((c) => (
                <TableCell key={c} className="px-2 py-1 text-right">
                  {sc.filter((s) => s.name === c)
                    .map((s) => String(s.value))
                    .join(" ")}
                </TableCell>
              ))}
              <TableCell className="px-2 py-1">
                <span
                  className={cn(
                    "flex items-center gap-1",
                    statusTone(r.status) === "err"
                      ? "text-destructive"
                      : "text-muted-foreground",
                  )}
                >
                  <span
                    className={cn(
                      "h-1.5 w-1.5 rounded-full",
                      TONE_DOT[statusTone(r.status)],
                    )}
                  />
                  {r.status}
                </span>
              </TableCell>
              <TableCell className="px-2 py-1 text-right text-muted-foreground/70">
                {r.span?.started ? fmtTime(r.span.started) : ""}
              </TableCell>
              <TableCell className="px-2 py-1 text-right text-muted-foreground/70">
                {fmtMs(r.span?.latencyMs)}
              </TableCell>
              <TableCell className="max-w-52 truncate px-2 py-1 text-destructive/80">
                {r.error ? String(r.error).slice(0, 80) : ""}
              </TableCell>
            </TableRow>
          )})}
        </TableBody>
      </Table>
      {rows.length === 0 && (
        <div className="py-8 text-center text-micro text-muted-foreground">
          no iterations recorded
        </div>
      )}
    </ScrollArea>
  )
}

type Rec = Record<string, unknown>
/** "report.summary.name" → "name" — the header shows the leaf, the
 *  full dotted path stays on the title attr. */
const leaf = (p: string) => p.split(".").pop() ?? p

function cellText(v: unknown): string {
  if (v == null) return ""
  if (typeof v === "object") {
    const o = v as Rec
    if (typeof o.sha === "string") return `sha:${o.sha.slice(0, 8)}`
    if (typeof o.preview !== "undefined") return cellText(o.preview)
    if (typeof o.name === "string") return o.name
    return JSON.stringify(v).slice(0, 40)
  }
  return String(v)
}

/** a table cell — prefers a human label (name) over raw JSON, keeps
 *  the full value on hover. */
function Cell({ v }: { v: unknown }) {
  if (v == null) return null
  const full =
    typeof v === "object" ? JSON.stringify(v) : String(v)
  return <span title={full}>{cellText(v)}</span>
}

/* one log row per record — spans, events, scores, items, closes —
 *  merged back into chronological order (the file already is) and
 *  rendered as a proper table: time, kind, name, status, latency. */
type LogRow = {
  ts: string
  kind: string
  name: string
  status?: string
  ms?: number
  msg?: string
}

const KIND_TEXT: Record<string, string> = {
  loop: "text-violet-400",
  iteration: "text-sky-400",
  proposal: "text-amber-400",
  decision: "text-amber-400",
  node_call: "text-muted-foreground",
  agent_call: "text-fuchsia-400",
  tool_call: "text-teal-400",
  score: "text-primary",
  item: "text-muted-foreground",
  select: "text-emerald-400",
  close: "text-muted-foreground",
  section: "text-muted-foreground",
  event: "text-muted-foreground",
}
const STATUS_TEXT: Record<string, string> = {
  ok: "text-emerald-500",
  err: "text-destructive",
  run: "text-blue-400",
  muted: "text-muted-foreground/60",
}

function LogView({ doc }: { doc: TraceDoc }) {
  const rows = useMemo<LogRow[]>(() => {
    const out: LogRow[] = []
    /* proposals/decisions/selects are journaled without `started` —
     * anchor them to their parent span so they sit in sequence
     * instead of floating to the top */
    const spanTs = new Map(
      doc.spans.map((s) => [`${s.runId ?? ""}|${s.id}`, s.started ?? ""]))
    for (const s of doc.spans) {
      /* node calls stamp at second precision (queued_at) while the
       * iteration carries sub-second `started` — a child's truncated
       * stamp can sort just before its parent's. Floor to the parent:
       * the truncated value can only under-read the true start. */
      const pts = spanTs.get(`${s.runId ?? ""}|${s.parent}`) ?? ""
      const ts = s.started && s.started >= pts
        ? s.started
        : pts || s.started || ""
      out.push({
        ts, kind: s.kind, name: s.name,
        status: s.status ?? "running", ms: s.latencyMs,
        msg: s.statusMessage,
      })
    }
    for (const e of doc.events)
      out.push({ ts: e.ts ?? "", kind: e.kind || "event",
                 name: e.span ?? "" })
    const iterTs = new Map(
      doc.spans.filter((s) => s.kind === "iteration")
        .map((s) => [`${s.runId ?? ""}|${s.seq ?? -1}`, s.started ?? ""]))
    for (const sc of doc.scores)
      out.push({
        ts: spanTs.get(`${sc.runId ?? ""}|${sc.span ?? ""}`) ?? "",
        kind: "score",
        name: `${sc.name} = ${String(sc.value)}`,
        msg: sc.span ?? "",
      })
    for (const it of doc.items)
      out.push({
        ts: iterTs.get(`${it.runId ?? ""}|${it.i}`) ?? "",
        kind: "item", name: `item ${it.i}${it.scope ? ` · ${it.scope}` : ""}`,
        status: it.status, msg: it.error,
      })
    for (const c of doc.closes)
      out.push({
        ts: String(c.raw?.closed ?? ""),
        kind: "close", name: `run ${c.status ?? ""}`,
        status: c.status,
      })
    return out.sort((a, b) => a.ts.localeCompare(b.ts))
  }, [doc])
  const [q, setQ] = useState("")
  const [onlyErr, setOnlyErr] = useState(false)
  const shown = rows.filter((r) =>
    (!onlyErr || statusTone(r.status) === "err" || r.msg) &&
    (!q ||
      `${r.kind} ${r.name} ${r.status ?? ""} ${r.msg ?? ""}`
        .toLowerCase().includes(q.toLowerCase())))
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center gap-2 border-b border-border/60 p-1.5">
        <Input
          className="h-7 flex-1 font-mono text-micro"
          placeholder="filter log lines…"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
        <button
          className={cn(
            "nodrag shrink-0 rounded px-1.5 py-0.5 text-micro",
            onlyErr
              ? "bg-destructive/15 text-destructive"
              : "text-muted-foreground/70 hover:bg-muted hover:text-foreground",
          )}
          title="only failures and rows carrying a message"
          onClick={() => setOnlyErr((v) => !v)}
        >
          errors
        </button>
        <span className="shrink-0 text-[0.6rem] text-muted-foreground/60">
          {shown.length}/{rows.length}
        </span>
      </div>
      <ScrollArea className="flex-1">
        <div className="p-1 font-mono text-micro">
          {shown.map((r, i) => (
            <div
              key={i}
              className="flex h-4.5 items-center gap-2 rounded px-1 leading-none hover:bg-muted/50"
              title={r.msg}
            >
              <span className="w-14 shrink-0 text-muted-foreground/50">
                {r.ts ? r.ts.slice(11, 19) : "—"}
              </span>
              <span
                className={cn(
                  "w-16 shrink-0 truncate",
                  KIND_TEXT[r.kind] ?? "text-muted-foreground",
                )}
              >
                {r.kind}
              </span>
              <span className="min-w-0 flex-1 truncate text-foreground/85">
                {r.name}
                {r.msg && (
                  <span className="ml-2 text-muted-foreground/60">
                    {r.msg}
                  </span>
                )}
              </span>
              {r.status && (
                <span
                  className={cn(
                    "w-16 shrink-0 text-right",
                    STATUS_TEXT[statusTone(r.status)],
                  )}
                >
                  {r.status}
                </span>
              )}
              <span className="w-12 shrink-0 text-right text-muted-foreground/60">
                {r.ms != null ? fmtMs(r.ms) : ""}
              </span>
            </div>
          ))}
          {shown.length === 0 && (
            <div className="py-6 text-center text-muted-foreground">
              no log lines match
            </div>
          )}
        </div>
      </ScrollArea>
    </div>
  )
}

/** a DAG node rendered the way the old SVG drew it — name, run
 *  rollup, avg latency — as a React Flow custom node so the body
 *  graph gets pan/zoom and the same node chrome the canvas uses. */
function TraceDagNode({
  data,
}: NodeProps<Node<{ node: DagNode; maxAvg?: number }>>) {
  const n = data.node
  const avg = n.runs ? Math.round(n.totalMs / n.runs) : 0
  /* three states — all ok, mixed, all failed — the bar's color and
   * length say both health and cost: a long red bar is the thing to
   * fix, a long green one is just the slow happy node */
  const tone = n.err
    ? n.ok ? "warn" : "err"
    : "ok"
  const pct = Math.max(
    4, Math.round((100 * avg) / Math.max(1, data.maxAvg ?? avg)))
  return (
    <div
      className={cn(
        "h-full w-full rounded-md border bg-muted/40 px-2 py-1.5 font-mono",
        tone === "err" && "border-destructive/60",
        tone === "warn" && "border-amber-500/50",
        tone === "ok" && "border-emerald-500/40",
      )}
    >
      <Handle type="target" position={Position.Top} className="!h-1.5 !w-1.5 !bg-muted-foreground/60" />
      <div className="truncate text-micro text-foreground">{n.name}</div>
      {/* avg latency bar — normalized to the slowest node so the
          bottleneck is the longest bar in the graph */}
      <div className="mt-0.5 h-1 overflow-hidden rounded-full bg-muted">
        <div
          className={cn(
            "h-full rounded-full",
            tone === "err" && "bg-destructive/70",
            tone === "warn" && "bg-amber-500/70",
            tone === "ok" && "bg-emerald-500/70",
          )}
          style={{ width: `${pct}%` }}
        />
      </div>
      <div className="text-[0.6rem] text-muted-foreground">
        ×{n.runs} · {n.ok} ok
        {n.err ? (
          <span className="text-destructive"> · {n.err} err</span>
        ) : (
          ""
        )}
        {" · "}
        {fmtMs(avg)}
      </div>
      <Handle type="source" position={Position.Bottom} className="!h-1.5 !w-1.5 !bg-muted-foreground/60" />
    </div>
  )
}
const traceDagTypes = { traceDag: TraceDagNode }

/** Graph tab — the actual body DAG (aggregated: one box per node with
 *  run counts, not one per execution) + the score trajectory and
 *  per-iteration latency. React Flow canvas + small SVG charts. */
function GraphView({ doc, runs, runId, onRun }: {
  doc: TraceDoc
  runs?: Section[]
  runId?: string | null
  onRun?: (id: string) => void
}) {
  const dag = useMemo(() => bodyDag(doc), [doc])
  const scores = useMemo(() => iterScores(doc), [doc])
  const iters = doc.spans
    .filter((s) => s.kind === "iteration")
    .sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))

  // layered layout, vertical: row = topo depth, column = index
  // within the row — the DAG reads top → down like a runbook
  const layers = new Map<number, typeof dag.nodes>()
  for (const n of dag.nodes) {
    if (!layers.has(n.depth)) layers.set(n.depth, [])
    layers.get(n.depth)!.push(n)
  }
  const W = 190, H = 64, GX = 60, GY = 48
  const pos = new Map<string, { x: number; y: number }>()
  for (const [d, ns] of layers) {
    ns.forEach((n, i) =>
      pos.set(n.name, { x: 16 + i * (W + GX), y: 16 + d * (H + GY) }))
  }

  const mode = useResolvedMode()
  /* node under the cursor — its upstream+downstream neighbors stay
   *  lit, everything else dims, and the edges touching it animate */
  const [hoverNode, setHoverNode] = useState<string | null>(null)
  const adj = useMemo(() => {
    if (!hoverNode) return null
    const s = new Set([hoverNode])
    for (const e of dag.edges)
      if (e.from === hoverNode) s.add(e.to)
      else if (e.to === hoverNode) s.add(e.from)
    return s
  }, [hoverNode, dag])
  /* slowest node's avg latency — the bar scale every node normalizes
   *  against, so the bottleneck owns the longest bar */
  const maxAvg = Math.max(
    1,
    ...dag.nodes.map((n) =>
      n.runs ? Math.round(n.totalMs / n.runs) : 0),
  )
  /* same layered positions the SVG used, mapped onto React Flow —
   *  free pan/zoom instead of a fixed-size drawing */
  const rfNodes: Node[] = dag.nodes.map((n) => ({
    id: n.name,
    type: "traceDag",
    position: pos.get(n.name) ?? { x: 0, y: 0 },
    data: { node: n, maxAvg },
    width: W,
    height: H,
    draggable: false,
    selectable: false,
    connectable: false,
    style:
      adj && !adj.has(n.name)
        ? { opacity: 0.3, transition: "opacity .15s" }
        : { transition: "opacity .15s" },
  }))
  const rfEdges: Edge[] = dag.edges.map((e) => {
    const hotEdge =
      adj && (e.from === hoverNode || e.to === hoverNode)
    return {
      id: `${e.from}->${e.to}`,
      source: e.from,
      target: e.to,
      type: "smoothstep",
      animated: !!hotEdge,
      markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14 },
      className: "trace-dag-edge",
      style:
        adj && !hotEdge
          ? { opacity: 0.25, transition: "opacity .15s" }
          : { transition: "opacity .15s" },
    }
  })

  const scVals = scores.map((s) => s.value)
  const scMin = Math.min(...scVals, 0), scMax = Math.max(...scVals, 0)

  /* node × iteration latency matrix — cell = one node_call's time
     in that run; column order follows the DAG's topo depth so the
     matrix reads like the body flows */
  const depthOf = new Map(dag.nodes.map((n) => [n.name, n.depth]))
  const nodeNames = [
    ...new Set(
      iters.flatMap((it) =>
        it.children.filter((c) => c.kind === "node_call").map((c) => c.name),
      ),
    ),
  ].sort((a, b) => (depthOf.get(a) ?? 99) - (depthOf.get(b) ?? 99))
  const heat = new Map<string, number>()
  const heatErr = new Set<string>()
  for (const it of iters) {
    for (const c of it.children) {
      if (c.kind !== "node_call") continue
      const k = `${it.seq}|${c.name}`
      heat.set(k, c.latencyMs ?? 0)
      if (statusTone(c.status) === "err") heatErr.add(k)
    }
  }
  const heatMax = Math.max(1, ...heat.values())
  /* crosshair hover — the cell under the cursor plus its row/column
   * labels light up and the legend line echoes the exact value;
   * native title tooltips stay as the slow fallback */
  const [hot, setHot] = useState<{ it: number; node: string } | null>(
    null,
  )
  const hotKey = hot ? `${hot.it}|${hot.node}` : null
  const hotMs = hotKey ? heat.get(hotKey) : undefined
  const hotErr = hotKey ? heatErr.has(hotKey) : false

  /* KPI strip — the headline numbers a dashboard leads with */
  const errIters = iters.filter((s) => statusTone(s.status) === "err").length
  const meanScore =
    scVals.length > 0
      ? scVals.reduce((a, b) => a + b, 0) / scVals.length
      : null
  const meanLat =
    iters.length > 0
      ? iters.reduce((a, s) => a + (s.latencyMs ?? 0), 0) / iters.length
      : null

  return (
    <div className="flex h-full min-h-0 flex-col">
      {runs && onRun && runs.length > 1 && (
        <div className="flex items-center border-b border-border/60 px-3 py-1.5">
          <span className="text-micro text-muted-foreground/70">
            campaign
          </span>
          <RunPicker runs={runs} runId={runId} onRun={onRun} />
        </div>
      )}
      {/* charts — a small dashboard: KPI strip, hero trajectory,
          latency + distribution side-by-side, heatmap below */}
      <ResizablePanelGroup orientation="horizontal" className="min-h-0 flex-1">
      <ResizablePanel defaultSize="66%" minSize="30%">
      <ScrollArea className="h-full min-w-0">
        <div className="space-y-2 p-2">
          {iters.length > 0 && (
            <div className="grid grid-cols-4 divide-x divide-border/60 rounded-md border border-border/60">
              {[
                ["iterations", `${iters.length}`],
                ["failed", `${errIters}`],
                [scores[0]?.name ?? "score", scVals.length > 0 ? `${scMin}` : "—"],
                ["mean latency", meanLat == null ? "—" : fmtMs(meanLat)],
              ].map(([k, v]) => (
                <div key={k} className="px-2.5 py-1.5">
                  <div className="text-[0.55rem] uppercase tracking-wide text-muted-foreground/70">
                    {k}
                  </div>
                  <div className="mt-0.5 font-mono text-sm leading-none">
                    {v}
                  </div>
                </div>
              ))}
            </div>
          )}
          {scores.length > 0 && (
            <ChartPanel
              title={`${scores[0].name} per iteration`}
              stat={`best ${scMin} · mean ${meanScore?.toFixed(2)} · worst ${scMax}`}
            >
              <ScoreChart
                data={scores.map((s) => {
                  const it = iters.find((sp) => sp.seq === s.i)
                  const lines: [string, string][] = []
                  if (it) {
                    if (it.status)
                      lines.push(["status", it.status])
                    if (it.latencyMs != null)
                      lines.push(["latency", fmtMs(it.latencyMs)])
                    const inp = it.input as
                      | Record<string, unknown>
                      | undefined
                    if (inp && typeof inp === "object")
                      for (const [k, v] of Object.entries(inp)) {
                        const sv = String(v)
                        lines.push([
                          k.split(".").pop() ?? k,
                          sv.length > 42 ? `${sv.slice(0, 42)}…` : sv,
                        ])
                      }
                  }
                  return { i: s.i, value: s.value, lines }
                })}
              />
            </ChartPanel>
          )}
          <div className="grid grid-cols-1 gap-2 lg:grid-cols-2">
            {iters.length > 0 && (
              <ChartPanel title="iteration latency" stat={`mean ${fmtMs(meanLat ?? undefined)}`}>
                <LatencyChart
                  data={iters.map((s) => ({
                    label: `it${s.seq}`,
                    ms: s.latencyMs ?? 0,
                  }))}
                />
              </ChartPanel>
            )}
            {/* score distribution — the binding-affinity histogram
                idiom from the docking/protein-design tools: where the
                candidates land on the fitness axis */}
            {scores.length > 0 && (
              <ChartPanel
                title={`${scores[0].name} distribution`}
                stat={`n=${scVals.length}`}
              >
                <Histogram values={scVals} />
              </ChartPanel>
            )}
          </div>
          {/* node × iteration latency — the ProLIF-barcode idiom: a
              matrix where cell intensity is that call's time in that
              run; a red cell is a failed call */}
          {iters.length > 0 && nodeNames.length > 0 && (
            <ChartPanel
              title="node × iteration · latency"
              stat={`peak ${fmtMs(heatMax)}`}
            >
              <div className="space-y-1">
                {/* legend — continuous muted→primary ramp; failed
                    calls wear diagonal destructive stripes so they
                    read even in the dark themes where red-on-red
                    would flatten out */}
                <div className="flex items-center gap-2 text-[0.6rem] text-muted-foreground">
                  <span>0</span>
                  <div
                    className="h-1.5 w-20 rounded-full"
                    style={{
                      background:
                        "linear-gradient(90deg, var(--muted), var(--primary))",
                    }}
                  />
                  <span>{fmtMs(heatMax)}</span>
                  {/* live readout — the exact call under the cursor,
                      so the value doesn't wait on a native tooltip */}
                  <span className="ml-3 min-w-0 flex-1 truncate font-mono text-foreground/80">
                    {hot
                      ? `${hot.node} @ it[${hot.it}] — ${
                          hotErr
                            ? `failed${hotMs != null ? ` · ${fmtMs(hotMs)}` : ""}`
                            : hotMs == null
                              ? "no call"
                              : fmtMs(hotMs)
                        }`
                      : "hover a cell"}
                  </span>
                  <span className="flex items-center gap-1.5">
                    <span
                      className="inline-block h-2 w-2 rounded-[1px]"
                      style={{
                        background:
                          "repeating-linear-gradient(45deg, var(--destructive) 0 2px, color-mix(in oklab, var(--destructive) 30%, transparent) 2px 5px)",
                      }}
                    />
                    failed
                  </span>
                  <span className="flex items-center gap-1.5">
                    <span className="inline-block h-2 w-2 rounded-[1px] border border-dashed border-border" />
                    no call
                  </span>
                </div>
                <div
                  className="space-y-0.5"
                  onMouseLeave={() => setHot(null)}
                >
                <div className="flex gap-0.5">
                  <span className="w-10 shrink-0" />
                  {nodeNames.map((n) => (
                    <span
                      key={n}
                      className={cn(
                        "min-w-0 flex-1 truncate text-center text-[0.55rem] leading-tight text-muted-foreground/70 transition-colors",
                        hot?.node === n && "font-medium text-foreground",
                      )}
                      title={n}
                    >
                      {n}
                    </span>
                  ))}
                </div>
                {iters.map((it) => (
                  <div key={it.id} className="flex items-center gap-0.5">
                    <span
                      className={cn(
                        "w-10 shrink-0 font-mono text-[0.6rem] text-muted-foreground transition-colors",
                        hot?.it === it.seq && "font-medium text-foreground",
                      )}
                    >
                      it[{it.seq}]
                    </span>
                    {nodeNames.map((name) => {
                      const k = `${it.seq}|${name}`
                      const ms = heat.get(k)
                      const failed = heatErr.has(k)
                      const isHot = hotKey === k
                      return (
                        <div
                          key={name}
                          onMouseEnter={() =>
                            setHot({ it: it.seq ?? 0, node: name })
                          }
                          className={cn(
                            "h-4 min-w-0 flex-1 rounded-[2px] transition-all",
                            ms == null &&
                              !failed &&
                              "border border-dashed border-border/60",
                            isHot && "ring-1 ring-foreground/60",
                            hot != null && !isHot && "opacity-60",
                          )}
                          style={{
                            background: failed
                              ? "repeating-linear-gradient(45deg, var(--destructive) 0 3px, color-mix(in oklab, var(--destructive) 30%, transparent) 3px 7px)"
                              : ms == null
                                ? "transparent"
                                : `color-mix(in oklab, var(--primary) ${Math.round(15 + 85 * (ms / heatMax))}%, var(--muted))`,
                          }}
                          title={`${name} @ it[${it.seq}] — ${ms == null ? "no call" : failed ? `failed · ${fmtMs(ms)}` : fmtMs(ms)}`}
                        />
                      )
                    })}
                  </div>
                ))}
                </div>
              </div>
            </ChartPanel>
          )}
          {scores.length === 0 && iters.length === 0 && (
            <div className="py-6 text-center text-micro text-muted-foreground">
              nothing to chart yet
            </div>
          )}
        </div>
      </ScrollArea>
      </ResizablePanel>
      <ResizableHandle withHandle />
      {/* DAG — the right pane, React Flow like the runbook; wide
          enough for the 190px node cards to fit inside fitView */}
      <ResizablePanel defaultSize="34%" minSize="18%">
      <div className="flex h-full flex-col">
        <div className="border-b border-border/60 px-2 py-1 text-[0.6rem] uppercase tracking-wide text-muted-foreground/70">
          body graph · {dag.nodes.length} nodes ·{" "}
          {dag.nodes.reduce((a, n) => a + n.runs, 0)} executions
        </div>
        <div className="min-h-0 flex-1">
          {dag.nodes.length === 0 ? (
            <div className="flex h-full items-center justify-center text-micro text-muted-foreground">
              no node calls in this trace
            </div>
          ) : (
            <ReactFlow
              colorMode={mode}
              nodes={rfNodes}
              edges={rfEdges}
              nodeTypes={traceDagTypes}
              onNodeMouseEnter={(_, n) => setHoverNode(n.id)}
              onNodeMouseLeave={() => setHoverNode(null)}
              fitView
              fitViewOptions={{ padding: 0.2 }}
              nodesDraggable={false}
              nodesConnectable={false}
              elementsSelectable={false}
              zoomOnScroll
              panOnDrag
              proOptions={{ hideAttribution: true }}
            />
          )}
        </div>
      </div>
      </ResizablePanel>
      </ResizablePanelGroup>
    </div>
  )
}
