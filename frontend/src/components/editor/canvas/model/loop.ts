/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* The Blueprint node's Repeat block — the `loop` param object shape,
 * shared by the registry default and the fields component. The whole
 * block lives under one param so it commits atomically via set_param
 * and the backend reads a single nested value. */

export interface LoopRange {
  start: number
  stop: number
  step: number
}

export interface LoopObjective {
  metric: string
  goal: "min" | "max"
  at: number
}

/* a stop condition over prior iteration results — {slot, op, value};
 * the deterministic layer evaluated before any agent call. value is
 * coerced: numbers stay numbers (for <,>,<=,>=), true/false stay
 * boolean (for ==,!=), text stays string */
export interface LoopRule {
  slot: string
  op: string
  value: string | number | boolean
  /** stop: terminate the whole loop · reject: this candidate fails
   *  cheap — worst score + skip its remaining body evaluation
   *  (proto's threshold-filter split: cheap gates run before
   *  expensive scoring, not after everything is computed) */
  action?: "stop" | "reject"
}

/* one bound target per iteration — {slot, name}. The value comes from
 * a wired list on that slot (foreach data — several binds zip in
 * lockstep), the optimizer's tunables, or the ai; `name` is the
 * binding name inside the blueprint (blank = the slot's own name) */
export interface LoopBind {
  slot: string
  name: string
}

export interface LoopCfg {
  enabled: boolean
  /** where iteration items come from — items: list socket/param;
   *  count: 0..n-1; range: start..stop by step; plan: the agent expands
   *  the prompt into the item list once; step: a decider picks the next
   *  bindings after every iteration */
  source: "items" | "count" | "range" | "plan" | "step"
  items: unknown[]
  count: number
  range: LoopRange
  /** step-mode decider — agent: the routine proposes {done,bindings};
   *  rules: first matching LoopRule binds/stops; search: seeded
   *  optimizer proposes from tunables + score history; generator: a
   *  generator runbook proposes each iteration */
  decider: "agent" | "rules" | "search" | "generator"
  tunables: unknown[]
  seed: number
  /** which iface slots each iteration binds — wired lists zip, the
   *  optimizer/ai proposes the set */
  binds: LoopBind[]
  /** legacy single-bind pair — folded into `binds` on read; kept in
   *  the shape for saved docs */
  item_slot: string
  item_name: string
  batch: number
  parallel: boolean
  xargs: number
  on_error: "stop" | "continue"
  /** legacy single-metric auto-stop — folded into `rules` on read;
   *  kept in the shape for saved docs */
  objective: LoopObjective
  /** stop conditions over iteration results — the deterministic
   *  layer evaluated before any agent call; the loop ends when
   *  `combine` says all/any hold */
  rules: LoopRule[]
  /** how multiple stop conditions combine — all: AND, any: OR */
  combine: "all" | "any"
  max_iterations: number
  max_seconds: number
  max_llm_calls: number
  /** result pool — top-N iterations ranked by score, exposed on the
   *  `best` out plug (proto's result_sequences/num_results). 0 = off;
   *  `results` always collects every iteration regardless */
  keep: number
  /** node id whose latest `results`/`best` artifact seeds the
   *  starting population — stage chaining: a coarse-search blueprint
   *  feeds a refine blueprint (proto shares the construct's result
   *  pool across optimizer stages). "" = cold start */
  seeds: string
  /** .tracebook journal STEM (no extension — it's fixed). Empty =
   *  auto: the blueprint's own path with its extension swapped */
  trace: string
  /** journal cadence — write a span every N iterations (1 = every
   *  iteration; keeps 10k-iter sweep journals small — proto's
   *  tracking_interval) */
  trace_every: number
}

/* the card-level `ai` block — the routine the node delegates to.
 * Shared by the Repeat sources: `plan` asks it for the item list,
 * `step` asks it for each iteration's bindings (decider=agent) */
export interface AiCfg {
  enabled: boolean
  agent: string
  prompt: string
}

export const AI_DEFAULTS: AiCfg = {
  enabled: false,
  agent: "",
  prompt: "",
}

export const aiDefaults = (): AiCfg => structuredClone(AI_DEFAULTS)

