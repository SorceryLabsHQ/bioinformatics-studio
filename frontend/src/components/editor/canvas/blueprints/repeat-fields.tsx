/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* The Blueprint node's Repeat section — iteration lives on the
 * blueprint itself: a switch, then the rows that decide what drives
 * it, what stops it, and what happens on failure.
 *
 * params.loop (model/loop.ts): on = loop. The space comes from the
 *   bound input socket, the ai row (its prompt decides), the
 *   optimizer's tunables, or just `iters` runs. `rules` + `combine`
 *   are the deterministic stop; budget is the hard cap. Everything
 *   else mirrors the Loop node's knobs, same names */

import { useEffect, useState } from "react"
import { ArrowDown, ArrowUp, ChevronDown, Plus, X } from "lucide-react"
import { Popover as PopoverPrimitive } from "radix-ui"
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import { api, type Routine } from "@/lib/api"
import { useCanvas } from "../store"
import { setNodeUi } from "../ui-state"
import { cn } from "@/lib/utils"
import { aiOf, generatorOf, loopOf, optimizerOf, type AiCfg, type GeneratorCfg, type LoopCfg, type LoopRule, type OptimizerCfg, type OptimizerTunable, type ScoreTerm, type SeqPattern, type SeqSpan, type TempSchedule } from "../model/loop"
import { usePortalContainer } from "@/lib/portal-container"

const chipCls =
  "nodrag h-5 rounded-md border border-border/60 bg-muted/40 px-1.5 text-[10px] outline-none focus:border-primary/60"

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex min-h-6 items-center gap-2 px-2 py-0.5">
      <span className="w-14 shrink-0 truncate text-[10px] text-muted-foreground">
        {label}
      </span>
      {children}
    </div>
  )
}

function Num({
  v,
  min = 0,
  w = "w-10",
  title,
  disabled,
  float,
  onCommit,
}: {
  v: number
  min?: number
  w?: string
  title?: string
  disabled?: boolean
  /** keep decimals (rates/temperatures) — default floors to int */
  float?: boolean
  onCommit: (n: number) => void
}) {
  return (
    <input
      className={cn(
        `${chipCls} ${w} shrink-0 text-center`,
        disabled && "cursor-not-allowed opacity-40"
      )}
      type="number"
      min={min}
      step={float ? "any" : undefined}
      disabled={disabled}
      defaultValue={v}
      title={title}
      onBlur={(e) => {
        if (Number.isNaN(e.target.valueAsNumber)) return
        onCommit(
          Math.max(min, float ? e.target.valueAsNumber : Math.floor(e.target.valueAsNumber))
        )
      }}
      onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
    />
  )
}

const RULE_OPS = ["==", "!=", "<", "<=", ">", ">=", "contains"]

/* hover a beat, then explain — the param's real name in mono plus a
 * one-line description. Wraps a label+control pair so hovering
 * either explains the knob */
function Tip({
  name,
  text,
  children,
}: {
  name: string
  text: string
  children: React.ReactNode
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent side="top" className="max-w-60">
        <span className="flex flex-col gap-0.5">
          <span className="font-mono text-[10px] font-medium opacity-70">
            {name}
          </span>
          <span className="text-[10px] leading-4">{text}</span>
        </span>
      </TooltipContent>
    </Tooltip>
  )
}

