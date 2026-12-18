/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/** .tracebook / .minitrace model — one parser for both files
 * (a minitrace IS a single-section tracebook). Forward tolerance is
 * the contract: unknown `t` lines and unknown fields are skipped, a
 * truncated final line (crash mid-append) is dropped silently —
 * backend: app/orchestrator/tbk.py. */

export type TbkLine = Record<string, unknown> & { t: string }

export type SpanKind =
  | "loop" | "iteration" | "node_call" | "tool_call"
  | "agent_call" | "gate" | "decide" | string

export interface Span {
  id: string
  /** span ids repeat across campaigns in one file (sp_sweep[3] exists
   *  in every run) — identity is run_id + id */
  runId?: string
  parent: string
  kind: SpanKind
  name: string
  seq?: number
  scope?: string
  status?: string
  level?: string
  started?: string
  latencyMs?: number
  statusMessage?: string
  input?: unknown
  output?: unknown
  attrs?: Record<string, unknown>
  model?: string
  usage?: { in?: number; out?: number }
  cost?: number
  raw: TbkLine
  children: Span[]
}

export interface Section {
  runId: string
  nodeId?: string
  runbook?: string
  bodySha?: string
  agent?: string
  prompt?: string
  seed?: number
  meta?: Record<string, unknown>
  opened?: string
}

export interface TraceItem {
  i: number
  runId?: string
  status?: string
  scope?: string
  binds?: unknown
  outs?: unknown
  error?: string
  raw: TbkLine
}

export interface TraceEvent {
  span?: string
  kind?: string
  ts?: string
  raw: TbkLine
}

export interface TraceScore {
  span?: string
  runId?: string
  name?: string
  value?: unknown
  source?: string
  raw: TbkLine
}

export interface TraceDoc {
  format?: string
  created?: string
  sections: Section[]
  /** every span line in file order — completion order, not seq order */
  spans: Span[]
  /** roots (parent === ""), in file order */
  roots: Span[]
  items: TraceItem[]
  events: TraceEvent[]
  scores: TraceScore[]
  closes: { runId?: string; status?: string; raw: TbkLine }[]
  /** lines we couldn't classify — kept for the log view */
  dropped: number
}

const str = (v: unknown): string | undefined =>
  typeof v === "string" && v ? v : undefined
const num = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined

