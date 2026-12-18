/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* The Gate blueprint's designed body — a human checkpoint. Same
 * labeled-row language as Loop / Notebook / Router: a 48px label
 * column, 20px chip fields, 9px uppercase captions, and a Tabs strip
 * (like the Router's) so the card stays compact.
 *
 * Params (all live on node.params):
 *   message    — what the reviewer sees in the approval notification
 *   timeout    — minutes before expiry; 0 = wait forever
 *   on_timeout — "abort" fails the run; "continue" lets the gate pass
 *   rules      — auto-rules over upstream outputs, evaluated BEFORE the
 *                human wait; rules_mode all|any combines them,
 *                when_true / when_false = approve | reject | ask
 */

import { useEffect, useState } from "react"
import { Check, Plus, X } from "lucide-react"
import { api } from "@/lib/api"
import type { OrchNodeOutput } from "@/lib/api"
import { useWorkbench } from "@/lib/workbench"
import { Button } from "@/components/ui/button"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { nodeDef } from "../model/registry"
import type { PortSpec } from "../model/types"
import { useCanvas } from "../store"
import { cn } from "@/lib/utils"

const chipCls =
  "nodrag h-5 rounded-md border border-border/60 bg-muted/40 px-1.5 text-[10px] outline-none focus:border-primary/60"

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex h-6 items-center gap-1.5 px-2">
      <span className="w-12 shrink-0 truncate text-[10px] text-muted-foreground">
        {label}
      </span>
      {children}
    </div>
  )
}

type Action = "approve" | "reject" | "ask"
export type GateRule = { node: string; path: string; op: string; value: string }

export const GATE_DEFAULTS = {
  message: "",
  timeout: 0,
  on_timeout: "abort",
  /* auto-rules — evaluated over upstream outputs BEFORE the human
   * wait. decisive → resolves instantly (audit: by='auto' + trace);
   * 'ask' or an unresolvable rule → the human path, unchanged */
  rules: [] as GateRule[],
  rules_mode: "all" as "all" | "any",
  when_true: "approve" as Action,
  when_false: "ask" as Action,
}

const OPS: [string, string][] = [
  ["is", "is"],
  ["is_not", "is not"],
  ["lt", "<"],
  ["le", "≤"],
  ["gt", ">"],
  ["ge", "≥"],
  ["contains", "contains"],
  ["exists", "exists"],
  ["missing", "missing"],
  ["non_empty", "non-empty"],
  ["finite", "finite"],
  ["in_range", "in range"],
  ["unique", "unique rows"],
]

const ACTIONS: [Action, string][] = [
  ["approve", "auto-approve"],
  ["reject", "auto-reject"],
  ["ask", "ask a human"],
]

/* leaf paths of a JSON value — the field suggestions. Capped so a
 * big table output can't flood the datalist */
function leafPaths(v: unknown, prefix = "", depth = 0, out: [string, unknown][] = []) {
  if (out.length >= 60) return out
  if (v && typeof v === "object" && !Array.isArray(v) && depth < 4) {
    for (const [k, x] of Object.entries(v as Record<string, unknown>))
      leafPaths(x, prefix ? `${prefix}.${k}` : k, depth + 1, out)
  } else if (prefix) {
    out.push([prefix, v])
  }
  return out
}

/* the source node's real output — turns "type the JSON path blind"
 * into "pick a field". `port` narrows to one out-port when the node
 * has several. A solo gate cast resumes from an EARLIER run, so when
 * the current run has no output for the node we scan the file's runs
 * newest-first (same as the notebook node view). */
