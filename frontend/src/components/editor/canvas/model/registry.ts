/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Node registry — what the Nodes panel lists and what add_node stamps
 * onto the canvas. System nodes cover every dtype (data sources, file
 * inputs, scripts, I/O); extension-hub/custom nodes register here too. */

import type { NodeKind, PortSpec } from "./types"
import { customDef } from "./custom"
import { aiDefaults, loopDefaults, optimizerDefaults } from "./loop"

export interface NodeDef {
  ref: string
  /** the ref stamped onto the runbook node — custom nodes drag as
   * "custom:<id>" but instantiate as their language's runtime ref
   * (sys:script:python) so the backend dispatcher recognizes them */
  runtime_ref?: string
  title: string
  kind: NodeKind
  category: string
  /** script language ("python" | "r" | "bash") — the canvas badges it
   * on the node card instead of the generic "script" kind tag */
  language?: string
  /** lucide icon name — resolved in the UI layer */
  icon: string
  description?: string
  /** pack metadata — tag chips under the description on the node card */
  tags?: string[]
  params: Record<string, unknown>
  /** interpreter/env pin for pack nodes (install.sh → conda env) */
  env?: Record<string, unknown>
  in: PortSpec[]
  out: PortSpec[]
  /** palette groups override — a def can sit in several sections
   *  (Track/Structure ride Data AND their domain group, like Bio's
   *  nodebar). Defaults to [category]. */
  groups?: string[]
  /** header stripe tint (hex) — domain/def identity for nodes that
   *  don't derive one from a dtype (blueprints, agent blocks) */
  stripe?: string
  /** starting card size at drop — interactive-editor nodes (Ketcher)
   *  need more room than the 220/300px data/tool defaults */
  defaultSize?: { w: number; h?: number }
  /** param groups folded at drop — persisted in ui.collapsed_groups,
   *  so once the user opens one the file remembers it */
  defaultCollapsedGroups?: string[]
  /** hidden from offer surfaces (palette, quick-add, @mentions) — the
   *  def stays registered so saved canvases still render/execute */
  hidden?: boolean
}

const data = (
  dtype: string,
  title: string,
  icon: string,
  value: unknown,
  description: string
): NodeDef => ({
  ref: `sys:data:${dtype}`,
  title,
  kind: "tool",
  category: "Data",
  icon,
  description,
  // mirrors backend sysnodes._data — palette search + card chips
  tags: [dtype, "value", "literal", "variable", "constant", "param"],
  params: { value },
  in: [],
  out: [{ id: "value", dtype }],
})

const script = (lang: string, title: string, icon: string): NodeDef => ({
  ref: `sys:script:${lang}`,
  title,
  kind: "script",
  category: "Scripts",
  language: lang,
  icon,
  description: `${title} — runs as its own process`,
  tags: ["script", lang, "code", "custom logic", "last resort"],
  params: { code: "" },
  in: [{ id: "args", dtype: "list" }],
  out: [{ id: "result", dtype: "any" }],
})