export function parseTrace(text: string | string[]): TraceDoc {
  const doc: TraceDoc = {
    sections: [], spans: [], roots: [], items: [],
    events: [], scores: [], closes: [], dropped: 0,
  }
  const byId = new Map<string, Span>()
  // dedup — index and detail journal the same span/section/item ids;
  // first file wins, later copies are the same record re-emitted
  const seenSection = new Set<string>()
  const seenItem = new Set<string>()
  const seenClose = new Set<string>()
  const lines = Array.isArray(text) ? text : [text]
  for (const ln of lines.flatMap((t) => t.split("\n"))) {
    const s = ln.trim()
    if (!s) continue
    let rec: TbkLine
    try {
      rec = JSON.parse(s) as TbkLine
    } catch {
      doc.dropped++ // truncated tail or foreign line — never fatal
      continue
    }
    if (!rec || typeof rec.t !== "string") {
      doc.dropped++
      continue
    }
    switch (rec.t) {
      case "header":
        doc.format ??= str(rec.format)
        doc.created ??= str(rec.created)
        break
      case "section": {
        const rid = str(rec.run_id) ?? ""
        if (seenSection.has(rid)) break
        seenSection.add(rid)
        doc.sections.push({
          runId: rid,
          nodeId: str(rec.node_id),
          runbook: str(rec.runbook),
          bodySha: str(rec.body_sha),
          agent: str(rec.agent),
          prompt: str(rec.prompt),
          seed: num(rec.seed),
          meta: (rec.meta ?? undefined) as Record<string, unknown>,
          opened: str(rec.opened),
        })
        break
      }
      case "span": {
        const id = str(rec.span) ?? `sp_${doc.spans.length}`
        const rid = str(rec.run_id)
        const key = `${rid ?? ""}|${id}`
        if (byId.has(key)) break
        const sp: Span = {
          id,
          runId: rid,
          parent: str(rec.parent) ?? "",
          kind: str(rec.kind) ?? "span",
          name: str(rec.name) ?? id,
          seq: num(rec.seq),
          scope: str(rec.scope),
          status: str(rec.status),
          level: str(rec.level),
          started: str(rec.started),
          latencyMs: num(rec.latency_ms),
          statusMessage: str(rec.status_message),
          input: rec.input,
          output: rec.output,
          attrs: (rec.attrs ?? undefined) as Record<string, unknown>,
          model: str(rec.model),
          usage: (rec.usage ?? undefined) as Span["usage"],
          cost: num(rec.cost),
          raw: rec,
          children: [],
        }
        doc.spans.push(sp)
        byId.set(key, sp)
        break
      }
      case "event":
        doc.events.push({
          span: str(rec.span), kind: str(rec.kind),
          ts: str(rec.ts), raw: rec,
        })
        break
      case "score":
        doc.scores.push({
          span: str(rec.span), runId: str(rec.run_id),
          name: str(rec.name),
          value: rec.value, source: str(rec.source), raw: rec,
        })
        break
      case "item": {
        const i = num(rec.i) ?? doc.items.length
        const rid = str(rec.run_id) ?? ""
        // dedupe per run — `i` repeats every campaign that appends
        // to the same file; keying on i alone dropped run 2's ledger
        const ikey = `${rid}|${i}`
        if (seenItem.has(ikey)) break
        seenItem.add(ikey)
        doc.items.push({
          i, runId: rid || undefined,
          status: str(rec.status),
          scope: str(rec.scope),
          binds: rec.binds,
          outs: rec.outs,
          error: str(rec.error),
          raw: rec,
        })
        break
      }
      case "close": {
        const rid = str(rec.run_id) ?? `close_${doc.closes.length}`
        if (seenClose.has(rid)) break
        seenClose.add(rid)
        doc.closes.push({
          runId: rid, status: str(rec.status), raw: rec,
        })
        break
      }
      default:
        doc.dropped++ // unknown line type — skip, keep parsing
    }
  }
  // parent links in a second pass — spans land in the file in
  // completion order, so a child (proposal, node_call, select) is
  // routinely written BEFORE its iteration/loop parent. Attaching
  // after the fact keeps the tree honest regardless of emit order.
  for (const sp of doc.spans) {
    const pkey = `${sp.runId ?? ""}|${sp.parent}`
    if (sp.parent && byId.has(pkey)) {
      byId.get(pkey)!.children.push(sp)
    } else {
      doc.roots.push(sp)
    }
  }
  return doc
}

/** Span status → a coarse bucket for coloring: ok family greens,
 * failures red, in-flight amber (a span with no status landed while
 * the file was still appending — the interrupted state). */
export const TONE_DOT = {
  ok: "bg-emerald-500",
  err: "bg-destructive",
  run: "bg-blue-400 animate-pulse",
  muted: "bg-muted-foreground/40",
} as const

export function statusTone(s?: string): "ok" | "err" | "run" | "muted" {
  if (!s) return "muted"
  if (s === "failed" || s === "error" || s === "cancelled") return "err"
  if (s === "skipped") return "muted"
  if (s === "running" || s === "queued") return "run"
  return "ok"
}

export interface DagNode {
  name: string
  runs: number
  ok: number
  err: number
  totalMs: number
  depth: number
}
export interface DagEdge {
  from: string
  to: string
}

/** The body DAG, aggregated over every iteration (Langfuse's
 *  "Aggregated" graph — except we don't infer structure from timing,
 *  we read it from provenance: an input artifact sha that matches a
 *  sibling node_call's output sha in the same scope = a real edge). */
