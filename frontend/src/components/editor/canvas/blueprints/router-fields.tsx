/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* The Router's designed body — same labeled-row language as RepeatFields.
 * Three jobs the card has to do:
 *   model   — what judges: a type select (LLM / classifier) scopes the
 *             model select beside it
 *   judge   — the prompt that decides how the incoming result is
 *             weighed against the routes
 *   input   — what gets judged: wire the `input` socket, or tag a
 *             node in the form (handy while sketching, before edges)
 *   routes  — the branches: each gets a tag (the route's name, and the
 *             out it implies), a description of what result the user
 *             expects to go that way, and an optional node tag — the
 *             concrete canvas node (a Loop blueprint, a script, …)
 *             the route points at
 * All plain scalar/list params via set_param — dispatch reads them
 * verbatim when router execution lands. Route→port sync (a `route`
 * out per tag) is the follow-up; today the tags are metadata. */

import { useEffect, useMemo, useState } from "react"
import { Plus, X } from "lucide-react"
import { useCanvas } from "../store"
import { nodeDef } from "../model/registry"
import { serializeRunbook } from "../model/types"
import { api, type TunableCandidate, type AgentModelInfo } from "@/lib/api"
import { useWorkbench } from "@/lib/workbench"
import { RuleRow, type GateRule, type CanvasNode } from "./gate-fields"
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@/components/ui/tabs"
import { cn } from "@/lib/utils"

const chipCls =
  "nodrag h-5 rounded-md border border-border/60 bg-muted/40 px-1.5 text-[10px] outline-none focus:border-primary/60"

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex min-h-6 items-start gap-1.5 px-2 py-0.5">
      <span className="w-12 shrink-0 truncate pt-0.5 text-[10px] leading-5 text-muted-foreground">
        {label}
      </span>
      {children}
    </div>
  )
}

/* model catalogs — the LLM list is populated LIVE from
 * /api/agent/models (the provider registry: zai:* = cloud, bare names
 * = local ollama); these rows are only the offline fallback.
 * classifier = small embedders/rerankers/zero-shot heads that score a
 * route label — local-only, stays static. */
const MODELS: Record<string, [string, string][]> = {
  llm: [
    ["zai:glm-4.6", "GLM-4.6 (Z.AI)"],
    ["zai:glm-4.5-flash", "GLM-4.5-Flash (Z.AI free)"],
    ["qwen3:8b", "Qwen3 8B (ollama)"],
  ],
  classifier: [
    ["bart-mnli", "BART-MNLI (zero-shot)"],
    ["deberta-v3-mnli", "DeBERTa-v3-MNLI"],
    ["jina-embeddings-v3", "Jina Embeddings v3"],
    ["gte-reranker", "GTE Reranker"],
  ],
}

type Route = {
  name: string
  desc: string
  node?: string
  default?: boolean
  rules?: GateRule[]
  rules_mode?: "all" | "any"
}
/* an input = the node to watch + its own prompt — what to determine
 * from THAT result. Each gets judged on its own before the routes
 * match, so a router over N inputs = N model calls + 1 route call */
/* an input = tag + the node it watches + a prompt — what to determine
 * from THAT node's result. Per-input judge calls first, then the
 * route pick: N inputs = N judge calls + 1 route call. */
type Input = { name: string; node: string; prompt: string }

function inputsOf(v: unknown, legacySource: unknown): Input[] {
  const list = Array.isArray(v)
    ? v.map((i, n) =>
        i && typeof i === "object"
          ? {
              name: String((i as Input).name ?? `input_${n + 1}`),
              node: String((i as Input).node ?? ""),
              prompt: String((i as Input).prompt ?? ""),
            }
          : { name: `input_${n + 1}`, node: String(i), prompt: "" }
      )
    : []
  /* legacy: a saved `source` string becomes the first input tag */
  if (!list.length && typeof legacySource === "string" && legacySource)
    return [{ name: "input_1", node: legacySource, prompt: "" }]
  return list
}

function routesOf(v: unknown): Route[] {
  return Array.isArray(v)
    ? v.map((r) =>
        r && typeof r === "object"
          ? {
              name: String((r as Route).name ?? ""),
              desc: String((r as Route).desc ?? ""),
              node:
                typeof (r as Route).node === "string" &&
                (r as Route).node
                  ? (r as Route).node
                  : undefined,
              default: (r as Route).default === true || undefined,
              rules: Array.isArray((r as Route).rules)
                ? ((r as Route).rules as GateRule[])
                : undefined,
              rules_mode:
                (r as Route).rules_mode === "any" ? "any" : undefined,
            }
          : { name: String(r), desc: "" }
      )
    : []
}