export const SYSTEM_NODES: NodeDef[] = [
  // ── Data — every dtype gets a literal/source node ─────────
  data("string", "String", "CaseSensitive", "", "A text value"),
  data("int", "Integer", "Calculator", 0, "An integer"),
  data("float", "Float", "Pi", 0, "A floating-point number"),
  data("bool", "Boolean", "Binary", false, "True / false"),
  data("list", "List", "Brackets", [], "An array of values"),
  data("dict", "Dict", "FileJson", {}, "A key/value mapping"),
  // ── viewer specs — a Structure/Track node is a value carrier like
  // any other dtype; N edges into a viewer node's `structures`/`tracks`
  // port (PortSpec.multi) aggregate into one scene. Bio's partition:
  // they also sit beside their viewer in the domain section ─────────
  {
    ...data(
      "structure",
      "Structure",
      "Ribbon",
      {
        file_path: "",
        pdb_id: "",
        file_type: "auto",
        representation: "cartoon",
        color_scheme: "default",
        look: "",
        assembly: "",
        auto_preset: false,
        sites_on: false,
        site_compound: "",
        site_surface: "",
        site_types: "",
        name: "",
        options: "",
        role: "auto",
        smiles: "",
        ligand_resname: "",
      },
      "NGL structure config: file path or PDB ID, file type, representation, color scheme, look, assembly, binding-site view, interaction role (auto/protein/ligand for the fingerprint), SMILES template, ligand resname, options. Connect to NGL Viewer."
    ),
    /* wire a File/String node into `file_path` instead of typing the
     * path — a linked socket mutes the field and wins at execution */
    in: [{ id: "file_path", dtype: "file" }],
    /* structure cards carry a long param form — wider default keeps
     * field rows from collapsing */
    defaultSize: { w: 520 },
    tags: ["structure", "protein", "pdb", "ngl", "molecule", "fold",
           "visualize"],
    groups: ["Proteins"],
  },
  {
    ...data(
      "track",
      "Track",
      "AudioWaveform",
      {
        file_path: "",
        file_type: "cooler",
        track_type: "auto",
        position: "center",
        name: "",
        view_group: 0,
        options: "",
      },
      "HiGlass track config: file path, file type, track type, position. Connect to Genome Browser."
    ),
    in: [{ id: "file_path", dtype: "file" }],
    /* same wide form card as structure */
    defaultSize: { w: 520 },
    tags: ["track", "genomics", "higlass", "cooler", "bigwig",
           "chromosome", "visualize"],
    groups: ["Genomics"],
  },
  /* no sys:file:* defs — a path is just a String node (string feeds
   * `file`/`file:<sub>` ports). Saved runbooks still carrying
   * sys:file:* refs keep their dtype + runtime support. */
  // ── Scripts ───────────────────────────────────────────────
  script("python", "Python Script", "CodeXml"),
  script("r", "R Script", "Sigma"),
  script("bash", "Bash Script", "SquareTerminal"),
  // ── Viewers — multi-input sinks: N Structure/Track edges fan in to
  //  one scene (PortSpec.multi → the supervisor aggregates bindings).
  //  Bio's partition: viewer sits in its domain section ──────────────
  {
    ref: "sys:view:higlass",
    title: "Genome Browser (HiGlass)",
    kind: "tool",
    category: "Genomics",
    icon: "GalleryHorizontal",
    description:
      "Composes all connected Track nodes into a HiGlass genome browser (multiple samples, multiple views)",
    /* no config knobs — the browser composes what the Track nodes feed
     * it. A file saved with the legacy title/domain params still
     * resolves them at exec, but nothing editable renders */
    params: {},
    in: [{ id: "tracks", dtype: "track", required: true, multi: true }],
    out: [{ id: "viewconf", dtype: "dict" }],
    tags: ["higlass", "genome", "browser", "genomics", "tracks", "view"],
  },
  {
    ref: "sys:view:ngl",
    title: "NGL Viewer",
    kind: "tool",
    category: "Proteins",
    icon: "Orbit",
    description:
      "Interactive NGL 3D viewer for protein structures (PDB, mmCIF, GRO, PQR, MOL2, SDF). Computes protein–ligand interactions (ProLIF) automatically when the wired structures carry a ligand — set interactions=off to disable.",
    /* interaction compute params, not display knobs — when the wired
     * structures carry a ligand (own file, or a resname inside the
     * protein) the node runs the ProLIF fingerprint inline and folds
     * the annotations into the scene. interactions: auto|off */
    params: { interactions: "auto", ligand_resname: "", smiles: "" },
    in: [{ id: "structures", dtype: "structure", required: true, multi: true }],
    out: [{ id: "scene", dtype: "dict" }],
    tags: ["ngl", "3d", "protein", "structure", "viewer", "molecular"],
  },
  {
    ref: "sys:view:spatial",
    title: "Spatial Viewer",
    kind: "tool",
    category: "Spatial",
    icon: "Grid3x3",
    description:
      "Spatial transcriptomics viewer (h5ad → Vitessce): tissue + spot scatter, cluster/gene coloring, any panel combination on a drag/resize grid",
    /* tissue-pink stripe — the other viewers stripe in their consumed
     * dtype (structure/track), but this one eats plain `file` which has
     * no identity, so it declares its own */
    stripe: "#ec4899",
    params: { cluster_key: "", feature: "", color_by: "cluster" },
    in: [{ id: "file", dtype: "file", required: true }],
    out: [{ id: "view", dtype: "dict" }],
    tags: ["spatial", "transcriptomics", "visium", "xenium", "h5ad", "view"],
  },
  // ── I/O ───────────────────────────────────────────────────
  {
    ref: "sys:io:write",
    title: "Write Output",
    kind: "tool",
    category: "I/O",
    icon: "Save",
    description: "Write a value to a file path",
    tags: ["write", "save", "export", "output", "file"],
    params: { path: "" },
    in: [{ id: "data", dtype: "any", required: true }],
    out: [{ id: "path", dtype: "file" }],
  },
  // ── Blueprints — control-flow shells. Cards only for now; the
  //  executor/graph semantics land later ────────────────────
  {
    ref: "sys:blueprint:runbook",
    title: "Blueprint",
    kind: "tool",
    category: "Blueprints",
    icon: "Network",
    description:
      "Run a .runbook file as a step — repeat it per item, per range, or with an agent picking each step",
    stripe: "#0891b2", // blueprint cyan — a runbook nested in a runbook
    tags: ["blueprint", "subgraph", "reuse", "runbook", "template", "loop", "iterate"],
    /* all sockets are dynamic — BlueprintFields' set_ports sync
     * derives them from iface/input_map/output_map/loop, so the def
     * carries none (the legacy `blueprint` out survives only while an
     * edge uses it) */
    params: {
      path: "", // the .runbook file to run
      loop: loopDefaults(), // the Repeat config — a blueprint is inherently the loop
      ai: aiDefaults(), // the routine the node delegates to (plan/step)
      optimizer: optimizerDefaults(), // seeded propose-score-select policy
    },
    /* the card carries the two-sided map + the whole Repeat form —
     * wider than the structure/track form cards (520) since it holds
     * the most config of any system node */
    defaultSize: { w: 680 },
    /* CONFIG starts folded — the persisted list means once the user
     * opens it the file remembers it */
    defaultCollapsedGroups: ["config"],
    in: [],
    out: [],
  },
  {
    ref: "sys:blueprint:gate",
    title: "Gate",
    kind: "tool",
    category: "Blueprints",
    hidden: true,
    icon: "Stamp",
    description:
      "Pause the run for human approval — downstream scheduling waits until someone approves or aborts",
    stripe: "#eab308", // gate yellow — caution, a pause in the flow
    tags: ["gate", "approve", "review", "human", "checkpoint", "signoff"],
    params: {
      message: "", // what the reviewer sees in the notification
      timeout: 0, // minutes; 0 = wait forever
      on_timeout: "abort", // "abort" | "continue" — what expiry does
      /* auto-rules — if/else over upstream outputs evaluated before
       * the human wait: {node, path, op, value}[] combined by
       * rules_mode; a decisive verdict resolves instantly (audited
       * as by='auto'), 'ask' or unresolvable → human wait */
      rules: [] as { node: string; path: string; op: string; value: string }[],
      rules_mode: "all", // "all" (AND) | "any" (OR)
      when_true: "approve", // approve | reject | ask
      when_false: "ask",
    },
    in: [{ id: "in", dtype: "any", required: true }],
    /* two route sockets — approve fires `approved`, reject fires
     * `rejected` (an unwired reject still fails the run); `feedback`
     * carries the reviewer's free-text comment to whichever branch
     * runs, so e.g. a re-score node can read "threshold too loose" */
    out: [
      { id: "approved", dtype: "any" },
      { id: "rejected", dtype: "any" },
      { id: "feedback", dtype: "string" },
    ],
  },
  {
    ref: "sys:blueprint:notebook",
    title: "Notebook",
    kind: "tool",
    category: "Blueprints",
    icon: "BookOpen",
    description:
      "Log tagged nodes' outputs into a .nbook/.nbk notebook — timestamp the filename for a fresh journal per run, or append to / replace one file; optional ai_parse lets a picked agent append its analysis after the raw log",
    stripe: "#0d9488", // journal teal — a recorder, not an executor
    tags: ["notebook", "record", "log", "journal", "nbk", "nbook",
           "capture", "report", "ai", "agent"],
    params: {
      title: "", // section heading written into the notebook
      path: "", // the .nbook/.nbk file the blocks append to
      /* filename timestamp — "none" reuses `path` (mode decides);
       * "prefix"/"suffix" stamps the run's timestamp so every run
       * journals into its own file (mode is moot — always fresh) */
      stamp: "none", // "none" | "prefix" | "suffix"
      mode: "append", // "append" | "replace" — only when stamp is none
      /* tagged nodes whose outputs get captured — same tag pattern
       * as the Router's inputs; the wired `in` edge is captured too */
      captures: [] as { node: string; label?: string }[],
      /* ai_parse — off by default: captured blocks are written
       * verbatim. On: the picked agent (ai_agent — a routine from
       * the Agents panel) is fired with the captured data.
       * ai_mode picks what it does — "append": add an analysis
       * section after the raw capture; "overwrite": the agent
       * authors this run's section itself (tables, images — any
       * nbook block); the raw JSON lands only if the agent can't
       * run */
      ai_parse: false,
      /* Quill — the built-in notebook analyst — pre-selected so
       * flipping ai_parse on needs no pick; resolves by routine id
       * (or unique name) at run time */
      ai_agent: "rt-builtin-quill",
      ai_mode: "append", // "append" | "overwrite"
    },
    /* optional — a wired edge's output is captured alongside the
     * tagged nodes (reads like the Router's `input` socket) */
    in: [{ id: "in", dtype: "any" }],
    /* the resolved file path (stamp applied) — lets downstream nodes
     * order themselves after the write or read the journal */
    out: [{ id: "path", dtype: "string" }],
  },
  {
    ref: "sys:chem:ketcher",
    title: "Ketcher",
    kind: "tool",
    category: "Chemistry",
    icon: "Hexagon",
    description:
      "Draw a molecule or reaction — the editor IS the node; export as SMILES, Molfile, InChI and more, or feed a molecule in to pre-load the canvas",
    stripe: "#65a30d", // chemistry lime — small-molecule family
    tags: ["molecule", "smiles", "draw", "chem", "ketcher", "compound"],
    /* value-carrier like sys:data — the exported string IS the
     * artifact at run; `struct` persists the drawn canvas (molfile/
     * ket) so a reopened file restores the sketch; `format` picks the
     * export encoding */
    params: { format: "smiles", value: "", struct: "" },
    /* wire a SMILES/molfile in to pre-load the sketch — a wired
     * molecule wins over the drawn value at run (socket-mutes-param) */
    in: [{ id: "molecule", dtype: "molecule" }],
    out: [{ id: "value", dtype: "molecule" }],
    /* width only — the card hugs its content height (editor + format
     * row); a pinned h left dead space under the export row. */
    defaultSize: { w: 900 },
  },
  // ── AI Agent — orchestration building blocks ──────────────
  {
    ref: "sys:agent:router",
    title: "Router",
    kind: "tool",
    category: "AI Agent",
    hidden: true,
    icon: "Split",
    description:
      "Route an input down one of several branches — a model judges the incoming result against each route's description",
    stripe: "#9333ea", // agent purple — distinct from indigo/violet accents
    tags: ["router", "branch", "route", "ai", "condition"],
    params: {
      model_type: "llm", // legacy alias — "classifier" → strategy "rule"
      model: "glm-4.6",
      /* "llm" = injected decision service; "rule" = first route whose
       * rules pass; "search" = campaign optimizer (planned) */
      strategy: "llm" as "llm" | "rule" | "search",
      /* "route" = pick a branch once; "optimize" also permits rerun
       * verdicts picked up by the campaign controller */
      mode: "route" as "route" | "optimize",
      /* each input: which node's result + what to determine from it —
       * the wired `input` socket feeds one implicitly */
      inputs: [] as {
        name: string; node: string; prompt: string; port?: string
      }[],
      prompt: "", // how to judge the result from the previous nodes
      /* each route name becomes an out-port (sanitized); rules use the
       * gate's {node?, path, op, value} shape — a ruleless route is
       * the fallback */
      routes: [] as {
        name: string; desc: string; node?: string;
        rules?: Record<string, unknown>[];
        rules_mode?: "all" | "any"; default?: boolean
      }[],
    },
    in: [{ id: "input", dtype: "any", required: true }],
    out: [{ id: "decision", dtype: "dict" }],
    // route sockets are dynamic — derived from params.routes by the
    // compiler (backend-authoritative); the canvas adds one out-port
    // per route name (sanitized) at render time
  },
]