export function bodyDag(doc: TraceDoc): { nodes: DagNode[]; edges: DagEdge[] } {
  const calls = doc.spans.filter((s) => s.kind === "node_call")
  const nodes = new Map<string, DagNode>()
  const byScope = new Map<string, Span[]>()
  for (const s of calls) {
    const n = nodes.get(s.name) ?? {
      name: s.name, runs: 0, ok: 0, err: 0, totalMs: 0, depth: 0,
    }
    n.runs++
    const tone = statusTone(s.status)
    if (tone === "ok") n.ok++
    if (tone === "err") n.err++
    n.totalMs += s.latencyMs ?? 0
    nodes.set(s.name, n)
    const sc = s.scope ?? ""
    if (!byScope.has(sc)) byScope.set(sc, [])
    byScope.get(sc)!.push(s)
  }
  const edgeMap = new Map<string, DagEdge>()
  for (const spans of byScope.values()) {
    const prod = new Map<string, Span>()
    for (const s of spans) {
      const out = s.output as Record<string, { sha?: string }> | undefined
      if (out)
        for (const v of Object.values(out))
          if (v?.sha) prod.set(v.sha, s)
    }
    for (const s of spans) {
      const inp = s.input as Record<string, { sha?: string }> | undefined
      if (!inp) continue
      for (const v of Object.values(inp)) {
        const p = v?.sha ? prod.get(v.sha) : undefined
        if (p && p !== s)
          edgeMap.set(`${p.name}→${s.name}`, { from: p.name, to: s.name })
      }
    }
  }
  const depth = (name: string, seen = new Set<string>()): number => {
    if (seen.has(name)) return 0
    seen.add(name)
    const ins = [...edgeMap.values()].filter((e) => e.to === name)
    return ins.length
      ? 1 + Math.max(...ins.map((e) => depth(e.from, seen)))
      : 0
  }
  for (const n of nodes.values()) n.depth = depth(n.name)
  return { nodes: [...nodes.values()], edges: [...edgeMap.values()] }
}

/** A feed entry — spans and events interleaved chronologically, the
 *  transcript order the user reads ("text → tool call → result →
 *  decide → next call"). Timestamps are ISO strings; lexicographic
 *  order is right for same-format stamps, file order breaks ties. */
export type FeedItem =
  | { t: "span"; span: Span; ts: string }
  | { t: "event"; event: TraceEvent; ts: string }

/** A doc narrowed to one campaign run — .tracebook files are
 *  append-only, so a second run shares the file and every index
 *  (items, scores, closes) collides across runs unless scoped.
 *  Records written before run_id existed attribute to the FIRST
 *  section — single-run files are the only producers of those. */
export function docForRun(doc: TraceDoc, runId?: string): TraceDoc {
  const rid = runId ?? doc.sections[doc.sections.length - 1]?.runId
  if (!rid) return doc
  const first = doc.sections[0]?.runId
  const legacy = (r?: string) => (r ?? first) === rid
  return {
    ...doc,
    sections: doc.sections.filter((s) => s.runId === rid),
    spans: doc.spans.filter((s) => s.runId === rid),
    roots: doc.roots.filter((s) => s.runId === rid),
    items: doc.items.filter((it) => legacy(it.runId)),
    scores: doc.scores.filter((sc) => legacy(sc.runId)),
    closes: doc.closes.filter((c) => c.runId === rid),
    /* span ids repeat across runs — an event's span ref can't be
     * attributed, so events stay whole-file (they're log-only) */
  }
}

