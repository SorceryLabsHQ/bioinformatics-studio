/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Typed sockets — the dtype registry. A port's dtype drives its color and
 * whether an edge may form; `compatible()` is the one rule both user drags
 * and agent ops go through (CANVAS_AND_ORCHESTRATOR: one validator). */

import type { CSSProperties } from "react"

export interface DTypeInfo {
  label: string
  /** a `var(--dtype-*)` reference — the palette lives in index.css with
   *  light/dark steps per theme so sockets track the app's colors */
  color: string
  description: string
}

/* dtype id → its theme var (`file:pdb` → --dtype-file-pdb) */
const dv = (dtype: string) => `var(--dtype-${dtype.replace(/:/g, "-")})`

export const DTYPES: Record<string, DTypeInfo> = {
  // ── neutral + primitives ──────────────────────────────────
  any:    { label: "any",    color: dv("any"),    description: "Accepts any type" },
  string: { label: "str",    color: dv("string"), description: "Text value" },
  int:    { label: "int",    color: dv("int"),    description: "Integer" },
  float:  { label: "float",  color: dv("float"),  description: "Floating-point number" },
  bool:   { label: "bool",   color: dv("bool"),   description: "Boolean" },
  // ── collections ───────────────────────────────────────────
  list:   { label: "list",   color: dv("list"),   description: "Array of values" },
  dict:   { label: "dict",   color: dv("dict"),   description: "Mapping / object" },
  // ── in-memory data ────────────────────────────────────────
  table:  { label: "table",  color: dv("table"),  description: "Tabular data (parquet/DataFrame)" },
  figure: { label: "figure", color: dv("figure"), description: "Plot / figure" },
  html:   { label: "html",   color: dv("html"),   description: "HTML report" },
  artifact: { label: "artifact", color: dv("artifact"), description: "Run artifact reference" },
  // ── files ─────────────────────────────────────────────────
  file:          { label: "file",   color: dv("file"),        description: "Any file path" },
  "file:fasta":  { label: "fasta",  color: dv("file:fasta"),  description: "FASTA sequences" },
  "file:fastq":  { label: "fastq",  color: dv("file:fastq"),  description: "FASTQ reads" },
  "file:bam":    { label: "bam",    color: dv("file:bam"),    description: "BAM alignments" },
  "file:sam":    { label: "sam",    color: dv("file:sam"),    description: "SAM alignments" },
  "file:bed":    { label: "bed",    color: dv("file:bed"),    description: "BED intervals" },
  "file:bedpe":  { label: "bedpe",  color: dv("file:bedpe"),  description: "BEDPE paired intervals" },
  "file:gtf":    { label: "gtf",    color: dv("file:gtf"),    description: "GTF annotations" },
  "file:gff":    { label: "gff",    color: dv("file:gff"),    description: "GFF annotations" },
  "file:vcf":    { label: "vcf",    color: dv("file:vcf"),    description: "VCF variants" },
  "file:cooler": { label: "cooler", color: dv("file:cooler"), description: "Cooler (.cool/.mcool) Hi-C" },
  "file:bigwig": { label: "bigwig", color: dv("file:bigwig"), description: "BigWig signal track" },
  "file:h5ad":   { label: "h5ad",   color: dv("file:h5ad"),   description: "AnnData single-cell" },
  "file:pdb":    { label: "pdb",    color: dv("file:pdb"),    description: "PDB structure" },
  "file:sdf":    { label: "sdf",    color: dv("file:sdf"),    description: "SDF molecules" },
  // ── viewer specs — a Structure/Track node emits a config dict a
  // viewer node consumes (N×structure → one NGL scene, N×track →
  // one HiGlass view) ──────────────────────────────────────────
  structure: { label: "structure", color: dv("structure"), description: "NGL structure spec" },
  track:     { label: "track",     color: dv("track"),     description: "HiGlass track spec" },
  // ── blueprints — a Blueprint node's configured-definition
  // reference (path + input/output maps); Loop's `body` consumes it ──
  blueprint: { label: "blueprint", color: dv("blueprint"), description: "Configured runbook reference" },
  // ── chemistry — a Ketcher node's exported structure (SMILES,
  // molfile, InChI…): a serialized molecule string ────────────────
  molecule: { label: "mol", color: dv("molecule"), description: "Chemical structure string (SMILES/molfile/…)" },
  // ── optimization — a scorer's typed envelope {name, value,
  // higher_is_better, weight, predicted, model_version}; committed
  // values land in run_metrics ──────────────────────────────────
  score: { label: "score", color: dv("score"), description: "Scored metric envelope" },
}

/* Palette-card accents per data type: `base`
 * is the 500-step tint used for fills/borders/dot-texture at low alpha,
 * `text` the 700-step for icon + label on the pastel fill. Shared by the
 * nodes palette and the canvas node header so a dropped node matches its
 * card. */
/* Node-header textures — Settings → Appearance swaps among these
 * variants. Every tile takes the same tint color (language stripe /
 * dtype accent / def-declared stripe) so the color logic in flow-node
 * stays pattern-agnostic. */

/** diagonal stripes — the original BIS tile texture:
 * `repeating-linear-gradient(135deg, transparent 6px, color 6px)` */
export function stripePattern(color: string): { backgroundImage: string } {
  return {
    backgroundImage: `repeating-linear-gradient(135deg, transparent, transparent 6px, ${color} 6px, ${color} 12px)`,
  }
}

/** grid — two axis-aligned 2px lines on a 12px cell
 * (`linear-gradient(color 2px, transparent 2px)` ×2, tiled) */
