/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Runbook model — the `.runbook` file format, renderer-independent.
 * The canvas, the compiler and the agent all read/write this shape;
 * `ui`/`view` are the renderer's sandbox — tools tolerate their absence.
 * Schema: problems/design/FILE_FORMATS.md */

export const RUNBOOK_FORMAT = "sorcery-runbook"
export const RUNBOOK_FORMAT_VERSION = 2

/** e.g. "string" | "int" | "file:cooler" | "table" — see dtypes.ts */
export type DType = string

export interface PortSpec {
  id: string
  dtype: DType
  /** display label distinct from id (hub/custom nodes) */
  name?: string
  description?: string
  /** inline-widget fallback when the socket is unlinked
   *  (NODE_COMPONENT: the widget IS the value) */
  default?: unknown
  /** enum dtype options for dropdown widgets */
  options?: unknown[]
  /** param-group membership — collapsible socket groups */
  group?: string
  /** variadic group port — renders an "+ add" row */
  repeatable?: boolean
  /** a required input must be wired (or covered by a param) to run */
  required?: boolean
  /** accepts more than one incoming edge */
  multi?: boolean
  /** declared leaf keys of a dict output — pre-run field hints
   *  (gate rules, captures) before any artifact exists */
  fields?: string[]
  /** forward-compat: unknown fields survive parse→serialize intact */
  [extra: string]: unknown
}

export interface NodeUi {
  x: number
  y: number
  w?: number
  h?: number
  /** collapsed param groups, per NODE_COMPONENT ("ui owns display state") */
  collapsed_groups?: string[]
  /** the whole card is folded to its summary (data nodes). Absent =
   *  expanded — only `true` is ever written, so untouched files stay
   *  byte-identical. */
  collapsed?: boolean
  /** plugged handles — port ids marked exposed (in) / traced (out) by
   *  the PlugZap affordance. Absent = unplugged. */
  plugs_in?: string[]
  plugs_out?: string[]
  /** the Output section's open/closed choice. Absent = "no saved
   *  choice" (pack/viewer nodes then auto-open); an explicit value is
   *  the user's and wins over the auto-open. */
  output_open?: boolean
  [extra: string]: unknown
}

export type NodeKind = "tool" | "script" | "zone_input" | "zone_output"

export interface RunbookNode {
  id: string
  kind: NodeKind
  /** node definition ref — "sys:data:string", "hub:hic-qc@1.2", … */
  ref: string
  origin?: string
  label?: string
  params: Record<string, unknown>
  in: PortSpec[]
  out: PortSpec[]
  ui: NodeUi
  /** environment spec — the provisioner picks the interpreter/env
   *  (conda/pip/nix/image; ORCHESTRATOR §env-provisioning) */
  env?: Record<string, unknown>
  /** resource hints → scheduler bin-packing / SLURM flags
   *  ({mem_gb, cores, gpu, time}) */
  resources?: Record<string, unknown>
  /** failure policy — fail_fast | continue | optional */
  on_fail?: string
  retry?: number
  /** conditional dispatch expression */
  when?: string
  /** zone membership — id of the zone node this node lives inside
   *  (zones land later; the field is part of the schema now) */
  zone?: string
  /** pack/custom nodes serialize their language — drives the header
   *  stripe + badge when the catalog def isn't loaded */
  language?: string
  [extra: string]: unknown
}

/** Edges address ports: "node.port" — survives any renderer. */
export interface RunbookEdge {
  id: string
  from: string
  to: string
  [extra: string]: unknown
}

export interface RunbookView {
  pan: { x: number; y: number }
  zoom: number
  [extra: string]: unknown
}

export interface Runbook {
  format: typeof RUNBOOK_FORMAT
  format_version: number
  id: string
  name: string
  meta: {
    created: string
    modified: string
    author: string
    tags: string[]
    [extra: string]: unknown
  }
  ports: "typed"
  nodes: RunbookNode[]
  edges: RunbookEdge[]
  view: RunbookView
  schema_hints: Record<string, unknown>
  /** forward-compat: unknown top-level sections (zones, env, runs…)
   *  survive parse→serialize intact */
  [extra: string]: unknown
}

export const rid = (p: string) =>
  `${p}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`