export function feedItems(doc: TraceDoc, spans?: Span[]): FeedItem[] {
  const items: FeedItem[] = []
  /* a span's sort key is the LATEST `started` in its subtree — a
   * parent is the verdict over the work it covers, so it renders
   * after it (the iteration card trails its node calls, the campaign
   * card trails the run). Also fixes the earlier split-feed bug where
   * node calls stamped a beat before the iteration span's own start
   * and appeared above it */
  const eff = (s: Span): string => {
    let t = s.started ?? ""
    for (const c of s.children) {
      const ct = eff(c)
      if (ct && (!t || ct > t)) t = ct
    }
    return t
  }
  for (const s of spans ?? doc.spans)
    items.push({ t: "span", span: s, ts: eff(s) })
  for (const e of doc.events)
    items.push({ t: "event", event: e, ts: e.ts ?? "" })
  return items.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0))
}

/** The text an agent generated — output.text/reason/message, or a
 *  dedicated text span. Rendered as a chat bubble in the feed. */
export function agentText(sp: Span): string | null {
  if (sp.kind !== "agent_call") return null
  const o = sp.output
  if (o && typeof o === "object" && !Array.isArray(o)) {
    const r = o as Record<string, unknown>
    for (const k of ["text", "reason", "message", "content"]) {
      const v = r[k]
      if (typeof v === "string" && v.trim()) return v
    }
  }
  if (typeof o === "string" && o.trim()) return o
  return null
}

/** score records resolved onto their iteration's seq — chart input. */
export function iterScores(
  doc: TraceDoc,
): { i: number; name: string; value: number }[] {
  const seqOf = new Map(
    doc.spans.filter((s) => s.seq != null).map((s) => [s.id, s.seq!]),
  )
  const out: { i: number; name: string; value: number }[] = []
  const covered = new Set<string>()
  for (const s of doc.scores) {
    const v = typeof s.value === "number" ? s.value : Number(s.value)
    if (!Number.isFinite(v)) continue
    const m = /\[(\d+)\]/.exec(s.span ?? "")
    const i = seqOf.get(s.span ?? "") ?? (m ? Number(m[1]) : 0)
    if (s.span) covered.add(s.span)
    out.push({ i, name: s.name ?? "score", value: v })
  }
  /* legacy files carry scores only on the iteration span's
   * attrs.scores (score records predate run_id) — derive the same
   * series for spans no record covered */
  for (const sp of doc.spans) {
    if (sp.kind !== "iteration" || covered.has(sp.id)) continue
    const a = sp.attrs?.scores
    if (!a || typeof a !== "object" || Array.isArray(a)) continue
    for (const [name, raw] of Object.entries(
      a as Record<string, unknown>)) {
      const v = Number(raw)
      if (Number.isFinite(v))
        out.push({ i: sp.seq ?? 0, name, value: v })
    }
  }
  return out.sort((a, b) => a.i - b.i)
}

/** stable identity for selection/maps — run_id + span id. */
export function spanKey(sp: Span): string {
  return `${sp.runId ?? ""}|${sp.id}`
}

/** DOM id for a span's card — run-scoped so two campaigns' it[3]
 *  cards don't collide. */
export function spanElId(sp: Span): string {
  return `span-${sp.runId ?? ""}-${sp.id}`.replace(/[^\w-]/g, "_")
}

export function fmtMs(ms?: number): string {
  if (ms == null) return ""
  if (ms < 1000) return `${ms}ms`
  const s = ms / 1000
  if (s < 60) return `${s.toFixed(1)}s`
  return `${Math.floor(s / 60)}m${Math.round(s % 60)}s`
}

export function fmtTok(u?: { in?: number; out?: number }): string {
  if (!u) return ""
  const t = (u.in ?? 0) + (u.out ?? 0)
  return t ? `${t.toLocaleString()}tok` : ""
}

/** "2026-11-17T00:26:21.240" → "00:26:21" — the wall-clock moment a
 *  span started, shown beside its duration in the feed. */
export function fmtTime(iso?: string): string {
  if (!iso) return ""
  const m = /T(\d{2}:\d{2}:\d{2})/.exec(iso)
  if (m) return m[1]
  const t = Date.parse(iso)
  if (Number.isNaN(t)) return ""
  return new Date(t).toLocaleTimeString("en-GB", { hour12: false })
}