const BY_REF = new Map(SYSTEM_NODES.map((d) => [d.ref, d]))

/** Resolve a drag/edge ref → def. System first, then installed custom
 * ("custom:<node_id>" from the node-pack upload). */
export const nodeDef = (ref: string): NodeDef | undefined =>
  BY_REF.get(ref) ?? customDef(ref)

/** Rendered width for a node with no stored ui.w — the def's declared
 * defaultSize when it has one (the same width instantiate() stamps at
 * creation, so agent-added/-written nodes match canvas-created ones),
 * else the caller's flat fallback. */
export const defaultWidth = (ref: string, fallback: number): number =>
  nodeDef(ref)?.defaultSize?.w ?? fallback

/** Grouped for the Nodes panel, in display order. */
export function systemGroups(): { group: string; defs: NodeDef[] }[] {
  /* palette shows only the Bio partition — Files/Scripts/I/O defs stay
   * registered (validation/execution) but aren't offered as tiles */
  const order: [string, string][] = [
    ["Data", "Data Types"],
    ["Genomics", "Genomics"],
    ["Proteins", "Proteins"],
    ["Spatial", "Spatial"],
    ["Chemistry", "Chemistry"],
    ["Blueprints", "Blueprints"],
    ["AI Agent", "AI Agent"],
  ]
  return order
    .map(([cat, group]) => ({
      group,
      defs: SYSTEM_NODES.filter(
        (d) => !d.hidden && (d.groups ?? [d.category]).includes(cat)
      ),
    }))
    .filter((g) => g.defs.length > 0)
}