export function RepeatFields({
  tabId,
  nodeId,
  params,
  slots,
  outNames,
}: {
  tabId: string
  nodeId: string
  params: Record<string, unknown>
  /** iface input slots for the bind picker ("internalNode.port") */
  slots: { slot: string; title: string; port: string }[]
  /** mapped out names — the result columns a stop condition can read */
  outNames: string[]
}) {
  const apply = useCanvas((s) => s.apply)
  const loop = loopOf(params.loop)
  const setLoop = (patch: Partial<LoopCfg>) =>
    apply(tabId, [
      { op: "set_param", id: nodeId, key: "loop", value: { ...loop, ...patch } },
    ])
  /* the card-level ai block (notebook's ai row pattern) — the routine
   * plan/step delegate to. Picking an agent source flips it on; the
   * row stays visible regardless so the option is discoverable */
  const ai = aiOf(params.ai)
  const setAi = (patch: Partial<AiCfg>) =>
    apply(tabId, [
      { op: "set_param", id: nodeId, key: "ai", value: { ...ai, ...patch } },
    ])
  /* the optimizer block — seeded propose-score-select policy. Lives
   * as a sub-menu under `ai`; `ai_assist` folds the routine into each
   * proposal round when it's on */
  const opt = optimizerOf(params.optimizer)
  const setOpt = (patch: Partial<OptimizerCfg>) =>
    apply(tabId, [
      {
        op: "set_param",
        id: nodeId,
        key: "optimizer",
        value: { ...opt, ...patch },
      },
    ])
  /* the generator block — a runbook invoked inside the loop that
   * materializes candidates: the proposer picks its input params,
   * the runbook builds the actual bind values (proto's Generator —
   * decide the intent, let deterministic code construct) */
  const gen = generatorOf(params.generator)
  const setGen = (patch: Partial<GeneratorCfg>) =>
    apply(tabId, [
      {
        op: "set_param",
        id: nodeId,
        key: "generator",
        value: { ...gen, ...patch },
      },
    ])
  /* a bind row's domain doubles as the tunable — non-empty = the
   * optimizer proposes this slot's value within it; blank = not
   * searched (the value comes from a wired list, the ai, or the
   * input's own feed) */
  const tunableFor = (slot: string) =>
    opt.tunables.find((t) => t.target === slot)
  const tunableText = (t?: OptimizerTunable) =>
    t == null
      ? ""
      : t.values
        ? t.values.join(",")
        : t.min != null && t.max != null
          ? `${t.min}..${t.max}`
          : ""
  const setTunable = (slot: string, raw: string) => {
    const v = raw.trim()
    const rest = opt.tunables.filter((t) => t.target !== slot)
    if (!v) {
      setOpt({ tunables: rest })
      return
    }
    const range = v.match(/^(-?[\d.]+)\s*\.\.\s*(-?[\d.]+)$/)
    const lo = range ? Number(range[1]) : NaN
    const hi = range ? Number(range[2]) : NaN
    const next: OptimizerTunable =
      range && Number.isFinite(lo) && Number.isFinite(hi)
        ? { target: slot, min: lo, max: hi }
      : {
          target: slot,
          values: v
            .split(",")
            .map((x) => x.trim())
            .filter((x) => x !== "")
            .map((x) => {
              const n = Number(x)
              return Number.isNaN(n) ? x : n
            }),
        }
    setOpt({ tunables: [...rest, next] })
  }
  /* the list-domain editor commits whole arrays — empty list drops
   * the tunable (same as clearing the domain field) */
  const setValues = (slot: string, vals: unknown[]) => {
    const rest = opt.tunables.filter((t) => t.target !== slot)
    if (!vals.length) {
      setOpt({ tunables: rest })
      return
    }
    setOpt({ tunables: [...rest, { target: slot, values: vals }] })
  }
  /* the domain's declared shape, inferred from which tunable fields
   * are set — a bare tunable (target only) counts as `values` */
  type DomainKind = "" | "values" | "range" | "iter" | "seq"
  const domainKind = (t?: OptimizerTunable): DomainKind =>
    !t
      ? ""
      : t.seq
        ? "seq"
        : t.iter
          ? "iter"
          : t.min != null || t.max != null
            ? "range"
            : "values"
  const setDomainKind = (slot: string, kind: DomainKind) => {
    const rest = opt.tunables.filter((t) => t.target !== slot)
    if (!kind) {
      setOpt({ tunables: rest })
      return
    }
    const cur = tunableFor(slot)
    const next: OptimizerTunable =
      kind === "values"
        ? { target: slot, values: cur?.values ?? [] }
        : kind === "range"
          ? { target: slot, min: cur?.min ?? 0, max: cur?.max ?? 1 }
          : kind === "iter"
            ? { target: slot, iter: true }
            : {
                target: slot,
                seq: cur?.seq ?? {
                  alphabet: "dna",
                  spans: [{ kind: "var", len: 50, name: "" }],
                },
              }
    setOpt({ tunables: [...rest, next] })
  }
  const setDomainSeq = (slot: string, seq: SeqPattern) => {
    const rest = opt.tunables.filter((t) => t.target !== slot)
    setOpt({ tunables: [...rest, { target: slot, seq }] })
  }
  /* a bind slot already fed by an input handle (wired socket —
   * extra_inputs name or the slot-named implicit socket — const, or
   * tag) doesn't need a domain: the wire zips a list per-iteration or
   * holds a scalar fixed. The domain picker only appears for unfed
   * slots; a domain already set stays editable either way */
  const modelEdges = useCanvas((s) => s.docs[tabId]?.model.edges) ?? []
  const extraIns = (
    Array.isArray(params.extra_inputs) ? params.extra_inputs : []
  ) as { name?: string; node?: string; port?: string; kind?: string; tag?: string }[]
  const inputMap = (params.input_map ?? {}) as Record<
    string,
    { kind?: string } | undefined
  >
  const hiddenIns = new Set(
    (Array.isArray(params.hidden_inputs) ? params.hidden_inputs : []) as string[]
  )
  const ifaceIn = new Set(
    (
      ((params.iface as { inputs?: { slot?: string }[] } | undefined)
        ?.inputs ?? []) as { slot?: string }[]
    )
      .map((i) => i.slot)
      .filter((s): s is string => !!s)
  )
  const wiredInto = (port: string) =>
    modelEdges.some((e) => e.to === `${nodeId}.${port}`)
  const feedFor = (slot: string): string | null => {
    for (const e of extraIns) {
      if (`${e.node}.${e.port}` !== slot) continue
      const kind = e.kind || "socket"
      if (kind === "const") return `const ${e.name || ""}`.trim()
      if (kind === "tag") return `tag ${e.tag || ""}`.trim()
      if (e.name && wiredInto(e.name)) return `socket ${e.name}`
    }
    const spec = inputMap[slot]
    if (spec?.kind === "const") return "const"
    if (spec?.kind === "tag") return "tag"
    const hasSocket = spec
      ? (spec.kind ?? "socket") === "socket"
      : ifaceIn.has(slot) && !hiddenIns.has(slot)
    if (hasSocket && wiredInto(slot)) return "socket"
    return null
  }
  /* a tunable counts as a set domain only with real content — a bare
   * {target, values:[]} is residue the backend also drops */
  const hasDomain = (t?: OptimizerTunable) =>
    !!t &&
    !!(t.seq || t.iter || t.min != null || t.max != null || t.values?.length)
  /* domain controls show for unfed slots, or whenever a real domain
   * is set (so it can be edited/cleared); a fed slot with no domain
   * shows the "fed by" chip instead */
  const domainShown = (slot: string) =>
    !feedFor(slot) || hasDomain(tunableFor(slot))
  /* fitness terms — weighted outs combined as Σ(w·s); the legacy
   * `score` string folds into scores[0] on read */
  const setScore = (i: number, patch: Partial<ScoreTerm>) =>
    setOpt({
      scores: opt.scores.map((s, j) => (j === i ? { ...s, ...patch } : s)),
    })
  const setScore0 = (out: string) =>
    opt.scores.length
      ? setScore(0, { out })
      : setOpt({ scores: [{ out, weight: 1 }] })
  const addScore = () =>
    setOpt({ scores: [...opt.scores, { out: "", weight: 1 }] })
  const delScore = (i: number) =>
    setOpt({ scores: opt.scores.filter((_, j) => j !== i) })
  /* canvas nodes a `seeds` population can come from — stage chaining:
   * a previous loop's results/best artifact starts this pool */
  const seedNodes = (
    useCanvas((s) => s.docs[tabId]?.model.nodes) ?? []
  ).filter((n) => n.id !== nodeId)
  /* agent involvement is just the ai row now — its prompt owns plan/
   * step behavior; `llm` budget counts only while a routine runs */
  const needsAgent = ai.enabled

  /* blank trace = auto — the journal lands next to the blueprint
   * itself, same stem with the extension swapped (the user types only
   * the stem; `.tracebook` is fixed) */
  const autoStem = String(params.path ?? "").replace(
    /\.(runbook|blueprint)$/i,
    ""
  )
  /* the Config accordion — fold state persists in the doc via
   * ui.collapsed_groups (same quiet-save path as card collapse) */
  const folded = useCanvas((s) =>
    (s.docs[tabId]?.model.nodes.find((n) => n.id === nodeId)?.ui
      .collapsed_groups ?? []
    ).includes("config")
  )
  const toggleConfig = () => {
    const cur =
      useCanvas
        .getState()
        .docs[tabId]?.model.nodes.find((n) => n.id === nodeId)?.ui
        .collapsed_groups ?? []
    setNodeUi(tabId, nodeId, {
      collapsed_groups: cur.includes("config")
        ? cur.filter((g) => g !== "config")
        : [...cur, "config"],
    })
  }

  const [agents, setAgents] = useState<Routine[]>([])
  useEffect(() => {
    if (!ai.enabled && !needsAgent) return
    let live = true
    api
      .routines()
      .then((r) => live && setAgents(r.routines))
      .catch(() => {})
    return () => {
      live = false
    }
  }, [ai.enabled, needsAgent])

  const setRule = (i: number, patch: Partial<LoopRule>) =>
    setLoop({
      rules: loop.rules.map((r, j) => (j === i ? { ...r, ...patch } : r)),
    })

  /* CONFIG is an experimental surface — the whole accordion hides
   * until the runbook opts in (schema_hints.experimental) */
  const experimental = useCanvas(
    (s) => s.docs[tabId]?.model.schema_hints?.experimental === true
  )
  if (!experimental) return null

  return (
    <TooltipProvider delayDuration={600} skipDelayDuration={200}>
    <div className="relative flex flex-col pt-1">
      <button
        className="nodrag flex w-full items-center gap-1 px-2 text-left text-[9px] font-medium uppercase tracking-wide text-muted-foreground/70 transition-colors hover:text-foreground"
        title={folded ? "expand the repeat configuration" : "collapse it"}
        onClick={toggleConfig}
      >
        <ChevronDown
          className={cn(
            "h-3 w-3 transition-transform",
            folded && "-rotate-90"
          )}
        />
        Config
      </button>
      {!folded && (
        <>

      {/* trace — first row: where the iteration + decision spans
       * journal. The derived stem renders as real text, not a ghost —
       * remount when it (or a committed value) changes so the
       * uncontrolled input picks it up */}
      <Row label="trace">
        <Tip
          name="trace"
          text={
            loop.trace
              ? "iteration + decision spans journal to this .tracebook (workspace-relative stem)"
              : "auto — same stem as the blueprint; edit to pin a different path"
          }
        >
          <input
            key={`${loop.trace}@${autoStem}`}
            className={cn(
              `${chipCls} min-w-0 flex-1 bg-background font-mono`,
              !loop.trace && "text-muted-foreground"
            )}
            defaultValue={loop.trace || autoStem}
            onBlur={(e) => {
              let v = e.target.value.trim()
              /* tolerate a typed extension — the suffix is fixed,
               * don't let it double up */
              if (v.toLowerCase().endsWith(".tracebook"))
                v = v.slice(0, -".tracebook".length)
              /* matching the derived stem stays "auto" — the value
               * keeps following the blueprint's path */
              if (v !== loop.trace)
                setLoop({ trace: v === autoStem ? "" : v })
            }}
            onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
          />
        </Tip>
        <span className="shrink-0 text-[9px] text-muted-foreground/70">
          .tracebook
        </span>
        <Tip
          name="every"
          text="journal cadence — write a span every N iterations (1 = all; keeps long sweeps' tracebooks small)"
        >
          <span className="flex shrink-0 items-center gap-1">
            <span className="text-[9px] text-muted-foreground">every</span>
            <Num
              v={loop.trace_every}
              min={1}
              w="w-10"
              onCommit={(n) => setLoop({ trace_every: n })}
            />
          </span>
        </Tip>
      </Row>

      {/* ai row — the routine this node delegates to (notebook's ai
       * pattern). Always visible: it's the one place to pick the
       * agent + prompt that `plan`/`step` fire */}
      <Row label="ai">
        <Tip
          name="enabled"
          text="let an agent steer this blueprint — it expands the prompt into the item list or picks each iteration's bindings and when to stop"
        >
          <input
            type="checkbox"
            className="nodrag h-3.5 w-3.5 shrink-0 accent-primary"
            checked={ai.enabled}
            onChange={(e) => {
              const on = e.target.checked
              apply(tabId, [
                {
                  op: "set_param",
                  id: nodeId,
                  key: "ai",
                  value: { ...ai, enabled: on },
                },
              ])
            }}
          />
        </Tip>
        <Tip name="agent" text="the Agents-panel routine the loop fires">
          <select
            className={cn(
              `${chipCls} min-w-0 flex-1 cursor-pointer bg-background`,
              !ai.agent && "text-muted-foreground",
              !ai.enabled && "cursor-not-allowed opacity-40"
            )}
            value={ai.agent}
            disabled={!ai.enabled}
            onChange={(e) => setAi({ agent: e.target.value })}
          >
          <option value="">← pick agent</option>
          {[...agents]
            .sort((x, y) => Number(y.builtin ?? false) - Number(x.builtin ?? false))
            .map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
                {a.builtin ? " · built-in" : ""}
                {a.enabled ? "" : " (off)"}
              </option>
            ))}
            {ai.agent && !agents.some((a) => a.id === ai.agent) && (
              <option value={ai.agent}>{ai.agent} (gone)</option>
            )}
          </select>
        </Tip>
      </Row>
      {ai.enabled && (
        /* sub-item of `ai` — indented to the checkbox's x offset
         * (px-2 + w-14 label + gap-2 = 72px) so it reads as nested
         * under it; the `prompt` caption sits on top of the field */
        <div className="flex flex-col py-0.5 pl-[72px] pr-2">
          <span className="text-[9px] font-medium uppercase tracking-wide text-muted-foreground/70">
            prompt
          </span>
          <Tip
            name="prompt"
            text="what the agent is asked to produce — it expands this into the item list or picks each iteration's bindings"
          >
            <textarea
              className={`${chipCls} h-auto min-h-6 w-full resize-y bg-background py-0.5 leading-4`}
              rows={2}
              defaultValue={ai.prompt}
              placeholder={
                slots.length > 0
                  ? `pick the next params from results — name inputs (${slots
                      .map((s) => s.title)
                      .join(", ")}) and the agent binds them`
                  : "pick the next params from results — name an input to bind it"
              }
              onBlur={(e) => setAi({ prompt: e.target.value })}
            />
          </Tip>
        </div>
      )}

      {/* optimizer — its own row, not an ai sub-item: the seeded
       * propose-score-select policy works with or without an agent;
       * when ai is on it inherently participates in the rounds */}
      <Row label="optimizer">
        <Tip
          name="policy"
          text="the propose-score-select search — seeded, so a run replays identically"
        >
          <select
            className={cn(
              `${chipCls} w-24 cursor-pointer bg-background`,
              !opt.policy && "text-muted-foreground"
            )}
            value={opt.policy}
            onChange={(e) =>
              setOpt({ policy: e.target.value as OptimizerCfg["policy"] })
            }
          >
            <option value="">off</option>
            <option value="grid">grid</option>
            <option value="random">random</option>
            <option value="evolutionary">evolutionary</option>
            <option value="mcmc">mcmc</option>
          </select>
        </Tip>
        {opt.policy !== "" && (
          <>
            <Tip
              name="seed"
              text="same history + same seed replays the same proposals"
            >
              <span className="flex shrink-0 items-center gap-1">
                <span className="w-11 shrink-0 text-[9px] text-muted-foreground">
                  seed
                </span>
                <Num
                  v={opt.seed}
                  w="w-12"
                  onCommit={(n) => setOpt({ seed: n })}
                />
              </span>
            </Tip>
          </>
        )}
      </Row>
      {opt.policy !== "" && (
        /* sub-item of `optimizer` — same indent as prompt under ai.
         * the search space is declared on the inputs themselves
         * (the ◎ marker + domain field); here just the policy's own
         * knobs — grid/random run on the marked space alone */
        <div className="flex flex-col gap-0.5 py-0.5 pl-[72px] pr-2">
          {opt.tunables.length === 0 && (
            <span className="text-[9px] italic text-muted-foreground/60">
              give a bind row a domain to tune it
            </span>
          )}
          {/* the fitness — weighted terms over mapped outs; energy =
           * Σ(weight × score) and `direction` says which way the sum
           * is better; mcmc/evolutionary can't accept/select without
           * it, grid/random use it to rank results */}
          <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 pt-0.5">
            <Tip
              name="score"
              text="the outs the policy optimizes — energy = Σ(weight × score); search needs it to accept/select; grid/random rank results by it"
            >
              <span className="flex items-center gap-1">
                <span className="w-11 shrink-0 text-[9px] text-muted-foreground">
                  score
                </span>
                <select
                  className={cn(
                    `${chipCls} w-24 cursor-pointer bg-background font-mono`,
                    !opt.scores[0]?.out && "text-muted-foreground"
                  )}
                  value={opt.scores[0]?.out ?? ""}
                  onChange={(e) => setScore0(e.target.value)}
                >
                  <option value="">— out</option>
                  {outNames.map((n) => (
                    <option key={n} value={n}>
                      {n}
                    </option>
                  ))}
                </select>
              </span>
            </Tip>
            {opt.scores.length > 0 && (
              <>
                <Tip name="weight" text="this term's weight in Σ(weight × score)">
                  <input
                    key={`w0@${opt.scores[0]?.weight}`}
                    className={`${chipCls} w-10 shrink-0 text-center font-mono`}
                    defaultValue={opt.scores[0]?.weight ?? 1}
                    onBlur={(e) => {
                      const n = Number(e.target.value)
                      if (e.target.value !== "" && Number.isFinite(n))
                        setScore(0, { weight: n })
                    }}
                    onKeyDown={(e) =>
                      e.key === "Enter" && e.currentTarget.blur()
                    }
                  />
                </Tip>
                <Tip name="direction" text="which way the energy is better">
                  <select
                    className={`${chipCls} cursor-pointer bg-background`}
                    value={opt.direction}
                    onChange={(e) =>
                      setOpt({
                        direction: e.target.value as OptimizerCfg["direction"],
                      })
                    }
                  >
                    <option value="min">min</option>
                    <option value="max">max</option>
                  </select>
                </Tip>
              </>
            )}
            <Tip
              name="add term"
              text="another weighted score term — multi-objective search (Σ over all terms)"
            >
              <button
                className={`${chipCls} border-dashed text-muted-foreground hover:text-foreground`}
                onClick={addScore}
              >
                +
              </button>
            </Tip>
          </div>
          {opt.scores.slice(1).map((t, k) => (
            <div key={k} className="flex items-center gap-1 pt-0.5">
              <select
                className={cn(
                  `${chipCls} w-24 cursor-pointer bg-background font-mono`,
                  !t.out && "text-muted-foreground"
                )}
                value={t.out}
                onChange={(e) => setScore(k + 1, { out: e.target.value })}
              >
                <option value="">— out</option>
                {outNames.map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </select>
              <input
                key={`w${k + 1}@${t.weight}`}
                className={`${chipCls} w-10 shrink-0 text-center font-mono`}
                defaultValue={t.weight}
                onBlur={(e) => {
                  const n = Number(e.target.value)
                  if (e.target.value !== "" && Number.isFinite(n))
                    setScore(k + 1, { weight: n })
                }}
                onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
              />
              <button
                className="nodrag shrink-0 text-muted-foreground/50 hover:text-foreground"
                title="remove term"
                onClick={() => delScore(k + 1)}
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          ))}
          {opt.policy === "mcmc" && (
            <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 pt-0.5">
              <Tip
                name="proposals_per_result"
                text="proposals per step — the best by score, then Metropolis-Hastings accept/reject"
              >
                <span className="flex items-center gap-1">
                  <span className="w-11 shrink-0 text-[9px] text-muted-foreground">
                    props
                  </span>
                  <Num
                    v={opt.mcmc.proposals}
                    min={1}
                    w="w-11"
                    onCommit={(n) =>
                      setOpt({ mcmc: { ...opt.mcmc, proposals: n } })
                    }
                  />
                </span>
              </Tip>
              <Tip
                name="max_temperature"
                text="start of the anneal — higher accepts worse proposals more readily"
              >
                <span className="flex items-center gap-1">
                  <span className="w-11 shrink-0 text-[9px] text-muted-foreground">T</span>
                  <Num
                    v={opt.mcmc.max_temp}
                    min={0.000001}
                    float
                    w="w-16"
                    onCommit={(n) =>
                      setOpt({ mcmc: { ...opt.mcmc, max_temp: n } })
                    }
                  />
                </span>
              </Tip>
              <Tip
                name="min_temperature"
                text="end of the anneal — near-greedy acceptance"
              >
                <span className="flex items-center gap-1">
                  <span className="text-[9px] text-muted-foreground">→</span>
                  <Num
                    v={opt.mcmc.min_temp}
                    min={0.000001}
                    float
                    w="w-16"
                    onCommit={(n) =>
                      setOpt({ mcmc: { ...opt.mcmc, min_temp: n } })
                    }
                  />
                </span>
              </Tip>
              <Tip
                name="temperature_schedule"
                text="the annealing curve from max to min temperature"
              >
                <select
                  className={`${chipCls} cursor-pointer bg-background`}
                  value={opt.mcmc.temp_schedule}
                  onChange={(e) =>
                    setOpt({
                      mcmc: {
                        ...opt.mcmc,
                        temp_schedule: e.target.value as TempSchedule,
                      },
                    })
                  }
                >
                  {(
                    [
                      "exponential",
                      "linear",
                      "cosine",
                      "quadratic",
                      "hinge",
                      "constant",
                    ] as TempSchedule[]
                  ).map((s) => (
                    <option key={s} value={s}>
                      {s}
                    </option>
                  ))}
                </select>
              </Tip>
            </div>
          )}
          {opt.policy === "evolutionary" && (
            <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 pt-0.5">
              <Tip
                name="population_size"
                text="candidates kept in the pool each generation"
              >
                <span className="flex items-center gap-1">
                  <span className="w-11 shrink-0 text-[9px] text-muted-foreground">
                    pop
                  </span>
                  <Num
                    v={opt.evolutionary.population}
                    min={2}
                    w="w-14"
                    onCommit={(n) =>
                      setOpt({
                        evolutionary: {
                          ...opt.evolutionary,
                          population: n,
                        },
                      })
                    }
                  />
                </span>
              </Tip>
              <Tip
                name="elite_fraction"
                text="top slice copied into the next generation untouched"
              >
                <span className="flex items-center gap-1">
                  <span className="w-11 shrink-0 text-[9px] text-muted-foreground">
                    elite
                  </span>
                  <Num
                    v={opt.evolutionary.elite_fraction}
                    min={0}
                    float
                    w="w-14"
                    onCommit={(n) =>
                      setOpt({
                        evolutionary: {
                          ...opt.evolutionary,
                          elite_fraction: n,
                        },
                      })
                    }
                  />
                </span>
              </Tip>
              <Tip
                name="crossover_rate"
                text="chance a child recombines two parents instead of copying one"
              >
                <span className="flex items-center gap-1">
                  <span className="w-11 shrink-0 text-[9px] text-muted-foreground">
                    xover
                  </span>
                  <Num
                    v={opt.evolutionary.crossover_rate}
                    min={0}
                    float
                    w="w-14"
                    onCommit={(n) =>
                      setOpt({
                        evolutionary: {
                          ...opt.evolutionary,
                          crossover_rate: n,
                        },
                      })
                    }
                  />
                </span>
              </Tip>
              <Tip
                name="mutation_rate"
                text="chance each bound value is perturbed in a child"
              >
                <span className="flex items-center gap-1">
                  <span className="w-11 shrink-0 text-[9px] text-muted-foreground">
                    mut
                  </span>
                  <Num
                    v={opt.evolutionary.mutation_rate}
                    min={0}
                    float
                    w="w-14"
                    onCommit={(n) =>
                      setOpt({
                        evolutionary: {
                          ...opt.evolutionary,
                          mutation_rate: n,
                        },
                      })
                    }
                  />
                </span>
              </Tip>
              <Tip
                name="parent_selection"
                text="how parents are picked — tournament: best of k draws; rank: by rank; roulette: by score share"
              >
                <select
                  className={`${chipCls} cursor-pointer bg-background`}
                  value={opt.evolutionary.parent_selection}
                  onChange={(e) =>
                    setOpt({
                      evolutionary: {
                        ...opt.evolutionary,
                        parent_selection: e.target
                          .value as OptimizerCfg["evolutionary"]["parent_selection"],
                      },
                    })
                  }
                >
                  <option value="tournament">tournament</option>
                  <option value="rank">rank</option>
                  <option value="roulette">roulette</option>
                </select>
              </Tip>
            </div>
          )}
        </div>
      )}

      {/* generator — a runbook invoked inside the loop that
       * materializes candidates: the proposer (ai/policy) picks its
       * input params, the runbook builds the actual bind values.
       * `in` maps feed/proposer data onto gen inputs; `out` maps
       * gen outs back onto bind slots (proto's Generator — the
       * proposer decides intent, deterministic code constructs) */}
      <Row label="gen">
        <Tip
          name="enabled"
          text="run a .runbook inside the loop to build candidates — the proposer picks its inputs, the runbook emits the bind values"
        >
          <input
            type="checkbox"
            className="nodrag h-3.5 w-3.5 shrink-0 accent-primary"
            checked={gen.enabled}
            onChange={(e) => setGen({ enabled: e.target.checked })}
          />
        </Tip>
        <Tip
          name="runbook"
          text="the generator .runbook — resolved relative to this runbook like the blueprint's own path"
        >
          <input
            className={cn(
              `${chipCls} min-w-0 flex-1 font-mono`,
              !gen.enabled && "cursor-not-allowed opacity-40"
            )}
            defaultValue={gen.path}
            placeholder="runbook/mutate.runbook"
            disabled={!gen.enabled}
            onBlur={(e) => setGen({ path: e.target.value })}
            onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
          />
        </Tip>
      </Row>
      {gen.enabled && (
        <div className="flex flex-col gap-0.5 py-0.5 pl-[72px] pr-2">
          <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
            <Tip
              name="mode"
              text="materialize: the ai/policy picks gen inputs, the runbook builds each candidate · propose: the runbook IS the proposer, feed is its conditioning · once: run once, its list output zips per-iteration"
            >
              <span className="flex items-center gap-1">
                <span className="w-11 shrink-0 text-[9px] text-muted-foreground">
                  mode
                </span>
                <select
                  className={`${chipCls} w-24 cursor-pointer bg-background`}
                  value={gen.mode}
                  onChange={(e) =>
                    setGen({
                      mode: e.target.value as GeneratorCfg["mode"],
                    })
                  }
                >
                  <option value="materialize">materialize</option>
                  <option value="propose">propose</option>
                  <option value="once">once</option>
                </select>
              </span>
            </Tip>
            <Tip
              name="feed"
              text="what the generator sees each iteration — proposer: the ai/policy's picks · best/last/history: campaign rows · none: de-novo (iteration index only)"
            >
              <span className="flex items-center gap-1">
                <span className="w-11 shrink-0 text-[9px] text-muted-foreground">
                  feed
                </span>
                <select
                  className={`${chipCls} w-20 cursor-pointer bg-background`}
                  value={gen.feed}
                  onChange={(e) =>
                    setGen({
                      feed: e.target.value as GeneratorCfg["feed"],
                    })
                  }
                >
                  <option value="proposer">proposer</option>
                  <option value="best">best</option>
                  <option value="last">last</option>
                  <option value="history">history</option>
                  <option value="none">none</option>
                </select>
              </span>
            </Tip>
            <Tip
              name="on empty"
              text="empty generator output — stop seals the loop; skip records a rejected row and continues"
            >
              <span className="flex items-center gap-1">
                <span className="w-11 shrink-0 text-[9px] text-muted-foreground">
                  empty
                </span>
                <select
                  className={`${chipCls} w-16 cursor-pointer bg-background`}
                  value={gen.on_empty}
                  onChange={(e) =>
                    setGen({
                      on_empty: e.target
                        .value as GeneratorCfg["on_empty"],
                    })
                  }
                >
                  <option value="stop">stop</option>
                  <option value="skip">skip</option>
                </select>
              </span>
            </Tip>
          </div>

          {/* in map — feed/proposer data onto the generator's input
           * slots */}
          <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
            <span className="w-11 shrink-0 text-[9px] font-medium uppercase tracking-wide text-muted-foreground/70">
              in
            </span>
            {gen.in.map((m, i) => (
              <span key={i} className="flex items-center gap-0.5">
                <Tip
                  name="in slot"
                  text="which input slot inside the generator runbook — its iface slot (node.port)"
                >
                  <input
                    className={`${chipCls} w-28 font-mono`}
                    defaultValue={m.slot}
                    placeholder="gen slot"
                    onBlur={(e) =>
                      setGen({
                        in: gen.in.map((x, j) =>
                          j === i ? { ...x, slot: e.target.value } : x
                        ),
                      })
                    }
                    onKeyDown={(e) =>
                      e.key === "Enter" && e.currentTarget.blur()
                    }
                  />
                </Tip>
                <Tip
                  name="from"
                  text="where this input's value comes from — the feed payload, the iteration index, a literal, or a bound slot's last value"
                >
                  <select
                    className={`${chipCls} w-20 cursor-pointer bg-background`}
                    value={m.from}
                    onChange={(e) =>
                      setGen({
                        in: gen.in.map((x, j) =>
                          j === i ? { ...x, from: e.target.value } : x
                        ),
                      })
                    }
                  >
                    <option value="feed">feed</option>
                    <option value="iteration">iter</option>
                    <option value="literal">literal</option>
                    {loop.binds
                      .map((b) => b.slot)
                      .filter(Boolean)
                      .map((s) => (
                        <option key={s} value={`bindings:${s}`}>
                          {s}
                        </option>
                      ))}
                  </select>
                </Tip>
                {m.from === "literal" && (
                  <Tip
                    name="literal"
                    text="the literal value injected into this input"
                  >
                    <input
                      className={`${chipCls} w-20 font-mono`}
                      defaultValue={m.value ?? ""}
                      placeholder="value"
                      onBlur={(e) =>
                        setGen({
                          in: gen.in.map((x, j) =>
                            j === i
                              ? { ...x, value: e.target.value }
                              : x
                          ),
                        })
                      }
                      onKeyDown={(e) =>
                        e.key === "Enter" && e.currentTarget.blur()
                      }
                    />
                  </Tip>
                )}
                <button
                  className="nodrag shrink-0 text-muted-foreground/50 hover:text-foreground"
                  title="remove input"
                  onClick={() =>
                    setGen({ in: gen.in.filter((_, j) => j !== i) })
                  }
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            ))}
            <button
              className="nodrag flex h-5 items-center gap-1 rounded-md border border-dashed border-border/60 px-1.5 text-[10px] text-muted-foreground transition-colors hover:border-primary/50 hover:text-foreground"
              title="add a generator input"
              onClick={() =>
                setGen({
                  in: [...gen.in, { slot: "", from: "feed" }],
                })
              }
            >
              <Plus className="h-3 w-3" />
              in
            </button>
          </div>

          {/* out map — generator outs onto bind slots */}
          <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
            <span className="w-11 shrink-0 text-[9px] font-medium uppercase tracking-wide text-muted-foreground/70">
              out
            </span>
            {gen.out.map((m, i) => (
              <span key={i} className="flex items-center gap-0.5">
                <Tip
                  name="out port"
                  text="which out port inside the generator runbook carries the candidate"
                >
                  <input
                    className={`${chipCls} w-28 font-mono`}
                    defaultValue={m.port}
                    placeholder="gen out port"
                    onBlur={(e) =>
                      setGen({
                        out: gen.out.map((x, j) =>
                          j === i ? { ...x, port: e.target.value } : x
                        ),
                      })
                    }
                    onKeyDown={(e) =>
                      e.key === "Enter" && e.currentTarget.blur()
                    }
                  />
                </Tip>
                <Tip
                  name="to bind"
                  text="which bind slot the candidate fills"
                >
                  <select
                    className={cn(
                      `${chipCls} w-28 cursor-pointer bg-background`,
                      !m.to && "text-muted-foreground"
                    )}
                    value={m.to}
                    onChange={(e) =>
                      setGen({
                        out: gen.out.map((x, j) =>
                          j === i ? { ...x, to: e.target.value } : x
                        ),
                      })
                    }
                  >
                    <option value="">→ bind</option>
                    {loop.binds
                      .map((b) => b.slot)
                      .filter(Boolean)
                      .map((s) => (
                        <option key={s} value={s}>
                          {s}
                        </option>
                      ))}
                  </select>
                </Tip>
                <button
                  className="nodrag shrink-0 text-muted-foreground/50 hover:text-foreground"
                  title="remove output"
                  onClick={() =>
                    setGen({ out: gen.out.filter((_, j) => j !== i) })
                  }
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            ))}
            <button
              className="nodrag flex h-5 items-center gap-1 rounded-md border border-dashed border-border/60 px-1.5 text-[10px] text-muted-foreground transition-colors hover:border-primary/50 hover:text-foreground"
              title="add a generator output"
              onClick={() =>
                setGen({
                  out: [...gen.out, { port: "", to: "" }],
                })
              }
            >
              <Plus className="h-3 w-3" />
              out
            </button>
          </div>
          {gen.out.length === 0 && (
            <span className="text-[9px] italic text-muted-foreground/60">
              no out map — the generator's output never reaches a bind
            </span>
          )}
        </div>
      )}

      <Row label="bind">
        <Tip
          name="binds"
          text={
            ai.enabled
              ? "declared binds constrain the agent — it proposes inside each domain; undeclared slots stay free"
              : "the inputs each iteration binds — wired lists zip in lockstep, the optimizer proposes the set"
          }
        >
          <button
            className="nodrag flex h-5 items-center gap-1 rounded-md border border-dashed border-border/60 px-1.5 text-[10px] text-muted-foreground transition-colors hover:border-primary/50 hover:text-foreground"
            title={
              ai.enabled
                ? "add a bind — the agent proposes inside its domain; unbound slots stay free"
                : "add a bind — wired lists zip in lockstep, the optimizer proposes the set"
            }
            onClick={() =>
              setLoop({
                binds: [...loop.binds, { slot: "", name: "" }],
              })
            }
          >
            <Plus className="h-3 w-3" />
            add
          </button>
        </Tip>
        <span className="min-w-0 flex-1 truncate text-[9px] italic text-muted-foreground/60">
          {loop.binds.length === 0
            ? ai.enabled
              ? "agent binds freely — add a bind to constrain"
              : "nothing bound — iters runs"
            : ""}
        </span>
      </Row>
      {loop.binds.length > 0 && (
        <div className="flex flex-col pl-[72px] pr-2">
          {loop.binds.map((b, i) => (
            <div key={i} className="flex items-center gap-1 py-0.5">
              <Tip
                name="slot"
                text="which input inside the blueprint each value binds to"
              >
                <select
                  className={cn(
                    `${chipCls} w-28 cursor-pointer bg-background`,
                    !b.slot && "text-muted-foreground"
                  )}
                  value={b.slot}
                  onChange={(e) => {
                    const next = e.target.value
                    setLoop({
                      binds: loop.binds.map((x, j) =>
                        j === i ? { ...x, slot: next } : x
                      ),
                    })
                    /* the domain follows the row — retarget the
                     * tunable instead of leaving it searching a slot
                     * nothing binds anymore */
                    if (b.slot && b.slot !== next && tunableFor(b.slot)) {
                      setOpt({
                        tunables: opt.tunables.map((t) =>
                          t.target === b.slot ? { ...t, target: next } : t
                        ),
                      })
                    }
                  }}
                >
                  <option value="">→ slot</option>
                  {slots.map((s) => (
                    <option key={s.slot} value={s.slot}>
                      {s.title}·{s.port}
                    </option>
                  ))}
                </select>
              </Tip>
              <Tip
                name="name"
                text="the name it binds inside the blueprint — blank uses the slot's own name"
              >
                <input
                  className={`${chipCls} min-w-0 flex-1 font-mono`}
                  defaultValue={b.name}
                  placeholder={`bind name — e.g. smiles (default: ${b.slot || "slot"})`}
                  onBlur={(e) =>
                    setLoop({
                      binds: loop.binds.map((x, j) =>
                        j === i ? { ...x, name: e.target.value } : x
                      ),
                    })
                  }
                  onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
                />
              </Tip>
              {!domainShown(b.slot) ? (
                <Tip
                  name="fed"
                  text={`already fed by ${feedFor(b.slot)} — a wired list zips it per-iteration, a const or scalar stays fixed`}
                >
                  <span
                    className={`${chipCls} w-16 shrink-0 truncate text-center text-muted-foreground`}
                  >
                    {feedFor(b.slot)}
                  </span>
                </Tip>
              ) : (
              <Tip
                name="domain"
                text={
                  ai.enabled
                    ? "the space each proposal must stay inside — bounds the agent's picks; blank = free"
                    : "the search space the optimizer proposes from — blank = not tuned; list/range/iter/seq"
                }
              >
                <select
                  className={cn(
                    `${chipCls} w-16 shrink-0 cursor-pointer bg-background`,
                    !domainKind(tunableFor(b.slot)) && "text-muted-foreground"
                  )}
                  value={domainKind(tunableFor(b.slot))}
                  disabled={!b.slot}
                  title={!b.slot ? "pick a slot first" : undefined}
                  onChange={(e) =>
                    setDomainKind(b.slot, e.target.value as DomainKind)
                  }
                >
                  <option value="">—</option>
                  <option value="values">list</option>
                  <option value="range">range</option>
                  <option value="iter">iter</option>
                  <option value="seq">seq</option>
                </select>
              </Tip>
              )}
              {domainShown(b.slot) && domainKind(tunableFor(b.slot)) === "values" && (
                <Tip
                  name="domain values"
                  text="the candidate list the policy enumerates — one bound value per iteration"
                >
                  <ValuesListEditor
                    values={tunableFor(b.slot)?.values ?? []}
                    onChange={(v) => setValues(b.slot, v)}
                  />
                </Tip>
              )}
              {domainShown(b.slot) && domainKind(tunableFor(b.slot)) === "range" && (
                <Tip
                  name="domain value"
                  text="a min..max range"
                >
                  <input
                    key={`${b.slot}@${tunableText(tunableFor(b.slot))}`}
                    className={`${chipCls} w-20 shrink-0 font-mono`}
                    defaultValue={tunableText(tunableFor(b.slot))}
                    placeholder="0..1"
                    onBlur={(e) => {
                      if (b.slot) setTunable(b.slot, e.target.value)
                    }}
                    onKeyDown={(e) =>
                      e.key === "Enter" && e.currentTarget.blur()
                    }
                  />
                </Tip>
              )}
              {domainShown(b.slot) && domainKind(tunableFor(b.slot)) === "seq" &&
                tunableFor(b.slot)?.seq && (
                  <SeqPatternEditor
                    value={tunableFor(b.slot)!.seq!}
                    onChange={(p) => setDomainSeq(b.slot, p)}
                  />
                )}
              <button
                className="nodrag shrink-0 text-muted-foreground/50 hover:text-foreground"
                title="remove bind"
                onClick={() => {
                  setLoop({ binds: loop.binds.filter((_, j) => j !== i) })
                  /* drop the row's domain too — an orphaned tunable
                   * would keep proposing for a slot nothing binds */
                  if (tunableFor(b.slot)) {
                    setOpt({
                      tunables: opt.tunables.filter(
                        (t) => t.target !== b.slot
                      ),
                    })
                  }
                }}
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          ))}
        </div>
      )}

        <Row label="fan">
          <Tip
            name="parallel"
            text={loop.parallel ? "fan iterations out" : "run iterations in order"}
          >
            <button
              className={cn(
                "nodrag h-4 w-8 shrink-0 rounded-full transition-colors",
                loop.parallel ? "bg-primary" : "bg-muted"
              )}
              onClick={() => setLoop({ parallel: !loop.parallel })}
            >
              <span
                className={cn(
                  "block h-3 w-3 rounded-full bg-background transition-transform",
                  loop.parallel ? "translate-x-4" : "translate-x-0.5"
                )}
              />
            </button>
          </Tip>
          <Tip name="xargs" text="max iterations in flight at once">
            <span className="flex shrink-0 items-center gap-1">
              <span
                className={cn(
                  "w-11 shrink-0 text-[9px] font-medium text-muted-foreground",
                  !loop.parallel && "opacity-40"
                )}
              >
                xargs
              </span>
              <Num
                v={loop.xargs}
                min={1}
                w="w-12"
                disabled={!loop.parallel}
                onCommit={(n) => setLoop({ xargs: n })}
              />
            </span>
          </Tip>
          <span className="text-[9px] text-muted-foreground/60">×</span>
          <Tip
            name="batch"
            text="items per iteration — >1 binds a list to the item slot"
          >
            <span className="flex shrink-0 items-center gap-1">
              <span className="w-11 shrink-0 text-[9px] text-muted-foreground">batch</span>
              <Num v={loop.batch} min={1} w="w-12" onCommit={(n) => setLoop({ batch: n })} />
            </span>
          </Tip>
          <Tip
            name="on_error"
            text="stop aborts on first failure; continue collects what it can"
          >
            <span className="flex shrink-0 items-center gap-1">
              <span className="w-11 shrink-0 text-[9px] text-muted-foreground">on error</span>
              <select
                className={`${chipCls} cursor-pointer bg-background`}
                value={loop.on_error}
                onChange={(e) =>
                  setLoop({ on_error: e.target.value as LoopCfg["on_error"] })
                }
              >
                <option value="stop">stop</option>
                <option value="continue">continue</option>
              </select>
            </span>
          </Tip>
        </Row>

        <Row label="stop when">
          <Tip
            name="combine"
            text="all: every condition must hold to stop (AND); any: the first that holds ends the loop (OR)"
          >
            <select
              className={`${chipCls} cursor-pointer bg-background`}
              value={loop.combine}
              onChange={(e) =>
                setLoop({ combine: e.target.value as LoopCfg["combine"] })
              }
            >
              <option value="all">all</option>
              <option value="any">any</option>
            </select>
          </Tip>
          <button
            className="nodrag flex h-5 items-center gap-1 rounded-md border border-dashed border-border/60 px-1.5 text-[10px] text-muted-foreground transition-colors hover:border-primary/50 hover:text-foreground"
            title="deterministic conditions over iteration results — the loop ends when they hold; free, evaluated before any agent call"
            onClick={() =>
              setLoop({
                rules: [...loop.rules, { slot: "", op: "<", value: "" }],
              })
            }
          >
            <Plus className="h-3 w-3" />
            add
          </button>
        </Row>
      {loop.rules.length > 0 && (
        /* sub-section of `stop when` — indented to the row's control
         * offset so the conditions read as nested under it */
        <div className="flex flex-col pl-[72px] pr-2">
          {loop.rules.map((r, i) => (
            <div key={i} className="flex items-center gap-1 py-0.5">
              <Tip name="slot" text="result column this condition reads — the mapped outs">
                <select
                  className={`${chipCls} w-28 cursor-pointer bg-background font-mono`}
                  value={r.slot}
                  onChange={(e) => setRule(i, { slot: e.target.value })}
                >
                  <option value="">slot</option>
                  {/* the mapped outs, plus the stored value when it
                   * isn't one (a renamed out) so it doesn't blank */}
                  {[...new Set([...outNames, ...(r.slot ? [r.slot] : [])])].map(
                    (n) => (
                      <option key={n} value={n}>
                        {n}
                      </option>
                    )
                  )}
                </select>
              </Tip>
              <Tip name="op" text="comparison — <,<=,>,>= are numeric; ==,!=,contains match any value">
                <select
                  className={`${chipCls} cursor-pointer bg-background`}
                  value={r.op}
                  onChange={(e) => setRule(i, { op: e.target.value })}
                >
                  {RULE_OPS.map((o) => (
                    <option key={o} value={o}>
                      {o}
                    </option>
                  ))}
                </select>
              </Tip>
              <Tip
                name="value"
                text="typed — numeric text stores a number, true/false a boolean, anything else a string"
              >
                <input
                  className={`${chipCls} min-w-0 flex-1 font-mono`}
                  defaultValue={String(r.value)}
                  placeholder="value"
                  onBlur={(e) => {
                    const v = e.target.value.trim()
                    const n = Number(v)
                    setRule(i, {
                      value:
                        v === "true" || v === "false"
                          ? v === "true"
                          : v !== "" && !Number.isNaN(n)
                            ? n
                            : v,
                    })
                  }}
                  onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
                />
              </Tip>
              <Tip
                name="action"
                text="stop: end the whole loop · reject: this candidate fails cheap — worst score, skip the rest of its body eval"
              >
                <select
                  className={`${chipCls} shrink-0 cursor-pointer bg-background`}
                  value={r.action ?? "stop"}
                  onChange={(e) =>
                    setRule(i, {
                      action: e.target.value as LoopRule["action"],
                    })
                  }
                >
                  <option value="stop">stop</option>
                  <option value="reject">reject</option>
                </select>
              </Tip>
              <button
                className="nodrag shrink-0 rounded p-0.5 text-muted-foreground/60 transition-colors hover:bg-accent hover:text-foreground"
                title="remove rule"
                onClick={() =>
                  setLoop({ rules: loop.rules.filter((_, j) => j !== i) })
                }
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          ))}
        </div>
      )}

        <Row label="budget">
          <Tip
            name="max_iterations"
            text="hard cap on iterations — also the run count when nothing else drives the loop"
          >
            <span className="flex shrink-0 items-center gap-1">
              <span className="w-11 shrink-0 text-[9px] text-muted-foreground">iters</span>
              <Num
                v={loop.max_iterations}
                min={1}
                w="w-14"
                onCommit={(n) => setLoop({ max_iterations: n })}
              />
            </span>
          </Tip>
          <Tip
            name="max_llm_calls"
            text="cap on agent calls — only counts when a routine is involved"
          >
            <span className="flex shrink-0 items-center gap-1">
              <span
                className={cn(
                  "text-[9px] text-muted-foreground",
                  !needsAgent && "opacity-40"
                )}
              >
                llm
              </span>
              <Num
                v={loop.max_llm_calls}
                min={1}
                w="w-14"
                disabled={!needsAgent}
                onCommit={(n) => setLoop({ max_llm_calls: n })}
              />
            </span>
          </Tip>
          <Tip
            name="keep"
            text="result pool — top-N iterations ranked by score, exposed on the `best` plug (stage chaining feeds it into the next loop's seeds); 0 = off"
          >
            <span className="flex shrink-0 items-center gap-1">
              <span className="text-[9px] text-muted-foreground">keep</span>
              <Num
                v={loop.keep}
                min={0}
                w="w-10"
                onCommit={(n) => setLoop({ keep: n })}
              />
            </span>
          </Tip>
          <Tip
            name="seeds"
            text="starting population — a previous loop's results/best artifact seeds this run (stage chaining); blank = cold start"
          >
            <span className="flex shrink-0 items-center gap-1">
              <span className="text-[9px] text-muted-foreground">seeds</span>
              <select
                className={cn(
                  `${chipCls} w-24 cursor-pointer bg-background`,
                  !loop.seeds && "text-muted-foreground"
                )}
                value={loop.seeds}
                onChange={(e) => setLoop({ seeds: e.target.value })}
              >
                <option value="">—</option>
                {seedNodes.map((n) => (
                  <option key={n.id} value={n.id}>
                    {n.label ?? n.id}
                  </option>
                ))}
              </select>
            </span>
          </Tip>
        </Row>
        </>
      )}
    </div>
    </TooltipProvider>
  )
}