export function gridPattern(color: string): {
  backgroundImage: string
  backgroundSize: string
} {
  return {
    backgroundImage: `linear-gradient(${color} 2px, transparent 2px), linear-gradient(90deg, ${color} 2px, transparent 2px)`,
    backgroundSize: "12px 12px",
  }
}

/** crosshatch — diagonal 2px lines both ways on a 12px tile */
export function crossPattern(color: string): { backgroundImage: string } {
  const d = (deg: number) =>
    `repeating-linear-gradient(${deg}deg, transparent, transparent 10px, ${color} 10px, ${color} 12px)`
  return { backgroundImage: `${d(45)}, ${d(135)}` }
}

export function dotPattern(color: string): {
  backgroundImage: string
  backgroundSize: string
  backgroundPosition: string
} {
  /* scattered mini circles — three tiled dot layers at staggered sizes
   * and offsets so the repeat reads as a random scatter, same dtype tint
   * as the old diagonal stripes */
  const dot = (r: number) =>
    `radial-gradient(circle, ${color} ${r}px, transparent ${r}px)`
  return {
    backgroundImage: [dot(1.6), dot(1.3), dot(1.1)].join(", "),
    backgroundSize: "17px 17px, 23px 23px, 31px 31px",
    backgroundPosition: "0 0, 6px 11px, 12px 4px",
  }
}

export type NodePatternId = "grid" | "stripes" | "crosshatch" | "dots" | "plain"

/** The Appearance-picker variants, in picker order — `plain` is a real
 *  choice (untinted header), not a missing setting. */
export const NODE_PATTERNS: {
  id: NodePatternId
  label: string
  tile: (color: string) => CSSProperties
}[] = [
  { id: "grid", label: "Grid", tile: gridPattern },
  { id: "stripes", label: "Stripes", tile: stripePattern },
  { id: "crosshatch", label: "Crosshatch", tile: crossPattern },
  { id: "dots", label: "Dots", tile: dotPattern },
  { id: "plain", label: "Plain", tile: () => ({}) },
]

/** The pattern a fresh/stale install gets — unset localStorage and
 *  unknown ids alike land here. */
export const DEFAULT_NODE_PATTERN: NodePatternId = "crosshatch"

/** stored pattern id → header style; unknown ids fall back to the
 *  default so a stale localStorage value never blanks the header. */
export function patternFor(id: string, color: string): CSSProperties {
  return (NODE_PATTERNS.find((p) => p.id === id)
    ?? NODE_PATTERNS.find((p) => p.id === DEFAULT_NODE_PATTERN)
    ?? NODE_PATTERNS[0]).tile(color)
}
export const DATA_ACCENTS: Record<string, { base: string; text: string }> = {
  string: { base: "#0ea5e9", text: "#0369a1" },
  int:    { base: "#f59e0b", text: "#b45309" },
  float:  { base: "#8b5cf6", text: "#6d28d9" },
  bool:   { base: "#84cc16", text: "#4d7c0f" },
  list:   { base: "#f43f5e", text: "#be123c" },
  dict:   { base: "#14b8a6", text: "#0f766e" },
  table:  { base: "#6366f1", text: "#4338ca" },
  structure: { base: "#10b981", text: "#047857" },
  track:     { base: "#d946ef", text: "#a21caf" },
}

/* script/custom-node header stripes by LANGUAGE — Bio's CustomNode
 * palette: every python body wears violet, every R amber, every shell
 * sky; a language-less custom node gets neutral stone. Custom nodes
 * have no dtype identity, so this is how they visually cluster. */
export const LANG_STRIPES: Record<string, string> = {
  python: "#8b5cf6",
  r: "#f59e0b",
  bash: "#0ea5e9",
  sh: "#0ea5e9",
  shell: "#0ea5e9",
}
export const CUSTOM_STRIPE = "#78716c"

export function dtypeInfo(dtype: string): DTypeInfo {
  if (DTYPES[dtype]) return DTYPES[dtype]
  // unknown file subtypes still render as files, unknown others as any
  if (dtype.startsWith("file:")) return { ...DTYPES.file, label: dtype.slice(5) }
  return DTYPES.any
}

/**
 * Edge legality: may a port carrying `out` feed a port expecting `inn`?
 *  - `any` bridges everything; identical dtypes always connect
 *  - int ⇄ float coerce
 *  - file:<sub> feeds `file` and `string` (a path is a string); file:<sub>
 *    only feeds file:<same-sub> — a fastq is never a cooler
 *  - string feeds the whole file family — a file path IS a string
 *    (mirrors backend dtypes_compatible; a bare `file` still can't
 *    prove a subtype, so file → file:<sub> keeps warning)
 */
export function compatible(out: string, inn: string): boolean {
  if (!out || !inn || out === "any" || inn === "any") return true
  if (out === inn) return true
  if ((out === "int" && inn === "float") || (out === "float" && inn === "int"))
    return true
  if (out.startsWith("file:") && (inn === "file" || inn === "string")) return true
  if (out === "file" && inn === "string") return true // a path is a string
  // and the reverse: paths are typed as strings everywhere — a string
  // carrying a path feeds `file` and `file:<sub>` alike
  if (out === "string" && (inn === "file" || inn.startsWith("file:")))
    return true
  // molecule ↔ string: a ketcher export IS a serialized structure
  // string; a string may carry a SMILES/molfile back into the editor
  if (out === "molecule" && inn === "string") return true
  if (out === "string" && inn === "molecule") return true
  // score ↔ dict: the envelope is a typed dict — mirrors backend
  if (out === "score" && inn === "dict") return true
  if (out === "dict" && inn === "score") return true
  return false
}