function useFieldHints(tabId: string, nodeId: string, port: string) {
  const runId = useCanvas((s) => s.docs[tabId]?.run?.id)
  const [hints, setHints] = useState<[string, unknown][]>([])
  useEffect(() => {
    if (!nodeId) {
      setHints([])
      return
    }
    let live = true
    const pick = (outs: OrchNodeOutput[]) => {
      const o = outs.find((x) => !port || x.port === port) ?? outs[0]
      return o && o.value !== undefined ? leafPaths(o.value) : []
    }
    ;(async () => {
      if (runId) {
        const r = await api.orchNodeOutputs(runId, nodeId).catch(() => null)
        const h = r ? pick(r.outputs) : []
        if (!live) return
        if (h.length) {
          setHints(h)
          return
        }
      }
      const tab = useWorkbench.getState().getTab(tabId)
      if (!tab?.ws || !tab.path) {
        if (live) setHints([])
        return
      }
      const { runs } = await api
        .orchRunsFor(tab.ws, tab.path, 10)
        .catch(() => ({ runs: [] }))
      for (const r of runs) {
        if (r.id === runId) continue
        const res = await api
          .orchNodeOutputs(r.id, nodeId)
          .catch(() => null)
        const h = res ? pick(res.outputs) : []
        if (h.length) {
          if (live) setHints(h)
          return
        }
      }
      if (live) setHints([])
    })()
    return () => {
      live = false
    }
  }, [tabId, runId, nodeId, port])
  return hints
}

function FieldHints({ id, hints }: { id: string; hints: [string, unknown][] }) {
  return (
    <datalist id={id}>
      {hints.map(([path, val]) => (
        <option key={path} value={path}>
          {val === undefined
            ? path
            : `${path} = ${String(JSON.stringify(val)).slice(0, 30)}`}
        </option>
      ))}
    </datalist>
  )
}

export type CanvasNode = {
  id: string
  ref: string
  label?: string
  out?: PortSpec[]
}

/* one rule = node · port · field · comparison · threshold. The field
 * box suggests the real keys of the source's last output, and the path
 * forms `HBA`, `<port name>.HBA` and `<port id>.HBA` all mean the same
 * thing (the backend accepts either) */
export function RuleRow({
  rule: r,
  index: i,
  tabId,
  canvasNodes,
  taggable,
  wiredFrom,
  setRule,
  onRemove,
}: {
  rule: GateRule
  index: number
  tabId: string
  canvasNodes: CanvasNode[] | undefined
  taggable: { id: string; title: string }[]
  wiredFrom: string | undefined
  setRule: (i: number, patch: Partial<GateRule>) => void
  onRemove: () => void
}) {
  const srcId = r.node || wiredFrom || ""
  const src = canvasNodes?.find((n) => n.id === srcId)
  /* the node's own ports win (script/custom nodes aren't in the
   * registry); the registry def is the fallback for stock nodes */
  const outs: PortSpec[] = src?.out?.length
    ? src.out
    : (nodeDef(src?.ref ?? "")?.out ?? [])
  const segs = (r.path || "").split(".").filter(Boolean)
  const named = outs.find((o) => o.id === segs[0] || o.name === segs[0])
  const port = named ? named.id : outs.length === 1 ? outs[0].id : ""
  const field = named ? segs.slice(1).join(".") : segs.join(".")
  const needsValue =
    !["exists", "missing", "non_empty", "finite", "unique"].includes(
      r.op
    )
  const runHints = useFieldHints(tabId, srcId, port)
  /* fallback before the node has ever run: the pack may declare its
   * output keys on the port spec (`fields`) — real runtime values
   * win once an artifact exists */
  const declared: [string, unknown][] = (
    outs.find((o) => o.id === port)?.fields ?? []
  ).map((f) => [f, undefined])
  const hints = runHints.length ? runHints : declared
  const listId = `gate-fields-${srcId}-${i}`
  const label = (o: PortSpec) => o.name || o.id
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-1">
        <select
          className={cn(
            `${chipCls} min-w-0 flex-1 cursor-pointer bg-background`,
            !srcId && "text-muted-foreground"
          )}
          value={r.node}
          title="the upstream node whose output this rule reads"
          onChange={(e) => setRule(i, { node: e.target.value, path: "" })}
        >
          <option value="">
            {wiredFrom
              ? `⚡ ${
                  taggable.find((n) => n.id === wiredFrom)?.title ?? wiredFrom
                } (wired in)`
              : "← node"}
          </option>
          {taggable.map((n) => (
            <option key={n.id} value={n.id}>
              {n.title}
            </option>
          ))}
          {r.node && !taggable.some((n) => n.id === r.node) && (
            <option value={r.node}>{r.node} (gone)</option>
          )}
        </select>
        {outs.length > 1 && (
          <select
            className={cn(
              `${chipCls} w-20 shrink-0 cursor-pointer bg-background`,
              !port && "text-muted-foreground"
            )}
            value={port}
            title="which output to read"
            onChange={(e) =>
              setRule(i, {
                path: [e.target.value, field].filter(Boolean).join("."),
              })
            }
          >
            <option value="">output</option>
            {outs.map((o) => (
              <option key={o.id} value={o.id}>
                {label(o)}
              </option>
            ))}
          </select>
        )}
        <button
          className="nodrag shrink-0 rounded p-0.5 text-muted-foreground/60 transition-colors hover:bg-accent hover:text-foreground"
          title="remove rule"
          onClick={onRemove}
        >
          <X className="h-3 w-3" />
        </button>
      </div>
      <div className="flex items-center gap-1">
        <input
          key={`${srcId}:${field}`}
          list={listId}
          className={`${chipCls} min-w-0 flex-1 font-mono`}
          defaultValue={field}
          placeholder={hints.length ? "pick a field…" : "field (e.g. HBA)"}
          title={
            hints.length
              ? "pick a field from the last output, or type a nested key like metrics.score"
              : "a key inside the output, e.g. HBA or metrics.score — run the source node once and its fields appear here"
          }
          onBlur={(e) =>
            setRule(i, {
              path: [port, e.target.value.trim()].filter(Boolean).join("."),
            })
          }
          onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
        />
        <FieldHints id={listId} hints={hints} />
        <select
          className={`${chipCls} w-16 shrink-0 cursor-pointer bg-background`}
          value={r.op}
          onChange={(e) => setRule(i, { op: e.target.value })}
        >
          {OPS.map(([v, l]) => (
            <option key={v} value={v}>
              {l}
            </option>
          ))}
        </select>
        {needsValue && (
          <input
            className={`${chipCls} w-14 shrink-0 font-mono`}
            defaultValue={r.value}
            placeholder={r.op === "in_range" ? "lo,hi" : "0.5"}
            title={
              r.op === "in_range"
                ? "inclusive bounds, e.g. 0.5,3 — an empty side is unbounded"
                : "the threshold to compare against"
            }
            onBlur={(e) => setRule(i, { value: e.target.value })}
            onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
          />
        )}
      </div>
      {srcId && !field && runHints.length === 0 && (
        <div className="text-[9px] leading-tight text-muted-foreground/60">
          {declared.length
            ? "listed fields are declared, not verified — run once for real values"
            : `run ${src?.label ?? srcId} once — its output fields will fill
               this list (or type a key manually)`}
        </div>
      )}
    </div>
  )
}