/* the `seq` domain editor — a chip-strip of fixed/variable spans the
 * optimizer proposes against. Fixed spans are constants in every
 * proposal; `var` spans (fixed-length) are the search space. The
 * bound value is always the joined string; one bind = one molecule
 * per iteration. */
const SEQ_STRATEGIES: { id: string; label: string }[] = [
  { id: "random-nt", label: "random-nt" },
  { id: "codon", label: "codon" },
  { id: "kmer", label: "kmer" },
  { id: "random-aa", label: "random-aa" },
]

function SeqPatternEditor({
  value,
  onChange,
}: {
  value: SeqPattern
  onChange: (p: SeqPattern) => void
}) {
  const container = usePortalContainer()
  const [hoverIdx, setHoverIdx] = useState<number | null>(null)
  const spans = value.spans
  const setSpans = (next: SeqSpan[]) => onChange({ ...value, spans: next })
  const setSpan = (i: number, patch: Partial<SeqSpan>) =>
    setSpans(spans.map((s, j) => (j === i ? { ...s, ...patch } : s)))
  const addSpan = (kind: "fixed" | "var") =>
    setSpans([
      ...spans,
      kind === "fixed"
        ? { kind, seq: "" }
        : { kind, name: "", len: 50, strategy: "random-nt" },
    ])
  /* row order IS the sequence order — left to right in the joined
   * molecule, so reorder swaps neighbours */
  const moveSpan = (i: number, dir: -1 | 1) => {
    const j = i + dir
    if (j < 0 || j >= spans.length) return
    const next = spans.slice()
    ;[next[i], next[j]] = [next[j], next[i]]
    setSpans(next)
  }
  const joinedLen = spans.reduce(
    (n, s) => n + (s.kind === "fixed" ? (s.seq ?? "").length : (s.len ?? 0)),
    0
  )
  return (
    <PopoverPrimitive.Root>
      <PopoverPrimitive.Trigger
        className={`${chipCls} nodrag shrink-0 cursor-pointer font-mono`}
        title="edit the sequence pattern — fixed + variable spans"
      >
        {value.alphabet}·{joinedLen}
      </PopoverPrimitive.Trigger>
      <PopoverPrimitive.Portal container={container}>
        <PopoverPrimitive.Content
          align="end"
          sideOffset={4}
          onOpenAutoFocus={(e) => e.preventDefault()}
          className="nodrag z-50 w-[400px] rounded-lg bg-popover p-2 text-[10px] text-popover-foreground shadow-md ring-1 ring-foreground/10"
        >
          <div className="flex items-center gap-1 pb-1">
            <span className="text-[9px] text-muted-foreground">alphabet</span>
            <select
              className={`${chipCls} cursor-pointer bg-background`}
              value={value.alphabet}
              onChange={(e) =>
                onChange({
                  ...value,
                  alphabet: e.target.value as SeqPattern["alphabet"],
                })
              }
            >
              <option value="dna">dna</option>
              <option value="rna">rna</option>
              <option value="protein">protein</option>
              <option value="custom">custom</option>
            </select>
            {value.alphabet === "custom" && (
              <input
                className={`${chipCls} w-24 font-mono`}
                placeholder="ACGTN…"
                defaultValue={value.custom_chars ?? ""}
                onBlur={(e) =>
                  onChange({ ...value, custom_chars: e.target.value })
                }
                onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
              />
            )}
            <span className="ml-auto font-mono text-[9px] text-muted-foreground">
              {joinedLen} bp
            </span>
          </div>
          {/* the cassette preview — spans in order, left to right;
           *  var spans highlighted so the mutable regions read at a
           *  glance */}
          {spans.length > 0 && (
            <div className="flex flex-wrap items-center gap-0.5 rounded-md bg-muted/30 px-1 py-1">
              {spans.map((s, i) => (
                <span
                  key={i}
                  className={cn(
                    "max-w-24 truncate rounded border px-1 py-px font-mono text-[9px] transition-shadow",
                    s.kind === "var"
                      ? "border-amber-500/50 bg-amber-500/10 text-amber-700 dark:text-amber-300"
                      : "border-border/60 bg-background text-muted-foreground",
                    hoverIdx === i && "ring-1 ring-foreground/30"
                  )}
                  title={
                    s.kind === "fixed"
                      ? (s.seq ?? "")
                      : `${s.name || "var"} · ${s.len ?? 0} bp · ${s.strategy ?? "random-nt"}`
                  }
                >
                  {s.kind === "fixed"
                    ? (s.seq ?? "").slice(0, 10) +
                      ((s.seq ?? "").length > 10 ? "…" : "")
                    : `${s.name || "var"}·${s.len ?? 0}`}
                </span>
              ))}
            </div>
          )}
          {spans.map((s, i) => (
            <div
              key={i}
              className="-mx-1 flex flex-col rounded-md px-1 transition-colors hover:bg-muted/50 focus-within:bg-muted/50"
              onMouseEnter={() => setHoverIdx(i)}
              onMouseLeave={() => setHoverIdx(null)}
            >
              <div className="flex items-center gap-1 py-0.5">
                <span
                  className={cn(
                    "w-7 shrink-0 text-[9px] uppercase",
                    s.kind === "var"
                      ? "text-amber-600 dark:text-amber-400"
                      : "text-muted-foreground"
                  )}
                >
                  {s.kind === "fixed" ? "fix" : "var"}
                </span>
                {s.kind === "fixed" ? (
                  <input
                    className={`${chipCls} min-w-0 flex-1 font-mono`}
                    placeholder="ATGC…"
                    defaultValue={s.seq ?? ""}
                    onBlur={(e) => setSpan(i, { seq: e.target.value })}
                    onKeyDown={(e) =>
                      e.key === "Enter" && e.currentTarget.blur()
                    }
                  />
                ) : (
                  <>
                    <input
                      className={`${chipCls} w-16 shrink-0 font-mono`}
                      placeholder="name"
                      defaultValue={s.name ?? ""}
                      onBlur={(e) => setSpan(i, { name: e.target.value })}
                      onKeyDown={(e) =>
                        e.key === "Enter" && e.currentTarget.blur()
                      }
                    />
                    <input
                      className={`${chipCls} w-12 shrink-0 text-center font-mono`}
                      placeholder="len"
                      defaultValue={s.len ?? ""}
                      onBlur={(e) => {
                        const n = Number(e.target.value)
                        if (Number.isFinite(n) && n > 0)
                          setSpan(i, { len: Math.floor(n) })
                      }}
                      onKeyDown={(e) =>
                        e.key === "Enter" && e.currentTarget.blur()
                      }
                    />
                    <select
                      className={`${chipCls} min-w-0 flex-1 cursor-pointer bg-background`}
                      value={s.strategy ?? "random-nt"}
                      onChange={(e) =>
                        setSpan(i, { strategy: e.target.value })
                      }
                    >
                      {SEQ_STRATEGIES.map((st) => (
                        <option key={st.id} value={st.id}>
                          {st.label}
                        </option>
                      ))}
                    </select>
                  </>
                )}
                <button
                  className="nodrag shrink-0 text-muted-foreground/50 hover:text-foreground disabled:opacity-20"
                  title="move up in the sequence"
                  disabled={i === 0}
                  onClick={() => moveSpan(i, -1)}
                >
                  <ArrowUp className="h-3 w-3" />
                </button>
                <button
                  className="nodrag shrink-0 text-muted-foreground/50 hover:text-foreground disabled:opacity-20"
                  title="move down in the sequence"
                  disabled={i === spans.length - 1}
                  onClick={() => moveSpan(i, 1)}
                >
                  <ArrowDown className="h-3 w-3" />
                </button>
                <button
                  className="nodrag shrink-0 text-muted-foreground/50 hover:text-foreground"
                  title="remove span"
                  onClick={() => setSpans(spans.filter((_, j) => j !== i))}
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
              {s.kind === "var" && (
                <>
                  <div className="flex items-center gap-1 pb-0.5 pl-8">
                    <span className="text-[9px] text-muted-foreground">seed</span>
                    <input
                      className={`${chipCls} min-w-0 flex-1 font-mono`}
                      placeholder="start seq — blank = de novo"
                      defaultValue={s.seed_seq ?? ""}
                      onBlur={(e) => setSpan(i, { seed_seq: e.target.value })}
                      onKeyDown={(e) =>
                        e.key === "Enter" && e.currentTarget.blur()
                      }
                    />
                    {/* rate and mut are mutually exclusive — typing
                     *  one clears the other (proto's num_mutations
                     *  vs mask_fraction) */}
                    <Tip
                      name="rate"
                      text="fraction of the span mutated per proposal — exclusive with mut"
                    >
                      <span className="text-[9px] text-muted-foreground">rate</span>
                    </Tip>
                    <input
                      /* remount when the sibling clears so the
                       * emptied field actually shows blank */
                      key={`rate@${s.mut ?? ""}`}
                      className={`${chipCls} w-10 shrink-0 text-center font-mono`}
                      placeholder="0.1"
                      defaultValue={s.rate ?? ""}
                      onBlur={(e) => {
                        const n = Number(e.target.value)
                        setSpan(i, {
                          rate:
                            e.target.value === "" || !Number.isFinite(n)
                              ? undefined
                              : n,
                          mut: e.target.value === "" ? s.mut : undefined,
                        })
                      }}
                      onKeyDown={(e) =>
                        e.key === "Enter" && e.currentTarget.blur()
                      }
                    />
                    <Tip
                      name="mut"
                      text="exact positions mutated per proposal — exclusive with rate"
                    >
                      <span className="text-[9px] text-muted-foreground">mut</span>
                    </Tip>
                    <input
                      key={`mut@${s.rate ?? ""}`}
                      className={`${chipCls} w-10 shrink-0 text-center font-mono`}
                      placeholder="3"
                      defaultValue={s.mut ?? ""}
                      onBlur={(e) => {
                        const n = Number(e.target.value)
                        setSpan(i, {
                          mut:
                            e.target.value === "" || !Number.isFinite(n)
                              ? undefined
                              : Math.max(1, Math.floor(n)),
                          rate: e.target.value === "" ? s.rate : undefined,
                        })
                      }}
                      onKeyDown={(e) =>
                        e.key === "Enter" && e.currentTarget.blur()
                      }
                    />
                  </div>
                  <div className="flex items-center gap-1 pb-0.5 pl-8">
                    <Tip
                      name="exclude"
                      text="characters removed from the mutation alphabet — e.g. C forbids cysteine"
                    >
                      <span className="text-[9px] text-muted-foreground">
                        exclude
                      </span>
                    </Tip>
                    <input
                      className={`${chipCls} w-14 shrink-0 font-mono`}
                      placeholder="C"
                      defaultValue={s.exclude ?? ""}
                      onBlur={(e) =>
                        setSpan(i, {
                          exclude: e.target.value || undefined,
                        })
                      }
                      onKeyDown={(e) =>
                        e.key === "Enter" && e.currentTarget.blur()
                      }
                    />
                    {s.strategy === "codon" && (
                      <>
                        <Tip
                          name="scheme"
                          text="degenerate-codon scheme — biases the sampled amino acids (library realism)"
                        >
                          <span className="text-[9px] text-muted-foreground">
                            scheme
                          </span>
                        </Tip>
                        <select
                          className={`${chipCls} w-20 shrink-0 cursor-pointer bg-background`}
                          value={s.scheme ?? "UNIFORM"}
                          onChange={(e) =>
                            setSpan(i, { scheme: e.target.value })
                          }
                        >
                          {[
                            "UNIFORM",
                            "NNN",
                            "NNK",
                            "NNS",
                            "NDT",
                            "DBK",
                            "NRT",
                          ].map((sc) => (
                            <option key={sc} value={sc}>
                              {sc}
                            </option>
                          ))}
                        </select>
                      </>
                    )}
                  </div>
                </>
              )}
            </div>
          ))}
          <div className="flex items-center gap-1 pt-1">
            <button
              className={`${chipCls} border-dashed text-muted-foreground hover:text-foreground`}
              onClick={() => addSpan("fixed")}
            >
              + fixed
            </button>
            <button
              className={`${chipCls} border-dashed text-muted-foreground hover:text-foreground`}
              onClick={() => addSpan("var")}
            >
              + var
            </button>
            <span className="ml-auto text-[9px] text-muted-foreground">
              fixed spans are constants; var spans get mutated
            </span>
          </div>
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  )
}