/** New node instance payload for add_node — defs are templates; params
 * and ports are deep-copied so instances never share state. Custom
 * defs stamp their runtime_ref + label/env so the compiled node runs
 * as its language (sys:script:*) with the pack's interpreter pin. */
export function instantiate(
  def: NodeDef,
  ui: { x: number; y: number }
): {
  kind: NodeDef["kind"]
  ref: string
  label?: string
  /** palette provenance — "custom:<node_id>" for pack-installed defs;
   *  survives parse→serialize and lands in the backend node's `raw` */
  origin?: string
  params: Record<string, unknown>
  env?: Record<string, unknown>
  in: PortSpec[]
  out: PortSpec[]
  ui: {
    x: number
    y: number
    w?: number
    h?: number
    collapsed_groups?: string[]
  }
} {
  return {
    kind: def.kind,
    ref: def.runtime_ref ?? def.ref,
    ...(def.runtime_ref ? { label: def.title, origin: def.ref } : {}),
    params: structuredClone(def.params),
    ...(def.env && Object.keys(def.env).length ? { env: structuredClone(def.env) } : {}),
    in: structuredClone(def.in),
    out: structuredClone(def.out),
    ui: {
      ...ui,
      ...(def.defaultSize ? { w: def.defaultSize.w, ...(def.defaultSize.h ? { h: def.defaultSize.h } : {}) } : {}),
      ...(def.defaultCollapsedGroups
        ? { collapsed_groups: [...def.defaultCollapsedGroups] }
        : {}),
    },
  }
}