export function aiOf(v: unknown): AiCfg {
  return { ...AI_DEFAULTS, ...((v && typeof v === "object" ? v : {}) as Partial<AiCfg>) }
}

/* the `generator` block — a runbook invoked inside the loop that
 * materializes candidates: the proposer (ai/policy) picks its input
 * params, the runbook builds the actual bind values (proto's
 * Generator — decide the intent, let deterministic code construct).
 * `in` maps feed/proposer data onto gen inputs; `out` maps gen outs
 * back onto bind slots */
export interface GeneratorInMap {
  /** which input slot inside the generator runbook */
  slot: string
  /** where the value comes from — feed | iteration | literal |
   *  bindings:<body slot> */
  from: string
  /** literal payload when from = "literal" */
  value?: string
}

export interface GeneratorOutMap {
  /** which out port inside the generator runbook */
  port: string
  /** which bind slot it feeds (a loop.binds slot) */
  to: string
}

export interface GeneratorCfg {
  enabled: boolean
  /** .runbook path — resolved relative to this runbook like the
   *  blueprint's own path */
  path: string
  /** materialize: proposer picks gen inputs, gen emits the candidate;
   *  propose: gen is the proposer (decider:"generator"), feed gives
   *  conditioning; once: run once up front, list output zips */
  mode: "materialize" | "propose" | "once"
  /** conditioning injected per iteration — proposer: whatever the
   *  ai/policy emitted; best/last/history: rows from the campaign
   *  ledger; none: de-novo (just the iteration index) */
  feed: "proposer" | "best" | "last" | "history" | "none"
  in: GeneratorInMap[]
  out: GeneratorOutMap[]
  /** empty gen output — stop: seal the loop; skip: record a rejected
   *  row and continue */
  on_empty: "stop" | "skip"
}

export const GENERATOR_DEFAULTS: GeneratorCfg = {
  enabled: false,
  path: "",
  mode: "materialize",
  feed: "proposer",
  in: [],
  out: [],
  on_empty: "stop",
}

export const generatorDefaults = (): GeneratorCfg =>
  structuredClone(GENERATOR_DEFAULTS)

export function generatorOf(v: unknown): GeneratorCfg {
  const g = (v && typeof v === "object" ? v : {}) as Partial<GeneratorCfg>
  return {
    ...GENERATOR_DEFAULTS,
    ...g,
    in: (Array.isArray(g.in) ? g.in : []).filter(
      (m): m is GeneratorInMap =>
        !!m && typeof m === "object" && typeof (m as GeneratorInMap).slot === "string"
    ),
    out: (Array.isArray(g.out) ? g.out : []).filter(
      (m): m is GeneratorOutMap =>
        !!m && typeof m === "object" && typeof (m as GeneratorOutMap).port === "string"
    ),
  }
}

/* the `optimizer` block — the seeded propose-score-select policy
 * (mirrors backend search.py POLICIES). Empty policy = no optimizer.
 * When `ai` is on the routine inherently participates in the rounds —
 * `ai_assist` is kept in the shape for saved docs, the UI no longer
 * surfaces it */
export type OptimizerPolicy = "grid" | "random" | "evolutionary" | "mcmc"

/* annealing/interpolation curves — the same set proto's Scheduler
 * exposes for temperature + weight ramps */
export type TempSchedule =
  | "constant"
  | "cosine"
  | "exponential"
  | "hinge"
  | "linear"
  | "quadratic"

/* a sequence-pattern domain — the optimizer proposes sequences that
 * match the spans: `fixed` spans are constants in every proposal,
 * `var` spans are the search space (fixed-length; indels out of
 * scope). One bind = one molecule per iteration — a cassette with
 * several variable regions is a single pattern, not several binds */
export type SeqAlphabet = "dna" | "rna" | "protein" | "custom"

export interface SeqSpan {
  kind: "fixed" | "var"
  /** fixed: the literal sequence */
  seq?: string
  /** var: span label — downstream scorers may slice seq.<name> */
  name?: string
  /** var: span length */
  len?: number
  /** var: optional starting sequence — present = mutate it, blank =
   *  de novo inside the span */
  seed_seq?: string
  /** var: fraction of span positions mutated per proposal —
   *  mutually exclusive with `mut` */
  rate?: number
  /** var: exact positions mutated per proposal — mutually
   *  exclusive with `rate` (proto's num_mutations) */
  mut?: number
  /** var: characters removed from the mutation alphabet
   *  (proto's excluded_amino_acids) — e.g. "C" forbids cysteine */
  exclude?: string
  /** var: mini-generator — random-nt | codon | kmer | random-aa */
  strategy?: string
  /** var: degenerate-codon scheme when strategy = "codon" —
   *  NNN | NNK | NNS | NDT | DBK | NRT | UNIFORM */
  scheme?: string
}