export function RouterFields({
  tabId,
  nodeId,
  params,
}: {
  tabId: string
  nodeId: string
  params: Record<string, unknown>
}) {
  const apply = useCanvas((s) => s.apply)
  const p: Record<string, unknown> = {
    model_type: "llm",
    model: "zai:glm-4.6",
    prompt: "",
    ...params,
  }
  const set = (k: string, v: unknown) =>
    apply(tabId, [{ op: "set_param", id: nodeId, key: k, value: v }])
  const inputs = inputsOf(p.inputs, p.source)
  const routes = routesOf(p.routes)
  const setInput = (i: number, patch: Partial<Input>) =>
    set("inputs", inputs.map((r, j) => (j === i ? { ...r, ...patch } : r)))
  const setRoute = (i: number, patch: Partial<Route>) =>
    set(
      "routes",
      routes.map((r, j) => (j === i ? { ...r, ...patch } : r))
    )
  const modelType = String(p.model_type)
  /* the live model catalog — provider-prefixed specs ('zai:glm-5.2',
   * 'qwen3:8b'). Unprefixed specs route to ollama; 'zai:' hits the
   * cloud provider. Fetched once per mount; offline stays on the
   * MODELS fallback. */
  const [liveModels, setLiveModels] = useState<[string, string][]>([])
  useEffect(() => {
    let live = true
    api
      .agentModels()
      .then((r) => {
        if (!live) return
        setLiveModels(
          r.models.map((m) => {
            const mi: AgentModelInfo =
              typeof m === "string" ? { name: m } : m
            const tag = mi.provider
              ? ` (${mi.provider}${mi.free ? " · free" : ""})`
              : mi.free
                ? " (free)"
                : ""
            return [mi.name, `${mi.name}${tag}`]
          }),
        )
      })
      .catch(() => {})
    return () => {
      live = false
    }
  }, [])
  const savedModel = String(p.model ?? "")
  const modelOptions = useMemo(() => {
    const base =
      modelType === "llm" && liveModels.length
        ? liveModels
        : (MODELS[modelType] ?? MODELS.llm)
    // a saved spec no longer in the catalog (provider down, model
    // deleted) still renders — marked, not silently swapped for the
    // list's first entry
    if (savedModel && !base.some(([v]) => v === savedModel))
      return [...base, [savedModel, `${savedModel} (unlisted)`]]
    return base
  }, [modelType, liveModels, savedModel])
  const firstModelFor = (type: string) =>
    (type === "llm" && liveModels.length
      ? liveModels
      : (MODELS[type] ?? MODELS.llm))[0][0]
  /* strategy is the backend's source of truth; model_type=classifier
   * is the legacy alias for rule routing */
  const strategy: "llm" | "rule" | "search" =
    p.strategy === "rule"
      ? "rule"
      : p.strategy === "search"
        ? "search"
        : p.strategy === "llm"
          ? "llm"
          : modelType === "classifier"
            ? "rule"
            : "llm"
  const mode = String(p.mode ?? "route") === "optimize" ? "optimize" : "route"
  /* optimize-mode params — objective/search space/budget the backend
   * reads verbatim (campaign.py DEFAULT_BUDGET, search.py policies).
   * Plain dict params; the LLM contract mirrors them into the
   * decision prompt so the model proposes legal overrides. */
  const objective = (p.objective && typeof p.objective === "object"
    ? p.objective : {}) as Record<string, unknown>
  const setObjective = (patch: Record<string, unknown>) => {
    const next = { ...objective, ...patch }
    for (const k of Object.keys(next))
      if (next[k] === undefined || next[k] === "") delete next[k]
    set("objective", next)
  }
  const searchSpec = (p.search && typeof p.search === "object"
    ? p.search : {}) as Record<string, unknown>
  const budget = (p.budget && typeof p.budget === "object"
    ? p.budget : {}) as Record<string, unknown>
  const setBudget = (k: string, raw: string) => {
    const next = { ...budget }
    const v = parseInt(raw, 10)
    if (raw === "" || Number.isNaN(v)) delete next[k]
    else next[k] = v
    set("budget", next)
  }
  type Tunable = {
    target?: string
    values?: unknown[]
    min?: number | string
    max?: number | string
    step?: number | string
  }
  const tunables: Tunable[] = Array.isArray(p.tunables)
    ? (p.tunables.filter(
        (t): t is Tunable => !!t && typeof t === "object",
      ) as Tunable[])
    : []
  const setTun = (i: number, next: Tunable) =>
    set("tunables", tunables.map((t, j) => (j === i ? next : t)))
  const numOrStr = (s: string) =>
    s.trim() === "" || Number.isNaN(Number(s)) ? s.trim() : Number(s)
  /* nodes this router could tag — everything else on the canvas
   * (a route can't route into itself). The selector must return the
   * STABLE model array — mapping inside useCanvas produced a fresh
   * array every snapshot → infinite re-render on node mount. */
  const nodes = useCanvas((s) => s.docs[tabId]?.model.nodes)
  const taggable = useMemo(
    () =>
      (nodes ?? [])
        .filter((n) => n.id !== nodeId)
        .map((n) => ({
          id: n.id,
          title: n.label ?? nodeDef(n.ref)?.title ?? n.ref,
        })),
    [nodes, nodeId],
  )
  /* is the `input` socket already wired? Edge targets serialize as
   * "nodeId.port" — find the edge and read its source node */
  const edges = useCanvas((s) => s.docs[tabId]?.model.edges)
  /* tunable candidates — the compiled plan's unwired input ports, from
   * the backend (blueprints flatten first, so 'bp_1/inner.port' rows
   * appear). The dropdown can then only ever offer legal targets;
   * debounced since the doc re-compiles per keystroke. */
  const model = useCanvas((s) => s.docs[tabId]?.model)
  const [cands, setCands] = useState<TunableCandidate[]>([])
  useEffect(() => {
    const tab = useWorkbench.getState().getTab(tabId)
    if (!tab?.ws || !tab.path || !model) return
    const { ws, path } = tab
    let live = true
    const t = setTimeout(() => {
      api
        .tunableCandidates(ws, path, JSON.parse(serializeRunbook(model)))
        .then((r) => live && setCands(r.candidates ?? []))
        .catch(() => live && setCands([]))
    }, 300)
    return () => {
      live = false
      clearTimeout(t)
    }
  }, [model, tabId])
  /* grouped by node for the target <select>'s optgroups; blueprint
   * internals carry their namespaced id (bp_1/prep) — the canvas
   * title lookup only knows top-level nodes, so those show raw */
  const tunGroups = useMemo(() => {
    const g = new Map<string, TunableCandidate[]>()
    for (const c of cands) {
      const arr = g.get(c.node) ?? []
      arr.push(c)
      g.set(c.node, arr)
    }
    return [...g.entries()]
  }, [cands])
  /* rerun_from may also name a blueprint-internal node — merge the
   * namespaced ids candidates surfaced under the top-level list */
  const rerunNodes = useMemo(
    () => [
      ...taggable,
      ...[...new Set(cands.map((c) => c.node))]
        .filter((id) => !taggable.some((n) => n.id === id))
        .map((id) => ({ id, title: id })),
    ],
    [taggable, cands],
  )
  const wiredFrom = (edges ?? [])
    .find((e) => e.to === `${nodeId}.input`)
    ?.from.split(".")[0]

  return (
    <div className="flex flex-col py-0.5">
      {/* model row — strategy decides WHO picks: llm = the injected
       * decision service over the judge prompt; rule = deterministic
       * gate-style rules per route, no model call. model_type mirrors
       * strategy so the backend's legacy mapping stays coherent. */}
      <Row label="model">
        <select
          className={`${chipCls} w-20 cursor-pointer bg-background`}
          value={strategy}
          title="llm — a model judges the input against route descriptions; rule — first route whose rules pass wins; search — a deterministic policy proposes reruns from campaign history (optimize mode only)"
          onChange={(e) => {
            const st = e.target.value as "llm" | "rule" | "search"
            const type = st === "rule" ? "classifier" : "llm"
            apply(tabId, [
              { op: "set_param", id: nodeId, key: "strategy", value: st },
              { op: "set_param", id: nodeId, key: "model_type", value: type },
              {
                op: "set_param",
                id: nodeId,
                key: "model",
                value: firstModelFor(type),
              },
            ])
          }}
        >
          <option value="llm">LLM</option>
          <option value="rule">Rules</option>
          <option value="search">Search</option>
        </select>
        <select
          className={`${chipCls} min-w-0 flex-1 cursor-pointer bg-background`}
          value={
            modelOptions.some(([v]) => v === p.model)
              ? String(p.model)
              : modelOptions[0][0]
          }
          disabled={strategy !== "llm"}
          title={strategy === "llm" ? "the model that judges routes" : "not used — this strategy makes no model call"}
          onChange={(e) => set("model", e.target.value)}
        >
          {modelOptions.map(([v, label]) => (
            <option key={v} value={v}>
              {label}
            </option>
          ))}
        </select>
        <select
          className={`${chipCls} w-20 shrink-0 cursor-pointer bg-background`}
          value={mode}
          title="route — pick a branch once; optimize — the router may also emit rerun verdicts for the campaign controller"
          onChange={(e) => set("mode", e.target.value)}
        >
          <option value="route">route</option>
          <option value="optimize">optimize</option>
        </select>
      </Row>

      {/* judge section — titled so the routing instruction reads as
       * the node's core config, not an anonymous textarea */}
      <div className="px-2 pt-1 text-[9px] font-medium uppercase tracking-wide text-muted-foreground/70">
        Prompt / Judge
      </div>
      <div className="px-2 py-0.5">
        <textarea
          className={`${chipCls} w-full resize-y py-0.5 leading-4`}
          rows={4}
          defaultValue={String(p.prompt)}
          placeholder="e.g. route to 'approve' when docking yields a pose with score ≤ −7 kcal/mol; 'retry' on flaky tool errors"
          onBlur={(e) => set("prompt", e.target.value)}
        />
      </div>

      {/* inputs / routes — what feeds the judge vs. where its pick
       * goes. Two tabs keep the node card compact; both lists are
       * node-tag pickers that grow with + add. */}
      <div className="px-2 pb-0.5 pt-1">
        <Tabs defaultValue="inputs" className="gap-1">
          <TabsList className="nodrag h-6 w-full">
            <TabsTrigger value="inputs" className="h-5 px-2 text-[10px]">
              Inputs{inputs.length > 0 && ` · ${inputs.length}`}
            </TabsTrigger>
            <TabsTrigger value="routes" className="h-5 px-2 text-[10px]">
              Routes{routes.length > 0 && ` · ${routes.length}`}
            </TabsTrigger>
            <TabsTrigger value="optimize" className="h-5 px-2 text-[10px]">
              Optimize
            </TabsTrigger>
          </TabsList>

          <TabsContent value="inputs" className="flex flex-col gap-1 pt-1">
            {/* the wired input edge is always one of the judges'
             * subjects — read-only chip, unlink the edge to drop it */}
            {wiredFrom && (
              <div className="flex items-center gap-1">
                <span
                  className={`${chipCls} flex min-w-0 flex-1 items-center gap-1 font-mono text-foreground/80`}
                  title="fed by the wired input edge — unlink it to drop this input"
                >
                  <span className="truncate">
                    ⚡ {taggable.find((n) => n.id === wiredFrom)?.title ?? wiredFrom}
                  </span>
                </span>
              </div>
            )}
            {inputs.map((inp, i) => (
              /* one row per input — tag | statement | node | ✕ */
              <div key={i} className="flex items-start gap-1">
                <input
                  className={`${chipCls} w-17 shrink-0 font-mono`}
                  defaultValue={inp.name}
                  placeholder={i === 0 ? "e.g. dock_score" : `input_${i + 1}`}
                  title="input tag — how the routes refer to this result"
                  onBlur={(e) => setInput(i, { name: e.target.value })}
                  onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
                />
                <textarea
                  className={`${chipCls} min-w-0 flex-1 resize-y py-0.5 leading-4`}
                  rows={1}
                  defaultValue={inp.prompt}
                  placeholder="e.g. is the docking score ≤ −7 kcal/mol? did a pose get produced?"
                  title="the per-input judgement — runs before routes match"
                  onBlur={(e) => setInput(i, { prompt: e.target.value })}
                />
                <select
                  className={cn(
                    `${chipCls} w-20 shrink-0 cursor-pointer bg-background`,
                    !inp.node && "text-muted-foreground"
                  )}
                  value={inp.node}
                  title="the node whose result this input judges"
                  onChange={(e) => setInput(i, { node: e.target.value })}
                >
                  <option value="">← node</option>
                  {taggable.map((n) => (
                    <option key={n.id} value={n.id}>
                      {n.title}
                    </option>
                  ))}
                  {inp.node && !taggable.some((n) => n.id === inp.node) && (
                    <option value={inp.node}>{inp.node} (gone)</option>
                  )}
                </select>
                <button
                  className="nodrag shrink-0 rounded p-0.5 text-muted-foreground/60 transition-colors hover:bg-accent hover:text-foreground"
                  title="remove input"
                  onClick={() =>
                    set("inputs", inputs.filter((_, j) => j !== i))
                  }
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            ))}
            <button
              className="nodrag flex h-5 items-center gap-1 self-start rounded-md border border-dashed border-border/60 px-1.5 text-[10px] text-muted-foreground transition-colors hover:border-primary/50 hover:text-foreground"
              onClick={() =>
                set("inputs", [
                  ...inputs,
                  { name: `input_${inputs.length + 1}`, node: "", prompt: "" },
                ])
              }
            >
              <Plus className="h-3 w-3" />
              add input
            </button>
            {!wiredFrom && inputs.length === 0 && (
              <div className="text-[9px] text-muted-foreground/60">
                tag a node + write what to determine from its result —
                each input gets its own judge call
              </div>
            )}
          </TabsContent>

          <TabsContent value="routes" className="flex flex-col gap-1 pt-1">
          {routes.map((r, i) => (
            <div key={i} className="flex flex-col gap-1">
            <div className="flex items-center gap-1">
              <input
                className={`${chipCls} w-16 shrink-0 font-mono`}
                defaultValue={r.name}
                placeholder={i === 0 ? "e.g. approve" : `route_${i + 1}`}
                title="route tag — the branch name the judge picks"
                onBlur={(e) => setRoute(i, { name: e.target.value })}
                onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
              />
              <textarea
                className={`${chipCls} min-w-0 flex-1 resize-y py-0.5 leading-4`}
                rows={2}
                defaultValue={r.desc}
                placeholder="e.g. the result passed QC — a hit worth keeping for the next stage"
                title="what kind of result should take this route"
                onBlur={(e) => setRoute(i, { desc: e.target.value })}
              />
              {/* node tag — which canvas node this route points at.
               * Empty = untagged (the judge still has the desc to
               * match against). */}
              <select
                className={cn(
                  `${chipCls} w-20 shrink-0 cursor-pointer bg-background`,
                  !r.node && "text-muted-foreground"
                )}
                value={r.node ?? ""}
                title="the node this route hands off to — blueprint, script, any canvas node"
                onChange={(e) =>
                  setRoute(i, { node: e.target.value || undefined })
                }
              >
                <option value="">→ node</option>
                {taggable.map((n) => (
                  <option key={n.id} value={n.id}>
                    {n.title}
                  </option>
                ))}
                {/* a tagged node that was since deleted stays
                 * readable — the stale id shows itself instead of
                 * silently dropping the tag */}
                {r.node && !taggable.some((n) => n.id === r.node) && (
                  <option value={r.node}>{r.node} (gone)</option>
                )}
              </select>
              {/* default toggle — marks this route as the last resort
               * when nothing else matches. Only one route can be the
               * default; setting it clears the others. */}
              <button
                className={cn(
                  "nodrag shrink-0 rounded border px-1 text-[9px] leading-4 transition-colors",
                  r.default
                    ? "border-primary/60 bg-primary/15 text-foreground"
                    : "border-border/60 text-muted-foreground/60 hover:text-foreground"
                )}
                title="default route — the fallback when no other route matches"
                onClick={() =>
                  set(
                    "routes",
                    routes.map((x, j) => ({
                      ...x,
                      default: j === i ? !r.default || undefined : undefined,
                    }))
                  )
                }
              >
                def
              </button>
              <button
                className="nodrag shrink-0 rounded p-0.5 text-muted-foreground/60 transition-colors hover:bg-accent hover:text-foreground"
                title="remove route"
                onClick={() => set("routes", routes.filter((_, j) => j !== i))}
              >
                <X className="h-3 w-3" />
              </button>
            </div>
            {/* rule editor — only meaningful under the rules strategy.
             * Same {node, path, op, value} rule rows the Gate uses;
             * evaluated over the wired input (or a named node) in
             * order, first fully-matching route wins. */}
            {strategy === "rule" && (
              <div className="ml-1 flex flex-col gap-1 border-l border-border/40 pl-1.5">
                {(r.rules ?? []).map((rule, ri) => (
                  <RuleRow
                    key={ri}
                    rule={rule}
                    index={ri}
                    tabId={tabId}
                    canvasNodes={nodes as CanvasNode[] | undefined}
                    taggable={taggable}
                    wiredFrom={wiredFrom}
                    setRule={(ri_, patch) =>
                      setRoute(i, {
                        rules: (r.rules ?? []).map((x, j) =>
                          j === ri_ ? { ...x, ...patch } : x
                        ),
                      })
                    }
                    onRemove={() =>
                      setRoute(i, {
                        rules: (r.rules ?? []).filter((_, j) => j !== ri),
                      })
                    }
                  />
                ))}
                <button
                  className="nodrag flex h-5 items-center gap-1 self-start rounded-md border border-dashed border-border/60 px-1.5 text-[10px] text-muted-foreground transition-colors hover:border-primary/50 hover:text-foreground"
                  onClick={() =>
                    setRoute(i, {
                      rules: [
                        ...(r.rules ?? []),
                        { node: "", path: "", op: "is", value: "" },
                      ],
                    })
                  }
                >
                  <Plus className="h-3 w-3" />
                  add rule
                </button>
                {(r.rules ?? []).length > 1 && (
                  <select
                    className={`${chipCls} w-16 cursor-pointer bg-background`}
                    value={r.rules_mode ?? "all"}
                    title="all — every rule must pass; any — one passing rule is enough"
                    onChange={(e) =>
                      setRoute(i, {
                        rules_mode:
                          e.target.value === "any" ? "any" : undefined,
                      })
                    }
                  >
                    <option value="all">all</option>
                    <option value="any">any</option>
                  </select>
                )}
              </div>
            )}
            </div>
          ))}
          <button
            className="nodrag flex h-5 items-center gap-1 self-start rounded-md border border-dashed border-border/60 px-1.5 text-[10px] text-muted-foreground transition-colors hover:border-primary/50 hover:text-foreground"
            onClick={() =>
              set("routes", [
                ...routes,
                { name: `route_${routes.length + 1}`, desc: "" },
              ])
            }
          >
            <Plus className="h-3 w-3" />
            add route
          </button>
          {routes.length === 0 && (
            <div className="text-[9px] text-muted-foreground/60">
              name a branch + what result belongs there — the node tag
              picks where it hands off
            </div>
          )}
          </TabsContent>

          {/* Optimize — everything the campaign + rerun verdicts run
           * on. Tunables are dynamic: entries become the search space
           * AND the legal override list the LLM sees in its contract.
           * Budget caps the whole campaign, not a single call. */}
          <TabsContent value="optimize" className="flex flex-col gap-1.5 pt-1">
            {mode !== "optimize" && (
              <div className="text-[9px] text-amber-500/80">
                mode is "route" — these settings take effect when the
                mode switch (top row) is set to optimize
              </div>
            )}

            <div className="text-[9px] font-medium uppercase tracking-wide text-muted-foreground/70">
              Objective
            </div>
            <div className="flex items-center gap-1">
              <input
                className={`${chipCls} min-w-0 flex-1 font-mono`}
                defaultValue={String(objective.metric ?? "")}
                placeholder="metric name, e.g. fitness"
                title="the run_metrics name the scorer emits — 'score' dtype"
                onBlur={(e) =>
                  setObjective({ metric: e.target.value || undefined })
                }
                onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
              />
              <select
                className={`${chipCls} w-16 shrink-0 cursor-pointer bg-background`}
                value={String(objective.goal ?? "max")}
                title="max — higher is better; min — lower is better"
                onChange={(e) => setObjective({ goal: e.target.value })}
              >
                <option value="max">max</option>
                <option value="min">min</option>
              </select>
              <input
                className={`${chipCls} w-14 shrink-0 font-mono`}
                defaultValue={objective.target !== undefined ? String(objective.target) : ""}
                placeholder="e.g. 0.6"
                title="optional — converge early once the metric crosses this"
                onBlur={(e) =>
                  setObjective({
                    target: e.target.value === "" ? undefined : numOrStr(e.target.value),
                  })
                }
                onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
              />
            </div>

            <div className="text-[9px] font-medium uppercase tracking-wide text-muted-foreground/70">
              Tunables{tunables.length > 0 && ` · ${tunables.length}`}
            </div>
            {tunables.map((t, i) => {
              const kind = t.values !== undefined ? "values" : "range"
              return (
                <div key={i} className="flex items-center gap-1">
                  <select
                    className={cn(
                      `${chipCls} w-24 shrink-0 cursor-pointer bg-background font-mono`,
                      !t.target && "text-muted-foreground",
                    )}
                    value={t.target ?? ""}
                    title="the tunable — unwired input ports only; ⚡ = declared on the node"
                    onChange={(e) => {
                      const tgt = e.target.value
                      const spec = cands.find(
                        (c) => c.target === tgt,
                      )?.constraints
                      let next: Tunable = { target: tgt }
                      if (spec) {
                        if (Array.isArray(spec.choices))
                          next = { target: tgt, values: spec.choices }
                        else if (spec.min !== undefined || spec.max !== undefined)
                          next = {
                            target: tgt,
                            min: spec.min as number,
                            max: spec.max as number,
                            step: (spec.step as number) ?? 1,
                          }
                      }
                      setTun(i, next)
                    }}
                  >
                    <option value="">target…</option>
                    {tunGroups.map(([nid, cs]) => (
                      <optgroup
                        key={nid}
                        label={
                          taggable.find((n) => n.id === nid)?.title ?? nid
                        }
                      >
                        {cs.map((c) => (
                          <option key={c.target} value={c.target}>
                            {c.port}:{c.dtype}
                            {c.declared ? " ⚡" : ""}
                          </option>
                        ))}
                      </optgroup>
                    ))}
                    {t.target && !cands.some((c) => c.target === t.target) && (
                      <option value={t.target}>{t.target} (unlisted)</option>
                    )}
                  </select>
                  <select
                    className={`${chipCls} w-16 shrink-0 cursor-pointer bg-background`}
                    value={kind}
                    title="values — pick from a list; range — numeric min/max/step"
                    onChange={(e) => {
                      const k = e.target.value
                      setTun(
                        i,
                        k === "values"
                          ? { target: t.target, values: t.values ?? [] }
                          : { target: t.target, min: t.min ?? 0, max: t.max ?? 1, step: t.step ?? 1 },
                      )
                    }}
                  >
                    <option value="values">values</option>
                    <option value="range">range</option>
                  </select>
                  {kind === "values" ? (
                    <input
                      className={`${chipCls} min-w-0 flex-1 font-mono`}
                      defaultValue={(t.values ?? []).join(",")}
                      placeholder="e.g. 1,2,4 — or CCO,c1ccncc1"
                      title="comma-separated candidate values"
                      onBlur={(e) =>
                        setTun(i, {
                          ...t,
                          values: e.target.value
                            .split(",")
                            .map((s) => s.trim())
                            .filter(Boolean)
                            .map(numOrStr),
                        })
                      }
                      onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
                    />
                  ) : (
                    <>
                      {(["min", "max", "step"] as const).map((f) => (
                        <input
                          key={f}
                          className={`${chipCls} w-9 shrink-0 font-mono`}
                          defaultValue={t[f] !== undefined ? String(t[f]) : ""}
                          placeholder={f}
                          title={f}
                          onBlur={(e) =>
                            setTun(i, {
                              ...t,
                              [f]: e.target.value === "" ? undefined : Number(e.target.value),
                            })
                          }
                          onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
                        />
                      ))}
                    </>
                  )}
                  <button
                    className="nodrag shrink-0 rounded p-0.5 text-muted-foreground/60 transition-colors hover:bg-accent hover:text-foreground"
                    title="remove tunable"
                    onClick={() =>
                      set("tunables", tunables.filter((_, j) => j !== i))
                    }
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              )
            })}
            <button
              className="nodrag flex h-5 items-center gap-1 self-start rounded-md border border-dashed border-border/60 px-1.5 text-[10px] text-muted-foreground transition-colors hover:border-primary/50 hover:text-foreground"
              onClick={() =>
                set("tunables", [...tunables, { target: "", values: [] }])
              }
            >
              <Plus className="h-3 w-3" />
              add tunable
            </button>
            {tunables.length === 0 && (
              <div className="text-[9px] text-muted-foreground/60">
                optional — leave empty to optimize over every declared
                node tunable in the plan; add rows to restrict the space
              </div>
            )}

            {strategy === "search" && (
              <>
                <div className="text-[9px] font-medium uppercase tracking-wide text-muted-foreground/70">
                  Search
                </div>
                <div className="flex items-center gap-1">
                  <select
                    className={`${chipCls} w-24 cursor-pointer bg-background`}
                    value={String(searchSpec.policy ?? "grid")}
                    title="grid — exhaustive deterministic walk; random — seeded uniform draws; evolutionary — best-so-far + single-gene mutation"
                    onChange={(e) =>
                      set("search", { ...searchSpec, policy: e.target.value })
                    }
                  >
                    <option value="grid">grid</option>
                    <option value="random">random</option>
                    <option value="evolutionary">evolutionary</option>
                  </select>
                  <input
                    className={`${chipCls} w-16 font-mono`}
                    defaultValue={String(p.seed ?? 0)}
                    placeholder="e.g. 42"
                    title="seed — same seed + same history = same proposal (replayable)"
                    onBlur={(e) => set("seed", Number(e.target.value) || 0)}
                    onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
                  />
                </div>
              </>
            )}

            <div className="text-[9px] font-medium uppercase tracking-wide text-muted-foreground/70">
              Budget
            </div>
            <div className="grid grid-cols-2 gap-1">
              {(
                [
                  ["max_runs", "max runs"],
                  ["max_iterations", "max iters"],
                  ["max_llm_calls", "llm calls"],
                  ["max_total_seconds", "seconds"],
                  ["max_depth", "max depth"],
                  ["max_children_per_run", "per run"],
                  ["replicates", "replicates"],
                  ["max_consecutive_crashes", "crashes"],
                ] as [string, string][]
              ).map(([k, label]) => (
                <div key={k} className="flex items-center gap-1">
                  <span className="w-16 shrink-0 truncate text-[9px] text-muted-foreground/80" title={k}>
                    {label}
                  </span>
                  <input
                    className={`${chipCls} min-w-0 flex-1 font-mono`}
                    defaultValue={budget[k] !== undefined ? String(budget[k]) : ""}
                    placeholder="—"
                    title={`budget.${k} — empty uses the built-in default`}
                    onBlur={(e) => setBudget(k, e.target.value)}
                    onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
                  />
                </div>
              ))}
            </div>

            <div className="text-[9px] font-medium uppercase tracking-wide text-muted-foreground/70">
              Advanced
            </div>
            <div className="flex items-center gap-1">
              <select
                className={cn(
                  `${chipCls} min-w-0 flex-1 cursor-pointer bg-background`,
                  !p.rerun_from && "text-muted-foreground",
                )}
                value={String(p.rerun_from ?? "")}
                title="rerun_from — the node children restart from; empty = the first tunable's node"
                onChange={(e) => set("rerun_from", e.target.value || undefined)}
              >
                <option value="">rerun from: first tunable</option>
                {rerunNodes.map((n) => (
                  <option key={n.id} value={n.id}>
                    {n.title}
                  </option>
                ))}
              </select>
              <input
                className={`${chipCls} w-14 shrink-0 font-mono`}
                defaultValue={p.decide_timeout !== undefined ? String(p.decide_timeout) : ""}
                placeholder="e.g. 60"
                title="decide_timeout — seconds per LLM decision attempt"
                onBlur={(e) =>
                  set("decide_timeout", e.target.value === "" ? undefined : Number(e.target.value))
                }
                onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
              />
              <input
                className={`${chipCls} w-14 shrink-0 font-mono`}
                defaultValue={p.decide_retries !== undefined ? String(p.decide_retries) : ""}
                placeholder="e.g. 2"
                title="decide_retries — extra attempts on transient model failure"
                onBlur={(e) =>
                  set("decide_retries", e.target.value === "" ? undefined : Number(e.target.value))
                }
                onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
              />
            </div>
          </TabsContent>
        </Tabs>
      </div>
    </div>
  )
}