export function GateFields({
  tabId,
  nodeId,
  params,
}: {
  tabId: string
  nodeId: string
  params: Record<string, unknown>
}) {
  const apply = useCanvas((s) => s.apply)
  /* the pending review — live only while THIS node's run row waits.
   * The run controller polls the aggregate into doc.run.nodes, so the
   * card surface tracks the durable gate_requests row one poll behind */
  const waiting = useCanvas(
    (s) => s.docs[tabId]?.run?.nodes?.[nodeId] === "waiting"
  )
  const runId = useCanvas((s) => s.docs[tabId]?.run?.id)
  const p = { ...GATE_DEFAULTS, ...params }
  const set = (k: string, v: unknown) =>
    apply(tabId, [{ op: "set_param", id: nodeId, key: k, value: v }])
  const rules = (Array.isArray(p.rules) ? p.rules : []) as GateRule[]
  const setRules = (v: GateRule[]) => set("rules", v)
  const setRule = (i: number, patch: Partial<GateRule>) =>
    setRules(rules.map((x, j) => (j === i ? { ...x, ...patch } : x)))

  /* rule sources — any sibling canvas node (the implicit-dep pass
   * makes them real deps, so they finish before the gate evaluates) */
  const canvasNodes = useCanvas((s) => s.docs[tabId]?.model.nodes)
  const taggable = (canvasNodes ?? [])
    .filter((n) => n.id !== nodeId)
    .map((n) => ({
      id: n.id,
      title: n.label ?? nodeDef(n.ref)?.title ?? n.ref,
    }))
  /* the node wired into `in` — a rule with no node reads this one
   * (the compiler resolves the same default) */
  const edges = useCanvas((s) => s.docs[tabId]?.model.edges)
  const wiredFrom = (edges ?? [])
    .find((e) => e.to === `${nodeId}.in`)
    ?.from.split(".")[0]
  const noTimeout = Number(p.timeout) === 0

  return (
    <div className="relative flex flex-col py-0.5">
      {waiting && runId && <GateReview runId={runId} nodeId={nodeId} />}

      <div className="px-2 pb-0.5 pt-1">
        <Tabs defaultValue="review" className="gap-1">
          <TabsList className="nodrag h-6 w-full">
            <TabsTrigger value="review" className="h-5 px-2 text-[10px]">
              Review
            </TabsTrigger>
            <TabsTrigger value="rules" className="h-5 px-2 text-[10px]">
              Auto rules{rules.length > 0 && ` · ${rules.length}`}
            </TabsTrigger>
          </TabsList>

          {/* ── review — what the human sees + when it expires ── */}
          <TabsContent value="review" className="flex flex-col pt-1">
            <div className="pb-0.5 text-[9px] font-medium uppercase tracking-wide text-muted-foreground/70">
              Approval message
            </div>
            <textarea
              className={`${chipCls} w-full resize-y py-0.5 leading-4`}
              rows={3}
              placeholder="Review before the docking batch launches — 1,204 compounds scored, est. 6h"
              defaultValue={String(p.message)}
              onBlur={(e) => set("message", e.target.value)}
            />
          </TabsContent>

          {/* ── auto rules — if/else over upstream outputs ── */}
          <TabsContent value="rules" className="flex flex-col gap-1 pt-1">
            {rules.length > 1 && (
              <div className="flex items-center gap-1.5">
                <span className="text-[10px] text-muted-foreground">match</span>
                <select
                  className={`${chipCls} cursor-pointer bg-background`}
                  value={String(p.rules_mode)}
                  title="all = every rule must pass; any = one passing rule is enough"
                  onChange={(e) => set("rules_mode", e.target.value)}
                >
                  <option value="all">all rules</option>
                  <option value="any">any rule</option>
                </select>
              </div>
            )}

            {rules.map((r, i) => (
              <RuleRow
                key={i}
                rule={r}
                index={i}
                tabId={tabId}
                canvasNodes={canvasNodes as CanvasNode[] | undefined}
                taggable={taggable}
                wiredFrom={wiredFrom}
                setRule={setRule}
                onRemove={() => setRules(rules.filter((_, j) => j !== i))}
              />
            ))}

            <button
              className="nodrag flex h-5 items-center gap-1 self-start rounded-md border border-dashed border-border/60 px-1.5 text-[10px] text-muted-foreground transition-colors hover:border-primary/50 hover:text-foreground"
              onClick={() =>
                setRules([...rules, { node: "", path: "", op: "is", value: "" }])
              }
            >
              <Plus className="h-3 w-3" />
              add rule
            </button>
            {rules.length === 0 && (
              <div className="text-[9px] text-muted-foreground/60">
                no rules — every run waits for a person
              </div>
            )}
          </TabsContent>
        </Tabs>
      </div>

      {/* expiry — 0 disables the action: nothing expires */}
      <Row label="timeout">
        <input
          className={`${chipCls} w-12 text-center`}
          type="number"
          min={0}
          defaultValue={Number(p.timeout)}
          title="minutes to wait for approval — 0 waits forever"
          onBlur={(e) => {
            if (Number.isNaN(e.target.valueAsNumber)) return
            set("timeout", Math.max(0, Math.floor(e.target.valueAsNumber)))
          }}
          onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
        />
        <span className="shrink-0 text-[9px] text-muted-foreground">min →</span>
        <select
          className={cn(
            `${chipCls} cursor-pointer bg-background`,
            noTimeout && "cursor-not-allowed opacity-40"
          )}
          value={String(p.on_timeout)}
          disabled={noTimeout}
          title={
            noTimeout
              ? "no timeout set — the gate waits forever"
              : "what expiry does"
          }
          onChange={(e) => set("on_timeout", e.target.value)}
        >
          <option value="abort">abort run</option>
          <option value="continue">continue anyway</option>
        </select>
      </Row>

      {/* outcome — only meaningful once rules exist */}
      {rules.length > 0 && (
        <>
          <Row label="if true">
            <select
              className={`${chipCls} min-w-0 flex-1 cursor-pointer bg-background`}
              value={String(p.when_true)}
              title="what happens when the rules pass"
              onChange={(e) => set("when_true", e.target.value)}
            >
              {ACTIONS.map(([v, label]) => (
                <option key={v} value={v}>
                  {label}
                </option>
              ))}
            </select>
          </Row>
          <Row label="else">
            <select
              className={`${chipCls} min-w-0 flex-1 cursor-pointer bg-background`}
              value={String(p.when_false)}
              title="what happens when the rules fail"
              onChange={(e) => set("when_false", e.target.value)}
            >
              {ACTIONS.map(([v, label]) => (
                <option key={v} value={v}>
                  {label}
                </option>
              ))}
            </select>
          </Row>
        </>
      )}
    </div>
  )
}