export interface SeqPattern {
  alphabet: SeqAlphabet
  /** alphabet characters when alphabet = "custom" */
  custom_chars?: string
  spans: SeqSpan[]
}

/* one bound target's search domain — a discrete `values` list
 * (grid needs this; random/evolutionary/mcmc may also use it), a
 * numeric `min..max` range, `iter` (bind the iteration index — a
 * seeded-per-iter proposal), or a `seq` pattern the policy mutates
 * within */
export interface OptimizerTunable {
  target: string
  values?: unknown[]
  min?: number
  max?: number
  iter?: boolean
  seq?: SeqPattern
}

/* evolutionary policy knobs (proto's genetic-algorithm config,
 * trimmed to what a bindings-space GA needs — population, elitism,
 * crossover + mutation rates, and how parents are picked) */
export interface EvolutionaryCfg {
  population: number
  elite_fraction: number
  crossover_rate: number
  mutation_rate: number
  parent_selection: "tournament" | "rank" | "roulette"
}

/* mcmc policy knobs (proto's MCMCOptimizerConfig) — proposals per
 * step plus the simulated-annealing temperature ramp */
export interface McmcCfg {
  /** proposals generated each step — best by score, then MH
   *  accept/reject decides */
  proposals: number
  max_temp: number
  min_temp: number
  temp_schedule: TempSchedule
}

/* one fitness term — a mapped out with a weight; the policy's energy
 * is Σ(weight_i × score_i) over the terms (proto's weighted
 * constraints). `direction` on the block says which way the sum is
 * better */
export interface ScoreTerm {
  out: string
  weight: number
}

export interface OptimizerCfg {
  policy: OptimizerPolicy | ""
  /** the fitness the policy optimizes — weighted terms over mapped
   *  outs; blank = no search objective (grid/random still enumerate,
   *  they just can't rank). The legacy `score` string folds into
   *  scores[0] on read */
  scores: ScoreTerm[]
  /** legacy single-score field — kept in the shape for saved docs;
   *  folds into `scores` on read */
  score: string
  /** which way is better — minimize/maximize the score */
  direction: "min" | "max"
  /** the search space the policy may bind — one domain per iface
   *  input slot: {target:"node.port", values:[...]} for discrete
   *  spaces, {target, min, max} for numeric ranges */
  tunables: OptimizerTunable[]
  seed: number
  /** let the ai routine weigh in on each proposal — needs ai.enabled */
  ai_assist: boolean
  evolutionary: EvolutionaryCfg
  mcmc: McmcCfg
}

export const OPTIMIZER_DEFAULTS: OptimizerCfg = {
  policy: "",
  scores: [],
  score: "",
  direction: "min",
  tunables: [],
  seed: 0,
  ai_assist: false,
  evolutionary: {
    population: 32,
    elite_fraction: 0.1,
    crossover_rate: 0.8,
    mutation_rate: 0.1,
    parent_selection: "tournament",
  },
  mcmc: {
    proposals: 1,
    max_temp: 1.0,
    min_temp: 0.001,
    temp_schedule: "exponential",
  },
}

export const optimizerDefaults = (): OptimizerCfg =>
  structuredClone(OPTIMIZER_DEFAULTS)