/** "node.port" → {node, port}; ids/ports never contain dots. */
export function splitRef(ref: string): { node: string; port: string } | null {
  const i = ref.indexOf(".")
  if (i <= 0 || i === ref.length - 1) return null
  return { node: ref.slice(0, i), port: ref.slice(i + 1) }
}

export const joinRef = (node: string, port: string) => `${node}.${port}`

export class RunbookParseError extends Error {}

export function emptyRunbook(name = "Untitled runbook"): Runbook {
  const now = new Date().toISOString()
  return {
    format: RUNBOOK_FORMAT,
    format_version: RUNBOOK_FORMAT_VERSION,
    id: rid("rb"),
    name,
    meta: { created: now, modified: now, author: "", tags: [] },
    ports: "typed",
    nodes: [],
    edges: [],
    view: { pan: { x: 0, y: 0 }, zoom: 1 },
    schema_hints: { execution_mode: "dag" },
  }
}

/** One canonical port shape for every producer — file parse AND graph
 * ops emit identical specs so serialize() output never depends on how
 * the node entered the document. FILE_FORMATS used "type" in the
 * example; "dtype" is canonical — other fields (name, description,
 * default, options, group, repeatable, hub metadata) pass through. */
export function normPort(p: Record<string, unknown>): PortSpec {
  const { type: legacyType, ...rest } = p
  return {
    ...rest,
    id: String(p.id),
    dtype: String(p.dtype ?? legacyType ?? "any"),
    required: p.required === true,
    multi: p.multi === true,
  } as PortSpec
}

function ports(raw: unknown): PortSpec[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter(
      (p): p is Record<string, unknown> =>
        !!p && typeof p === "object" && typeof (p as { id?: unknown }).id === "string"
    )
    .map(normPort)
}

function node(raw: unknown, index: number): RunbookNode {
  const n = (raw ?? {}) as Record<string, unknown>
  const ui = (n.ui ?? {}) as Record<string, unknown>
  const { in: inRaw, out: outRaw, ui: _uiRaw, ...rest } = n
  return {
    // unrecognized fields (env, resources, retry, when, on_fail, zone,
    // hub metadata) survive the round-trip — never silently dropped
    ...rest,
    id: typeof n.id === "string" ? n.id : `n_auto${index}`,
    kind:
      n.kind === "script" || n.kind === "zone_input" || n.kind === "zone_output"
        ? (n.kind as RunbookNode["kind"])
        : "tool",
    ref: typeof n.ref === "string" ? n.ref : "unknown",
    label: typeof n.label === "string" ? n.label : undefined,
    params:
      n.params && typeof n.params === "object" && !Array.isArray(n.params)
        ? (n.params as Record<string, unknown>)
        : {},
    in: ports(inRaw),
    out: ports(outRaw),
    ui: {
      ...ui,
      x: typeof ui.x === "number" ? ui.x : 0,
      y: typeof ui.y === "number" ? ui.y : index * 120,
      w: typeof ui.w === "number" ? ui.w : undefined,
      h: typeof ui.h === "number" ? ui.h : undefined,
      // view state: only well-typed values are trusted; false is the
      // default for `collapsed` so it normalizes to absent
      collapsed: ui.collapsed === true ? true : undefined,
      output_open: typeof ui.output_open === "boolean" ? ui.output_open : undefined,
    },
  }
}

function edge(raw: unknown, index: number): RunbookEdge | null {
  const e = (raw ?? {}) as Record<string, unknown>
  if (typeof e.from !== "string" || typeof e.to !== "string") return null
  if (!splitRef(e.from) || !splitRef(e.to)) return null
  return {
    ...e,
    id: typeof e.id === "string" ? e.id : `e_auto${index}`,
    from: e.from,
    to: e.to,
  } as RunbookEdge
}

/** Per-version upgraders: MIGRATIONS[v] maps a parsed v-document to v+1.
 * Additive fields never need a migration (normalization absorbs them) —
 * this exists for the day a key is renamed or restructured. */
const MIGRATIONS: Record<
  number,
  (raw: Record<string, unknown>) => Record<string, unknown>
> = {
  // v1 → v2: port "type" keys renamed to "dtype" — normalization handles
  // it leniently already, registered here as the convention
}

/** Parse `.runbook` text. Empty/whitespace → a fresh document; a file whose
 * `format` key isn't sorcery-runbook (or a newer version) throws. Malformed
 * subtrees are normalized, not fatal — the canvas tolerates partial data. */