/* the review surface — shows while the node waits. Approve/reject
 * resolves the durable gate row server-side; the comment rides the
 * `feedback` socket into whichever branch runs */
function GateReview({ runId, nodeId }: { runId: string; nodeId: string }) {
  const [comment, setComment] = useState("")
  const [busy, setBusy] = useState<"" | "approved" | "rejected">("")
  const [err, setErr] = useState("")
  /* why a person is being asked — the rule report the gate logged
   * before it started waiting (one `[gate] …` line per rule) */
  const [report, setReport] = useState<string[]>([])
  useEffect(() => {
    let live = true
    api
      .orchNodeLogs(runId, nodeId, { tail: true, limit: 50 })
      .then((r) => {
        if (live)
          setReport(
            r.lines
              .filter((l) => l.startsWith("[gate] "))
              .map((l) => l.slice(7))
          )
      })
      .catch(() => {})
    return () => {
      live = false
    }
  }, [runId, nodeId])

  const resolve = (decision: "approved" | "rejected") => {
    if (busy) return
    setBusy(decision)
    setErr("")
    api
      .resolveGate(runId, nodeId, decision, comment)
      .catch((e) => {
        setErr(e instanceof Error ? e.message : "resolve failed")
        setBusy("")
      })
    /* a resolved gate flips the row to running→terminal on the next
     * aggregate poll — `waiting` goes false and this surface unmounts
     * itself; no local success state needed */
  }

  return (
    <div className="mx-2 mb-1 rounded-md border border-border/60 bg-muted/40 p-1.5">
      <div className="mb-1 flex items-center gap-1.5">
        {/* the only chromatic cue — a pulsing amber 'needs input' dot,
         *  same semantic amber the chrome uses for warnings */}
        <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-amber-500" />
        <span className="text-[9px] font-medium uppercase tracking-wide text-muted-foreground">
          Waiting for review
        </span>
      </div>
      {report.length > 0 && (
        <div className="mb-0.5 text-[9px] text-muted-foreground">
          Auto rules couldn&apos;t settle this — what they found:
        </div>
      )}
      {report.length > 0 && (
        <ul className="mb-1 flex flex-col gap-0.5 rounded-md border border-border/50 bg-background p-1 font-mono text-[9px] leading-snug">
          {report.map((l, i) => {
            const mark = l.match(/^rule \d+ ([✓✗?])/)?.[1]
            return (
              <li
                key={i}
                className={cn(
                  "break-words",
                  mark === "✓" && "text-emerald-600 dark:text-emerald-400",
                  mark === "✗" && "text-destructive",
                  mark === "?" && "text-amber-600 dark:text-amber-400",
                  !mark && "text-muted-foreground"
                )}
              >
                {l}
              </li>
            )
          })}
        </ul>
      )}
      <input
        className={`${chipCls} mb-1 w-full bg-background`}
        placeholder="review comment (optional)"
        value={comment}
        disabled={!!busy}
        onChange={(e) => setComment(e.target.value)}
      />
      <div className="flex items-center gap-1">
        <Button
          size="xs"
          className="nodrag h-5 flex-1 rounded-md text-[10px]"
          disabled={!!busy}
          onClick={() => resolve("approved")}
        >
          <Check />
          {busy === "approved" ? "…" : "Approve"}
        </Button>
        <Button
          size="xs"
          variant="destructive"
          className="nodrag h-5 flex-1 rounded-md text-[10px]"
          disabled={!!busy}
          onClick={() => resolve("rejected")}
        >
          <X />
          {busy === "rejected" ? "…" : "Reject"}
        </Button>
      </div>
      {err && <div className="mt-1 text-[9px] text-destructive">{err}</div>}
    </div>
  )
}