export function optimizerOf(v: unknown): OptimizerCfg {
  const o = (v && typeof v === "object" ? v : {}) as Partial<OptimizerCfg>
  return {
    ...OPTIMIZER_DEFAULTS,
    ...o,
    tunables: (Array.isArray(o.tunables) ? o.tunables : []).filter(
      (t): t is OptimizerTunable =>
        !!t && typeof t === "object" && typeof (t as OptimizerTunable).target === "string"
    ),
    scores: (() => {
      const terms = (Array.isArray(o.scores) ? o.scores : [])
        .filter(
          (t): t is ScoreTerm =>
            !!t && typeof t === "object" && typeof (t as ScoreTerm).out === "string"
        )
        .map((t) => ({
          out: t.out,
          weight: typeof t.weight === "number" && Number.isFinite(t.weight) ? t.weight : 1,
        }))
      /* fold the legacy single score — deduped so writing `scores`
       * back doesn't double it on the next read */
      if (
        typeof o.score === "string" &&
        o.score &&
        !terms.some((s) => s.out === o.score)
      ) {
        terms.unshift({ out: o.score, weight: 1 })
      }
      return terms
    })(),
    evolutionary: {
      ...OPTIMIZER_DEFAULTS.evolutionary,
      ...(o.evolutionary ?? {}),
    },
    mcmc: { ...OPTIMIZER_DEFAULTS.mcmc, ...(o.mcmc ?? {}) },
  }
}

export const LOOP_DEFAULTS: LoopCfg = {
  /* a blueprint is inherently the loop — no on/off; kept in the
   * shape for the backend + saved docs */
  enabled: true,
  source: "items",
  items: [],
  count: 0,
  range: { start: 0, stop: 0, step: 1 },
  decider: "agent",
  tunables: [],
  seed: 0,
  binds: [],
  item_slot: "",
  item_name: "item",
  batch: 1,
  parallel: false,
  xargs: 4,
  on_error: "stop",
  objective: { metric: "", goal: "min", at: 0 },
  rules: [],
  combine: "all",
  max_iterations: 50,
  max_seconds: 0,
  max_llm_calls: 10,
  keep: 0,
  seeds: "",
  trace: "",
  trace_every: 1,
}

/* fresh nested objects per node — a shallow spread of LOOP_DEFAULTS
 * would share `range`/`objective` between instances until the first
 * set_param replaced the whole block */
export const loopDefaults = (): LoopCfg => structuredClone(LOOP_DEFAULTS)

/* params.loop may be absent (pre-repeat docs) or partial — merge onto
 * defaults with nested objects normalized so callers always see the
 * full shape */
export function loopOf(v: unknown): LoopCfg {
  const l = (v && typeof v === "object" ? v : {}) as Partial<LoopCfg>
  const rules = (Array.isArray(l.rules) ? l.rules : []).slice()
  const objective = { ...LOOP_DEFAULTS.objective, ...(l.objective ?? {}) }
  /* fold the legacy single-metric objective into the conditions
   * list — clearing metric makes the fold one-shot, so a saved doc
   * migrates on first read without duplicating */
  if (objective.metric) {
    rules.push({
      slot: objective.metric,
      op: objective.goal === "min" ? "<=" : ">=",
      value: objective.at,
    })
    objective.metric = ""
  }
  /* fold the legacy single-bind pair — the stored item_slot stays
   * truthy, so skip when the slot is already bound (the doc has
   * `binds` written back) or every read would duplicate it */
  const binds = (Array.isArray(l.binds) ? l.binds : [])
    .filter(
      (b): b is LoopBind =>
        !!b && typeof b === "object" && typeof b.slot === "string"
    )
    .map((b) => ({
      slot: b.slot,
      name: typeof b.name === "string" ? b.name : "",
    }))
  if (
    typeof l.item_slot === "string" &&
    l.item_slot &&
    !binds.some((b) => b.slot === l.item_slot)
  ) {
    binds.push({ slot: l.item_slot, name: l.item_name || "" })
  }
  return {
    ...LOOP_DEFAULTS,
    ...l,
    binds,
    items: Array.isArray(l.items) ? l.items : [],
    range: { ...LOOP_DEFAULTS.range, ...(l.range ?? {}) },
    tunables: Array.isArray(l.tunables) ? l.tunables : [],
    objective,
    rules,
    combine: l.combine === "any" ? "any" : "all",
    keep:
      typeof l.keep === "number" && Number.isFinite(l.keep)
        ? Math.max(0, Math.floor(l.keep))
        : 0,
    seeds: typeof l.seeds === "string" ? l.seeds : "",
    trace_every:
      typeof l.trace_every === "number" &&
      Number.isFinite(l.trace_every) &&
      l.trace_every > 0
        ? Math.floor(l.trace_every)
        : 1,
  }
}