/* the `list` domain editor — the values a grid/random policy
 * enumerates (or the bound an agent's picks must stay inside).
 * Rows edit inline; the bulk box pastes a whole list at once
 * (newline- or comma-separated). Numbers coerce — a SMILES stays a
 * string, "8" becomes the int. */
function ValuesListEditor({
  values,
  onChange,
}: {
  values: unknown[]
  onChange: (v: unknown[]) => void
}) {
  const container = usePortalContainer()
  const [bulk, setBulk] = useState("")
  const coerce = (raw: string) => {
    const n = Number(raw)
    return raw !== "" && !Number.isNaN(n) ? n : raw
  }
  const setVal = (i: number, raw: string) =>
    onChange(values.map((v, j) => (j === i ? coerce(raw) : v)))
  const move = (i: number, dir: -1 | 1) => {
    const j = i + dir
    if (j < 0 || j >= values.length) return
    const next = values.slice()
    ;[next[i], next[j]] = [next[j], next[i]]
    onChange(next)
  }
  return (
    <PopoverPrimitive.Root>
      <PopoverPrimitive.Trigger
        className={`${chipCls} nodrag shrink-0 cursor-pointer font-mono`}
        title="edit the candidate list — one bound value per iteration"
      >
        {values.length} value{values.length === 1 ? "" : "s"}
      </PopoverPrimitive.Trigger>
      <PopoverPrimitive.Portal container={container}>
        <PopoverPrimitive.Content
          align="end"
          sideOffset={4}
          onOpenAutoFocus={(e) => e.preventDefault()}
          className="nodrag z-50 w-[380px] rounded-lg bg-popover p-2 text-[10px] text-popover-foreground shadow-md ring-1 ring-foreground/10"
        >
          <div className="pb-1 text-[9px] text-muted-foreground">
            {values.length} candidate{values.length === 1 ? "" : "s"} —
            one bound value per iteration
          </div>
          <div className="max-h-48 overflow-y-auto">
            {values.map((v, i) => (
              <div key={`${i}#${String(v)}`} className="flex items-center gap-1 py-px">
                <span className="w-5 shrink-0 text-right font-mono text-[9px] text-muted-foreground">
                  {i}
                </span>
                <input
                  className={`${chipCls} min-w-0 flex-1 font-mono`}
                  defaultValue={String(v)}
                  onBlur={(e) => setVal(i, e.target.value)}
                  onKeyDown={(e) =>
                    e.key === "Enter" && e.currentTarget.blur()
                  }
                />
                <button
                  className="nodrag shrink-0 text-muted-foreground/50 hover:text-foreground disabled:opacity-20"
                  title="move up"
                  disabled={i === 0}
                  onClick={() => move(i, -1)}
                >
                  <ArrowUp className="h-3 w-3" />
                </button>
                <button
                  className="nodrag shrink-0 text-muted-foreground/50 hover:text-foreground disabled:opacity-20"
                  title="move down"
                  disabled={i === values.length - 1}
                  onClick={() => move(i, 1)}
                >
                  <ArrowDown className="h-3 w-3" />
                </button>
                <button
                  className="nodrag shrink-0 text-muted-foreground/50 hover:text-foreground"
                  title="remove"
                  onClick={() =>
                    onChange(values.filter((_, j) => j !== i))
                  }
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            ))}
          </div>
          <div className="flex items-center gap-1 pt-1">
            <button
              className={`${chipCls} border-dashed text-muted-foreground hover:text-foreground`}
              onClick={() => onChange([...values, ""])}
            >
              + add
            </button>
          </div>
          <div className="mt-1 border-t border-border/60 pt-1">
            <textarea
              className={`${chipCls} h-auto min-h-8 w-full resize-y bg-background py-0.5 font-mono leading-4`}
              rows={3}
              placeholder="paste a whole list — one per line or comma-separated"
              value={bulk}
              onChange={(e) => setBulk(e.target.value)}
            />
            <button
              className={`${chipCls} mt-0.5 text-muted-foreground hover:text-foreground disabled:opacity-40`}
              disabled={!bulk.trim()}
              onClick={() => {
                const items = bulk
                  .split(/[\n,]+/)
                  .map((x) => x.trim())
                  .filter(Boolean)
                if (items.length) {
                  onChange(items.map(coerce))
                  setBulk("")
                }
              }}
            >
              replace list
            </button>
          </div>
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  )
}