export function parseRunbook(text: string): Runbook {
  if (!text.trim()) return emptyRunbook()
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    throw new RunbookParseError("File is not valid JSON")
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new RunbookParseError("File is not a sorcery-runbook object")
  let r = raw as Record<string, unknown>
  if (r.format !== RUNBOOK_FORMAT)
    throw new RunbookParseError(
      `Expected format "${RUNBOOK_FORMAT}", got ${JSON.stringify(r.format)}`
    )
  const version = typeof r.format_version === "number" ? r.format_version : 1
  if (version > RUNBOOK_FORMAT_VERSION)
    throw new RunbookParseError(
      `Runbook format_version ${version} is newer than supported ${RUNBOOK_FORMAT_VERSION}`
    )
  // upgrade chain — deterministic, explicit; never silent reinterpretation
  for (let v = version; v < RUNBOOK_FORMAT_VERSION; v++) {
    const up = MIGRATIONS[v]
    if (!up) break
    r = up(r)
  }

  const meta = (r.meta ?? {}) as Record<string, unknown>
  const view = (r.view ?? {}) as Record<string, unknown>
  const pan = (view.pan ?? {}) as Record<string, unknown>
  const now = new Date().toISOString()
  // everything not explicitly normalized passes through — zones, env,
  // run sections, hub manifest data — never silently dropped
  const {
    format: _fmt,
    format_version: _ver,
    id: _id,
    name: _name,
    meta: _meta,
    ports: _ports,
    nodes: _nodes,
    edges: _edges,
    view: _view,
    schema_hints: _hints,
    ...extras
  } = r
  return {
    ...extras,
    format: RUNBOOK_FORMAT,
    format_version: RUNBOOK_FORMAT_VERSION,
    id: typeof r.id === "string" ? r.id : rid("rb"),
    name: typeof r.name === "string" ? r.name : "Untitled runbook",
    meta: {
      ...meta,
      created: typeof meta.created === "string" ? meta.created : now,
      modified: typeof meta.modified === "string" ? meta.modified : now,
      author: typeof meta.author === "string" ? meta.author : "",
      tags: Array.isArray(meta.tags) ? meta.tags.map(String) : [],
    },
    ports: "typed",
    nodes: (Array.isArray(r.nodes) ? r.nodes : []).map(node),
    edges: (Array.isArray(r.edges) ? r.edges : [])
      .map(edge)
      .filter((e): e is RunbookEdge => e !== null),
    view: {
      ...view,
      pan: {
        x: typeof pan.x === "number" ? pan.x : 0,
        y: typeof pan.y === "number" ? pan.y : 0,
      },
      zoom: typeof view.zoom === "number" ? view.zoom : 1,
    },
    schema_hints:
      r.schema_hints && typeof r.schema_hints === "object" && !Array.isArray(r.schema_hints)
        ? (r.schema_hints as Record<string, unknown>)
        : {},
  }
}

/** Canonical serialization — stable key order so dirty checks and etags
 * compare by content, not formatting. */
export function serializeRunbook(rb: Runbook): string {
  const {
    format: _f,
    format_version: _v,
    id: _id,
    name: _n,
    meta: _m,
    ports: _p,
    nodes: _nodes,
    edges: _edges,
    view: _view,
    schema_hints: _h,
    ...extras
  } = rb
  const doc = {
    ...extras,
    format: RUNBOOK_FORMAT,
    format_version: RUNBOOK_FORMAT_VERSION,
    id: rb.id,
    name: rb.name,
    meta: rb.meta,
    ports: "typed" as const,
    nodes: rb.nodes.map((n) => {
      // canonical key order for known fields; passthrough fields
      // (env, resources, zone, hub metadata) follow, never dropped
      const { id, kind, ref, label, params, in: inP, out: outP, ui, ...extras } = n
      return {
        id,
        kind,
        ref,
        ...(label ? { label } : {}),
        params,
        in: inP,
        out: outP,
        ui,
        ...extras,
      }
    }),
    edges: rb.edges.map((e) => {
      const { id, from, to, ...extras } = e
      return { id, from, to, ...extras }
    }),
    view: rb.view,
    schema_hints: rb.schema_hints,
  }
  return JSON.stringify(doc, null, 2) + "\n"
}
