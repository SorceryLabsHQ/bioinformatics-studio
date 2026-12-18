/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Agent-facing ops for a mounted NGL viewer — the `call` half of the
 * surface registration. Every op takes plain JSON in and returns plain
 * JSON out so `studioControl("call", "ngl:<id>", {op, ...})` can ferry
 * results back to a tool caller unchanged. Deps are injected getters
 * into the live viewer — the registry only ever reads current state.
 *
 * Nothing here writes files or downloads: `snapshot`/`export` return
 * their payload to the caller. */

import { interfacesToCsv } from "./model"
import {
  contactAtomsBetween,
  contactRowData,
  contactRowsToCsv,
  interfaceRows,
  residuesForAtomSele,
  selectionRows,
  type ContactRow,
} from "./contacts"
import { INTERACTIONS, SITE_SURFACE_OPTIONS, isSiteSurface, normalizeSiteTypes, type SiteSurface } from "./interactions"
import { LOOK_OPTIONS, isLook, type Look } from "./look"
import { MEASURE_KINDS, isMeasureKind, measureArity, measureUnit, measureValue, type MeasureKind } from "./measure"
import { VIEWER_COLORS } from "./constants"
import type { ProlifAnnotations } from "./prolif"
import type { CustomSelection, InterfaceHit, Measurement, ViewerItem } from "./types"

export interface NglAgentDeps {
  /** origin identity — surface id, workspace, title (node/runbook) */
  meta: () => { viewer_id: string; ws?: string; title?: string }
  stage: () => any | null
  items: () => ViewerItem[]
  customs: () => CustomSelection[]
  interfaces: () => InterfaceHit[]
  sceneBg: () => string
  addCustom: (sele: string, repr: string) => boolean
  clearCustoms: () => void
  /** isolate/hide on the main repr — the viewer's filterSele path */
  setFilterSele?: (item: ViewerItem, sele: string) => void
  /** absolute spin state — the component owns the stage call */
  setSpin: (on: boolean) => void
  setRepresentation: (item: ViewerItem, repr: string) => void
  setColor: (item: ViewerItem, scheme: string) => void
  setVisible: (item: ViewerItem, on: boolean) => void
  /** absolute binding-site state */
  setSites: (item: ViewerItem, on: boolean) => void
  setSiteCompound: (item: ViewerItem, sele: string) => void
  look: () => Look
  setLook: (look: Look) => void
  setSiteTypes: (item: ViewerItem, types: string[]) => void
  setSiteSurface: (item: ViewerItem, s: SiteSurface) => void
  addMeasure: (item: ViewerItem, kind: MeasureKind, groups: number[][]) => void
  clearMeasurements: () => void
  measurementCount: () => number
  measurements: () => Measurement[]
  /** ProLIF annotation layer the backend fingerprint attached to the
   *  spec — interaction rows + the 2D network; null when the output
   *  carries no fingerprint */
  annotations?: () => ProlifAnnotations | null
  annotationsError?: () => string | null
  /** absolute rock state — component owns stage.setRock like setSpin */
  setRock?: (on: boolean) => void
  rocking?: () => boolean
  /** 2D ligand-network overlay — open state + toggle */
  netOpen?: () => boolean
  setNetOpen?: (on: boolean) => void
  /** rasterize the open 2D ligand network to PNG — the component owns
   *  the SVG→canvas dance so tests can stub it */
  networkPng?: () => Promise<Blob>
  /** persist a rendered frame as an upload artifact — returns the raw
   *  path the model's wire can reference and the chat can preview */
  uploadImage?: (blob: Blob, name: string) => Promise<{ path: string }>
}

const OPS = [
  "snapshot", "rotate", "spin", "rock", "zoom", "center",
  "reset_view", "highlight", "clear_highlights", "contacts",
  "interactions", "network", "describe", "panel", "export",
  "set_repr", "set_color", "set_visible", "site",
  "set_look", "measure", "clear_measurements",
  "select", "count_atoms", "isolate", "hide", "show_all", "batch",
] as const

/* read ops never change the scene — the harness can schedule them
 * freely; write ops do. Reported in state so the model (and any
 * permission layer) can tell a look from a touch. */
const READ_OPS: ReadonlySet<string> = new Set([
  "snapshot", "contacts", "interactions", "network", "describe",
  "export", "select", "count_atoms",
])

/** wire-speak → canonical: "3"→3, "false"→false, "a, b"→["a","b"].
 *  Small models send strings for everything; normalize before the ops
 *  validate so slightly-off input works instead of throwing. */
const BOOL_KEYS = new Set(["on", "visible", "antialias", "trim", "transparent", "close"])
const NUM_KEYS = new Set(["key", "degrees", "radius", "factor", "duration", "limit"])
const LIST_KEYS = new Set(["types"])

const TRUE_S = new Set(["1", "true", "yes", "on"])
const FALSE_S = new Set(["0", "false", "no", "off"])

export function normalizeArgs(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === "string" && NUM_KEYS.has(k) && v.trim() !== "" && !Number.isNaN(Number(v))) {
      out[k] = Number(v)
    } else if (typeof v === "string" && BOOL_KEYS.has(k)) {
      const s = v.trim().toLowerCase()
      out[k] = TRUE_S.has(s) ? true : FALSE_S.has(s) ? false : v
    } else if (typeof v === "string" && LIST_KEYS.has(k)) {
      out[k] = v.split(",").map((s) => s.trim()).filter(Boolean)
    } else {
      out[k] = v
    }
  }
  return out
}

/** smallest edit distance — the "did you mean" machinery, ~20 lines */
function editDistance(a: string, b: string): number {
  const dp = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0]
    dp[0] = i
    for (let j = 1; j <= b.length; j++) {
      const t = dp[j]
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1))
      prev = t
    }
  }
  return dp[b.length]
}

/** closest valid option, or null when nothing is near enough */
export function closest(v: string, options: readonly string[]): string | null {
  const lv = v.toLowerCase()
  let best: string | null = null
  let bd = Infinity
  for (const o of options) {
    const d = editDistance(lv, o.toLowerCase())
    if (d < bd) { bd = d; best = o }
  }
  return best != null && bd <= Math.max(2, Math.floor(lv.length / 2)) ? best : null
}

const didYouMean = (v: string, options: readonly string[]): string => {
  const c = closest(v, options)
  return c ? ` — did you mean "${c}"?` : ""
}

/** case-insensitive enum match → canonical spelling, else null */
function enumArg(v: unknown, options: readonly string[]): string | null {
  if (typeof v !== "string") return null
  const lv = v.trim().toLowerCase()
  return options.find((o) => o.toLowerCase() === lv) ?? null
}

/** representation names an agent may pass to set_repr */
export const REPRS = [
  "cartoon", "licorice", "ball+stick", "spacefill", "surface",
  "ribbon", "backbone", "trace", "rope", "tube",
  "point", "line", "label", "contact",
] as const

const needStage = (deps: NglAgentDeps) => {
  const stage = deps.stage()
  if (!stage) throw new Error("stage not ready — structures still loading")
  return stage
}

function axisVec(axis: unknown): [number, number, number] {
  if (Array.isArray(axis) && axis.length === 3) return axis.map(Number) as [number, number, number]
  if (axis === "x") return [1, 0, 0]
  if (axis === "z") return [0, 0, 1]
  return [0, 1, 0]
}

/** resolve {key|name|index} args to a loaded structure — default: first */
function findItem(deps: NglAgentDeps, args: Record<string, unknown>): ViewerItem {
  const items = deps.items()
  if (!items.length) throw new Error("no structures loaded")
  const key = typeof args.key === "number" ? args.key : undefined
  if (key != null) {
    const it = items.find((i) => i.key === key)
    if (!it) throw new Error(`no structure with key ${key}`)
    return it
  }
  const name = typeof args.name === "string" ? args.name : undefined
  if (name != null) {
    const it = items.find((i) => i.name === name || i.name.toLowerCase() === name.toLowerCase())
    if (!it)
      throw new Error(
        `no structure named "${name}"${didYouMean(name, items.map((i) => i.name))}` +
        ` — loaded: ${items.map((i) => i.name).join(", ")}`)
    return it
  }
  return items[0]
}

/** atom index → [x,y,z] for distance math */
function atomPos(structure: any, index: number): [number, number, number] {
  const ap = structure.getAtomProxy()
  ap.index = index
  return [ap.x, ap.y, ap.z]
}

/* ── selection-language plumbing ───────────────────────────────
 * Every {sele} arg goes through parseSele: foreign dialects (PyMOL/
 * VMD) are rewritten to NGL first, then the string is fed to the real
 * parser so a malformed sele fails with the parser's own message — not
 * a downstream "matched no atoms" that hides a syntax slip. */

const DIALECT: [RegExp, string | ((m: string, g: string) => string)][] = [
  // PyMOL `chain A` / VMD `chain A` / `segid A` → NGL `:A`
  [/\b(?:chain|segi[ds]?)\s+([A-Za-z0-9']+)\b/gi, ":$1"],
  // PyMOL `resi 10-20` / VMD `resid 10` / `residue(s)` → bare range
  [/\bresi(?:d|num|due|dues)?\s+(\d+\s*(?:-\s*\d+)?)\b/gi,
    (_m, r) => r.replace(/\s+/g, "")],
  // PyMOL `resn ATP` → bare resname (NGL matches resnames directly)
  [/\bresn\s+([A-Za-z0-9]+)\b/gi, "$1"],
  // PyMOL/VMD `name CA` → NGL `.CA`
  [/\bname\s+([A-Za-z0-9'"*+-]+)\b/gi, ".$1"],
  // `element C` → `_C`
  [/\belem(?:ent)?\s+([A-Za-z]{1,2})\b/gi, "_$1"],
  // PyMOL `hetatm` → NGL `hetero`
  [/\bhetatm\b/gi, "hetero"],
]

/** foreign dialect → NGL sele; `from` records the original so the
 *  result can teach the canonical spelling back to the model */
export function translateSele(seleIn: string): { sele: string; from?: string } {
  let sele = seleIn
  for (const [re, to] of DIALECT)
    sele = sele.replace(re, to as (substring: string, ...args: any[]) => string)
  sele = sele.replace(/\s{2,}/g, " ").trim()
  return { sele, from: sele !== seleIn ? seleIn : undefined }
}

const SELE_HINT =
  "NGL sele examples: '10-20:A' ':B' '.CA' 'ligand' 'helix' " +
  "'within(5, :A)' 'not water'"

/* `within` isn't an NGL keyword — the vendored parser can't read
 * either spelling (`within 5 of X` is VMD, `within(5, X)` is just
 * unknown). We resolve it ourselves: the spatial index computes the
 * atom set and the expression is rewritten to an '@i,j' list before
 * the real parser runs, so it composes with `and`/`or`/parens.
 * '@' indices are structure-local — callers resolve against ONE
 * structure (the op's target item, else the first). */
const WITHIN_RE =
  /\bwithin\s*\(?\s*(\d+(?:\.\d+)?)\s*(?:,|\s+of)\s*((?:\([^()]*\))|[^\s(),()]+)\s*\)?/gi

function expandWithin(structure: any, sele: string): string {
  if (!structure?.spatialHash || !structure?.getAtomSet)
    throw new Error(
      `'within' resolves against one structure — pass {key} or {name}, ` +
      `or use contacts{a,b} for the cross-structure pocket scan`)
  let hit = false
  const out = sele.replace(WITHIN_RE, (_m, r, sub) => {
    hit = true
    const subSele = String(sub).replace(/^\((.*)\)$/, "$1")
    const { sele: inner } = parseSele(subSele)
    const row = contactAtomsBetween(
      structure, "all", structure, inner, Number(r))
    if (!row)
      throw new Error(`within(${r}, ${subSele}) matched nothing on this structure`)
    return row.aSele   // '@i,j,k'
  })
  if (!hit)
    throw new Error(
      `invalid within syntax "${sele}" — use within(5, sele) ` +
      `or within 5 of sele`)
  return out
}

/** translate + run the real parser — throws the parser's own error.
 *  `structure` (optional) enables within() expansion. */
export function parseSele(
  seleIn: string, structure?: any
): { sele: string; from?: string } {
  let { sele, from } = translateSele(seleIn)
  if (!sele)
    throw new Error(`empty selection from "${seleIn}" — ${SELE_HINT}`)
  if (/within/i.test(sele)) sele = expandWithin(structure, sele)
  let sel: any
  try {
    sel = new window.NGL.Selection(sele)
  } catch (e) {
    throw new Error(
      `invalid selection "${seleIn}" — ` +
      `${e instanceof Error ? e.message : String(e)} — ${SELE_HINT}`)
  }
  const perr = sel?.error ?? sel?.selection?.error
  if (perr)
    throw new Error(`invalid selection "${seleIn}" — ${perr} — ${SELE_HINT}`)
  return { sele, from }
}

/** what a sele hits on one structure — atom/residue counts, chains,
 *  a residue sample: the 'did it select what I meant' answer */
function seleSummary(it: ViewerItem, sele: string) {
  const structure = it.component?.structure
  const none = {
    structure: it.name, key: it.key, atoms: 0,
    residues: 0, chains: [] as string[], sample: [] as string[],
  }
  if (!structure?.getAtomSet) return none
  const idx = (structure
    .getAtomSet(new window.NGL.Selection(sele)).toArray() ?? []) as number[]
  if (!idx.length) return none
  const resnames = residuesForAtomSele(
    structure, `@${idx.slice(0, 4000).join(",")}`)
  return {
    structure: it.name, key: it.key, atoms: idx.length,
    residues: resnames.length,
    chains: [...new Set(resnames.map((r) => r.split(":").pop()!))],
    sample: resnames.slice(0, 8),
  }
}

/** the selectable reality — appended to no-match errors so the retry
 *  targets real chains/compounds instead of another guess */
function seleContext(deps: NglAgentDeps): string {
  const bits = deps.items().map((it) => {
    const chains = it.chains.map((c) => c.name).filter(Boolean).join(",")
    const comp = it.compounds.map((c) => c.label).join(",")
    return `${it.name}: chains ${chains || "?"}`
      + (comp ? `, compounds ${comp}` : "")
  })
  return bits.length ? ` (${bits.join("; ")})` : ""
}

/** NGL sele string → first matching atom index */
function firstAtomIndex(structure: any, sele: string): number {
  const { sele: parsed } = parseSele(sele, structure)
  const set = structure.getAtomSet(new window.NGL.Selection(parsed))
  const arr = set?.toArray?.() ?? []
  if (!arr.length) throw new Error(`selection "${parsed}" matched no atoms`)
  return arr[0]
}

function orientation(stage: any): number[] | null {
  const m = stage?.viewerControls?.getOrientation?.()
  const els = m?.elements
  return Array.isArray(els) ? Array.from(els) : null
}

export function nglViewerState(deps: NglAgentDeps): Record<string, unknown> {
  const stage = deps.stage()
  return {
    kind: "ngl",
    ...deps.meta(),
    ready: !!stage,
    structures: deps.items().map((it) => ({
      key: it.key,
      name: it.name,
      visible: it.visible,
      representation: it.representation,
      color_scheme: it.colorScheme,
      assembly: it.assembly,
      chains: it.chains.map((c) => c.name).filter(Boolean),
      residues: it.chains.reduce((n, c) => n + c.residues.length, 0),
      compounds: it.compounds.map((c) => c.label),
      sites_on: it.sitesOn,
      site_compound: it.siteCompound || null,
      site_types: it.siteTypes,
      site_surface: it.siteSurface,
      filter_sele: it.filterSele || null,
    })),
    highlights: deps.customs().map((c) => ({ id: c.id, sele: c.sele, repr: c.repr })),
    interfaces: deps.interfaces().length,
    measurements: deps.measurementCount(),
    measurement_list: deps.measurements().map((m) => ({
      id: m.id, kind: m.kind, atoms: m.atoms, structure: m.item.name,
    })),
    scene_bg: deps.sceneBg(),
    look: deps.look(),
    rocking: deps.rocking?.() ?? false,
    prolif: deps.annotations ? deps.annotations() != null : false,
    prolif_error: deps.annotationsError?.() ?? null,
    network_open: deps.netOpen?.() ?? false,
    orientation: orientation(stage),
    representations: [...REPRS],
    ops: [...OPS],
    /** ops that never mutate — safe to batch/repeat */
    read_ops: OPS.filter((o) => READ_OPS.has(o)),
  }
}

function contactsResult(rows: ContactRow[]) {
  return {
    count: rows.length,
    rows: rows.map(contactRowData),
    csv: contactRowsToCsv(rows),
  }
}

export async function nglViewerCall(
  deps: NglAgentDeps,
  op: string,
  rawArgs: Record<string, unknown>
): Promise<unknown> {
  const args = normalizeArgs(rawArgs)
  const result = await dispatch(deps, op, args)
  /* result contract — every op reports `did` (what happened) and, for
   * writes, `changed` (which knobs moved). An op may attach richer
   * `did`/`changed`/`warnings`/`next` in its own result — it wins. */
  return {
    did: op + didArgs(op, args),
    ...(READ_OPS.has(op) ? {} : { changed: [op] }),
    ...(typeof result === "object" && result !== null ? result : { value: result }),
  }
}

/** the one arg worth echoing in `did` for a glanceable summary */
const DID_KEY: Record<string, string> = {
  set_repr: "repr", set_color: "scheme", set_look: "look",
  spin: "on", site: "on", measure: "kind", zoom: "sele",
  rotate: "degrees", set_visible: "on", export: "what",
  highlight: "sele", select: "sele", isolate: "sele", hide: "sele",
}

function didArgs(op: string, args: Record<string, unknown>): string {
  const key = DID_KEY[op]
  const v = key ? args[key] : undefined
  return v === undefined ? "" : ` ${JSON.stringify(v)}`
}

async function dispatch(
  deps: NglAgentDeps,
  op: string,
  args: Record<string, unknown>
): Promise<unknown> {
  switch (op) {
    case "snapshot": {
      /* pixels go to a stored artifact, not the transcript — a data_url
       * inside a text tool result is truncated noise for the model and
       * bloat for the wire. The backend pins the file onto the next
       * vision request and the chat renders it as a thumbnail. */
      const meta = deps.meta()
      if (!deps.uploadImage)
        throw new Error("snapshot upload unavailable — no artifact sink")
      const what = args.what === "network" ? "network" : "scene"
      let blob: Blob
      if (what === "network") {
        if (!deps.networkPng)
          throw new Error("2D ligand network can't be captured here")
        blob = await deps.networkPng()
      } else {
        const stage = needStage(deps)
        blob = await stage.makeImage({
          factor: typeof args.factor === "number" ? args.factor : 1,
          antialias: args.antialias !== false,
          trim: args.trim !== false,
          ...(typeof args.transparent === "boolean" ? { transparent: args.transparent } : {}),
        })
      }
      const name = `${what === "network" ? "ngl-network" : "ngl-snapshot"}-${Date.now()}.png`
      const { path } = await deps.uploadImage(blob, name)
      return {
        image: {
          path, what, bytes: blob.size, viewer: meta.viewer_id,
          caption: `${what} snapshot — ${meta.title || meta.viewer_id}`,
        },
      }
    }
    case "rotate": {
      const stage = needStage(deps)
      const NGL = window.NGL
      const vc = stage.viewerControls
      const m = vc?.getOrientation?.()
      const deg = typeof args.degrees === "number" ? args.degrees : 30
      if (!m || !NGL?.Matrix4 || !NGL?.Vector3)
        throw new Error("camera controls unavailable on this stage")
      const axis = new NGL.Vector3(...axisVec(args.axis)).normalize()
      const rot = new NGL.Matrix4().makeRotationAxis(axis, (deg * Math.PI) / 180)
      m.premultiply(rot)
      vc.orient(m)
      return { axis: axisVec(args.axis), degrees: deg, orientation: orientation(stage), changed: ["camera"] }
    }
    case "spin": {
      needStage(deps)
      deps.setSpin(args.on !== false)
      return { on: args.on !== false, changed: ["camera"] }
    }
    case "rock": {
      needStage(deps)
      if (!deps.setRock) throw new Error("rock unsupported on this viewer")
      deps.setRock(args.on !== false)
      return { on: args.on !== false, changed: ["camera"] }
    }
    case "zoom":
    case "center":
    /* models say "center the molecule" far more often than "zoom" —
     * NGL calls it autoView; both ops are the same center-and-fit */
    case "recenter":
    case "focus": {
      const stage = needStage(deps)
      if (typeof args.factor === "number" && args.factor > 0) {
        /* relative zoom — camera dolly to z/factor (>1 in, <1 out) */
        const cam = stage.viewer?.camera
        const z = cam?.position?.z
        if (typeof z !== "number")
          throw new Error("camera zoom unavailable on this stage")
        const dur = typeof args.duration === "number" ? args.duration : 200
        stage.animationControls.zoom(z / args.factor, dur)
        return { zoomed: true, factor: args.factor, changed: ["camera"] }
      }
      const seleIn = typeof args.sele === "string" && args.sele.trim() ? args.sele : undefined
      const sele = seleIn
        ? parseSele(seleIn, deps.items()[0]?.component?.structure).sele
        : undefined
      if (args.key == null && args.name == null) {
        stage.autoView?.(sele)
        return { zoomed: true, key: null, sele: sele ?? null, changed: ["camera"] }
      }
      const it = findItem(deps, args)
      it.component.autoView(sele)
      return { zoomed: true, key: it.key, sele: sele ?? null, changed: ["camera"] }
    }
    case "reset_view": {
      const stage = needStage(deps)
      stage.autoView?.()
      return { reset: true, changed: ["camera"] }
    }
    case "select":
    case "count_atoms": {
      /* dry-run a sele — atom/residue counts + residue samples before
       * a highlight commits; the verify half of compose→check→apply */
      needStage(deps)
      const seleIn = typeof args.sele === "string" ? args.sele.trim() : ""
      if (!seleIn)
        throw new Error(
          "select needs {sele} e.g. '10-20:A', 'ligand', 'within(5, :B)'")
      /* within() resolves on ONE structure — scope the probe to the
       * target item (or the first) when it appears */
      const hasWithin = /within/i.test(seleIn)
      const probe = args.key != null || args.name != null || hasWithin
        ? [findItem(deps, args)] : deps.items()
      if (!probe.length) throw new Error("no structures loaded")
      const { sele, from } = parseSele(seleIn, probe[0]?.component?.structure)
      const per = probe.map((it) => seleSummary(it, sele))
      const atoms = per.reduce((n, s) => n + s.atoms, 0)
      return {
        sele,
        ...(from ? { translated_from: from } : {}),
        matched: atoms > 0,
        atoms,
        ...(hasWithin ? { resolved_on: probe[0].name } : {}),
        per_structure: per,
        ...(atoms === 0
          ? { hint: "no atoms matched" + seleContext(deps) }
          : {}),
      }
    }
    case "highlight": {
      needStage(deps)
      const seleIn = typeof args.sele === "string" ? args.sele.trim() : ""
      if (!seleIn) throw new Error("highlight needs {sele}")
      /* within() resolves on the first structure — the highlight sele
       * still applies across items, the '@' atoms came from this one */
      const { sele, from } =
        parseSele(seleIn, deps.items()[0]?.component?.structure)
      const reprIn = typeof args.repr === "string" && args.repr.trim() ? args.repr : "spacefill"
      const repr = enumArg(reprIn, REPRS)
      if (!repr)
        throw new Error(
          `unknown representation "${reprIn}"${didYouMean(reprIn, REPRS)} — options: ${REPRS.join(", ")}`)
      const applied = deps.addCustom(sele, repr)
      if (!applied)
        throw new Error(
          `selection "${sele}" matched no atoms` + seleContext(deps) +
          " — probe with op 'select' first; 'site' finds binding pockets")
      /* report the match so a valid-but-wrong sele ('protein' → 4k
       * atoms) shows up in the reply instead of on screen */
      const per = deps.items().map((it) => seleSummary(it, sele))
      const atoms = per.reduce((n, s) => n + s.atoms, 0)
      return {
        applied: true, sele,
        ...(from ? { translated_from: from } : {}),
        repr,
        atoms,
        residues: per.reduce((n, s) => n + s.residues, 0),
        sample: per.flatMap((s) => s.sample).slice(0, 8),
        ...(atoms > 1500 ? { warnings: [
          `highlighted ${atoms} atoms — 'show ONLY this selection' ` +
          "is isolate{sele}; highlight adds a repr, it can't hide",
        ] } : {}),
        changed: ["highlights"],
      }
    }
    case "isolate":
    case "filter": {
      /* 'show me JUST the site' — the seq-dock Isolate path; highlight
       * can't hide, this filters the main repr to the sele */
      needStage(deps)
      if (!deps.setFilterSele)
        throw new Error("isolate unsupported on this viewer")
      const seleIn = typeof args.sele === "string" ? args.sele.trim() : ""
      if (!seleIn)
        throw new Error(
          "isolate needs {sele} — shows ONLY matching atoms; " +
          "'show_all' restores the full view")
      const it = findItem(deps, args)
      const { sele, from } = parseSele(seleIn, it.component?.structure)
      deps.setFilterSele(it, sele)
      const s = seleSummary(it, sele)
      return {
        isolated: sele,
        ...(from ? { translated_from: from } : {}),
        key: it.key, name: it.name, atoms: s.atoms,
        residues: s.residues, sample: s.sample,
        changed: ["filter"],
      }
    }
    case "hide": {
      needStage(deps)
      if (!deps.setFilterSele)
        throw new Error("hide unsupported on this viewer")
      const seleIn = typeof args.sele === "string" ? args.sele.trim() : ""
      if (!seleIn) throw new Error("hide needs {sele}")
      const it = findItem(deps, args)
      const { sele, from } = parseSele(seleIn, it.component?.structure)
      deps.setFilterSele(it, `not (${sele})`)
      return {
        hidden: sele,
        ...(from ? { translated_from: from } : {}),
        key: it.key, name: it.name, changed: ["filter"],
      }
    }
    case "show_all":
    case "unisolate":
    case "reset_filter": {
      if (!deps.setFilterSele)
        throw new Error("show_all unsupported on this viewer")
      const items = deps.items()
      items.forEach((it) => deps.setFilterSele!(it, ""))
      return { shown: "all", cleared: items.length, changed: ["filter"] }
    }
    case "clear_highlights": {
      deps.clearCustoms()
      return { cleared: true, changed: ["highlights"] }
    }
    case "contacts": {
      needStage(deps)
      const radius = typeof args.radius === "number" ? args.radius : 4.5
      const aIn = typeof args.a === "string" && args.a.trim() ? args.a : undefined
      const bIn = typeof args.b === "string" && args.b.trim() ? args.b : undefined
      if ((aIn && /within/i.test(aIn)) || (bIn && /within/i.test(bIn)))
        throw new Error(
          "within is structure-local — select{sele, key} resolves it " +
          "on one structure; contacts{a,b} scans whole pairs " +
          "e.g. a='ligand' b='polymer'")
      const a = aIn ? parseSele(aIn).sele : undefined
      const b = bIn ? parseSele(bIn).sele : undefined
      const rows = a || b
        ? selectionRows(deps.items(), radius, a ?? "ligand", b ?? "polymer")
        : interfaceRows(deps.items(), radius)
      return contactsResult(rows)
    }
    case "interactions": {
      /* the backend ProLIF fingerprint the output carries — the rows
       * the 3D contact cylinders and the 2D diagram are drawn from */
      const ann = deps.annotations?.() ?? null
      const rows = ann?.rows ?? []
      const type = typeof args.type === "string" ? args.type.trim().toLowerCase() : null
      const residue = typeof args.residue === "string" ? args.residue.trim().toUpperCase() : null
      const limit = typeof args.limit === "number" && args.limit > 0 ? args.limit : 200
      const kept = rows
        .filter((r) => (!type || r.type.toLowerCase() === type)
          && (!residue || r.residue.toUpperCase().includes(residue)))
        .slice(0, limit)
      const byType: Record<string, number> = {}
      for (const r of rows) byType[r.type] = (byType[r.type] ?? 0) + 1
      return {
        count: kept.length,
        total: rows.length,
        residues: new Set(rows.map((r) => r.residue)).size,
        by_type: byType,
        rows: kept.map((r) => ({
          residue: r.residue, type: r.type, sele: r.sele,
          distance: r.distance,
        })),
        ...(rows.length ? {} : {
          note: deps.annotationsError?.()
            ?? "no ProLIF annotation on this output — run a fingerprint "
               + "node or use contacts for a geometric scan",
        }),
      }
    }
    case "network": {
      /* the 2D ligand-interaction diagram's data — residue contact
       * lists + legend; the mol depiction svg stays on the client */
      const net = deps.annotations?.()?.network ?? null
      if (!net)
        return {
          open: deps.netOpen?.() ?? false,
          note: "no 2D interaction diagram on this output",
        }
      return {
        open: deps.netOpen?.() ?? false,
        residues: net.legend.residues.map((r) => r.name),
        types: net.legend.types.map((t) => t.name),
        contacts: net.info,
        hint: "snapshot {what:'network'} captures the diagram itself "
              + "(vision models only)",
      }
    }
    case "state":
    case "status":
      /* models conflate the chrome 'state' action with a viewer op —
       * it IS the viewer's state blob, not an unknown op */
      return nglViewerState(deps)
    case "describe": {
      /* prose-ready scene summary — the text-only model's answer to
       * "what am I looking at" */
      const items = deps.items()
      const ann = deps.annotations?.() ?? null
      const out: Record<string, unknown> = {
        title: deps.meta().title ?? deps.meta().viewer_id,
        ready: !!deps.stage(),
        structures: items.map((it) => ({
          key: it.key, name: it.name, representation: it.representation,
          chains: it.chains.map((c) => c.name).filter(Boolean),
          residues: it.chains.reduce((n, c) => n + c.residues.length, 0),
          compounds: it.compounds.map((c) => c.label),
          visible: it.visible,
        })),
        highlights: deps.customs().map((c) => `${c.sele} (${c.repr})`),
        measurements: deps.measurementCount(),
      }
      if (ann) {
        out.interactions = {
          rows: ann.rows.length,
          residues: [...new Set(ann.rows.map((r) => r.residue))],
          types: [...new Set(ann.rows.map((r) => r.type))],
          network_diagram: ann.network != null,
        }
      } else if (deps.annotationsError?.()) {
        out.interactions_error = deps.annotationsError()
      }
      return out
    }
    case "panel": {
      if (!deps.setNetOpen)
        throw new Error("panel ops unsupported on this viewer")
      const which = typeof args.open === "string" ? args.open : null
      const on = args.close === true ? false
        : which === "network" ? true
        : args.on !== false
      if (on && !(deps.annotations?.()?.network))
        throw new Error(
          "no 2D interaction diagram on this output — the ProLIF "
          + "fingerprint didn't ship a network")
      deps.setNetOpen(on)
      return { panel: "network", open: on, changed: ["panel"] }
    }
    case "batch": {
      /* look-act-look in one round trip — run ops in order, optional
       * trailing snapshot rides the same reply */
      const list = Array.isArray(args.ops) ? args.ops : null
      if (!list?.length) throw new Error("batch needs {ops:[{op,args?},…]}")
      if (list.length > 20) throw new Error("batch capped at 20 ops")
      const results: Record<string, unknown>[] = []
      for (const s of list) {
        const sub = typeof s === "object" && s !== null ? s as Record<string, unknown> : {}
        const subOp = String(sub.op ?? "")
        if (subOp === "batch") throw new Error("batch can't nest")
        if (!(OPS as readonly string[]).includes(subOp))
          throw new Error(`unknown op "${subOp}"${didYouMean(subOp, OPS)} — ops: ${OPS.join(", ")}`)
        try {
          const r = await dispatch(
            deps, subOp,
            normalizeArgs(
              typeof sub.args === "object" && sub.args !== null
                ? sub.args as Record<string, unknown> : {}))
          results.push({ op: subOp, ok: true, ...(typeof r === "object" && r !== null ? r as object : { value: r }) })
        } catch (e) {
          results.push({ op: subOp, ok: false, error: e instanceof Error ? e.message : String(e) })
          if (args.stop_on_error !== false) break
        }
      }
      if (args.snapshot === true)
        results.push({
          op: "snapshot", ok: true,
          ...(await dispatch(deps, "snapshot", {})) as object,
        })
      return { results, ran: results.filter((r) => r.ok).length }
    }
    case "export": {
      needStage(deps)
      const what = args.what === "interfaces" ? "interfaces" : "contacts"
      if (what === "interfaces") {
        // prefer the on-screen computation if the user already ran it —
        // same enumeration, so a fresh compute is identical anyway
        const hits = deps.interfaces()
        const csv = hits.length
          ? interfacesToCsv(hits)
          : contactRowsToCsv(interfaceRows(deps.items(), 4.5))
        return { filename: "ngl-interfaces.csv", mime: "text/csv", rows: hits.length || undefined, csv }
      }
      const radius = typeof args.radius === "number" ? args.radius : 4.5
      const aIn = typeof args.a === "string" && args.a.trim() ? args.a : "ligand"
      const bIn = typeof args.b === "string" && args.b.trim() ? args.b : "polymer"
      if (/within/i.test(aIn) || /within/i.test(bIn))
        throw new Error(
          "within is structure-local — select{sele, key} resolves it " +
          "on one structure; contacts{a,b} scans whole pairs")
      const rows = selectionRows(
        deps.items(), radius, parseSele(aIn).sele, parseSele(bIn).sele)
      return { filename: "ngl-contacts.csv", mime: "text/csv", rows: rows.length, csv: contactRowsToCsv(rows) }
    }
    case "set_repr": {
      needStage(deps)
      if (args.sele != null)
        throw new Error(
          "set_repr is per-structure — {sele} isn't supported; " +
          "use highlight{sele, repr} to spotlight a selection or " +
          "isolate{sele} to show only it")
      const reprIn = typeof args.repr === "string" ? args.repr.trim() : ""
      if (!reprIn) throw new Error(`set_repr needs {repr} — options: ${REPRS.join(", ")}`)
      const repr = enumArg(reprIn, REPRS)
      if (!repr)
        throw new Error(
          `unknown representation "${reprIn}"${didYouMean(reprIn, REPRS)} — options: ${REPRS.join(", ")}`)
      const targets =
        args.key != null || args.name != null ? [findItem(deps, args)] : deps.items()
      targets.forEach((it) => deps.setRepresentation(it, repr))
      return { repr, applied_to: targets.map((i) => i.key), changed: ["representation"] }
    }
    case "set_color": {
      needStage(deps)
      if (args.sele != null)
        throw new Error(
          "set_color is per-structure — {sele} isn't supported; " +
          "use highlight{sele} to spotlight a selection or " +
          "isolate{sele} to show only it")
      const schemeIn = (
        typeof args.scheme === "string" ? args.scheme
          : typeof args.color === "string" ? args.color : ""
      ).trim()
      if (!schemeIn)
        throw new Error(
          "set_color needs {scheme} e.g. element, hydrophobicity, chainid")
      const schemes = VIEWER_COLORS.map((o) => o.value)
      const scheme = enumArg(schemeIn, schemes)
      if (!scheme)
        throw new Error(
          `unknown color scheme "${schemeIn}"${didYouMean(schemeIn, schemes)} — options: ${schemes.join(", ")}`)
      const targets =
        args.key != null || args.name != null ? [findItem(deps, args)] : deps.items()
      targets.forEach((it) => deps.setColor(it, scheme))
      return { scheme, applied_to: targets.map((i) => i.key), changed: ["color"] }
    }
    case "set_visible": {
      needStage(deps)
      if (args.sele != null)
        throw new Error(
          "set_visible is per-structure — {sele} isn't " +
          "supported; isolate{sele} shows only a selection, " +
          "hide{sele} drops it from view")
      const it = findItem(deps, args)
      // models send {visible:false} just as often as {on:false}
      const on = typeof args.visible === "boolean"
        ? args.visible : args.on !== false
      deps.setVisible(it, on)
      return { key: it.key, name: it.name, visible: on, changed: ["visible"] }
    }
    case "site": {
      needStage(deps)
      const it = findItem(deps, args)
      if (typeof args.compound === "string" && args.compound.trim())
        deps.setSiteCompound(it, args.compound.trim())
      const warnings: string[] = []
      if (args.types !== undefined) {
        if (!Array.isArray(args.types))
          throw new Error(
            `site {types} must be a list — options: ${INTERACTIONS.map((i) => i.key).join(", ")}`)
        const known = INTERACTIONS.map((i) => i.key)
        const bad = args.types.filter((t) => typeof t !== "string" || !known.includes(t))
        for (const t of bad)
          warnings.push(`dropped unknown site type ${JSON.stringify(t)}${didYouMean(String(t), known)}`)
        deps.setSiteTypes(it, normalizeSiteTypes(args.types) ?? [])
      }
      if (args.surface !== undefined) {
        const surface = enumArg(args.surface, SITE_SURFACE_OPTIONS.map((o) => o.value))
        if (!surface || !isSiteSurface(surface))
          throw new Error(
            `site {surface} — options: ${SITE_SURFACE_OPTIONS.map((o) => o.value).join(", ")}` +
            didYouMean(String(args.surface), SITE_SURFACE_OPTIONS.map((o) => o.value)))
        deps.setSiteSurface(it, surface)
      }
      const on = args.on !== false
      deps.setSites(it, on)
      /* toggleSites swallows a failed pocket build (flash + console.warn)
       * — verify the state landed instead of claiming `on` blindly */
      const applied = it.sitesOn === on
      if (on && !applied)
        warnings.push(
          `site didn't turn on — no ligand atoms resolved in ${it.name} ` +
          `(compound ${JSON.stringify(it.siteCompound || "ligand")}); ` +
          "check the structure has ligands or set {compound}")
      return {
        key: it.key, name: it.name, sites: it.sitesOn,
        compound: (args.compound ?? it.siteCompound) || "ligand",
        types: it.siteTypes, surface: it.siteSurface,
        changed: applied ? ["site"] : [],
        ...(warnings.length ? { warnings } : {}),
      }
    }
    case "set_look": {
      needStage(deps)
      const lookIn = typeof args.look === "string" ? args.look.trim() : ""
      const look = enumArg(lookIn, LOOK_OPTIONS.map((o) => o.value))
      if (!look || !isLook(look))
        throw new Error(
          `set_look needs {look} — options: ${LOOK_OPTIONS.map((o) => o.value).join(", ")}` +
          didYouMean(lookIn, LOOK_OPTIONS.map((o) => o.value)))
      deps.setLook(look)
      return { look, changed: ["look"] }
    }
    case "measure": {
      needStage(deps)
      const it = findItem(deps, args)
      const structure = it.component?.structure
      if (!structure) throw new Error(`no structure behind ${it.name}`)
      /* distance pairs keep their old spellings ({pairs}, {a,b});
       * {atoms:[i,j,k(,l)]} or {atoms:[[…],[…]]} covers angles and
       * dihedrals — kind is inferred from group length unless given */
      let kind: MeasureKind = "distance"
      if (args.kind !== undefined) {
        const k = enumArg(args.kind, MEASURE_KINDS)
        if (!k || !isMeasureKind(k))
          throw new Error(
            `measure {kind} — options: ${MEASURE_KINDS.join(", ")}` +
            didYouMean(String(args.kind), MEASURE_KINDS))
        kind = k
      }
      const groups: number[][] = []
      if (Array.isArray(args.pairs)) {
        for (const p of args.pairs) {
          if (!Array.isArray(p) || p.length !== 2 || !p.every((n) => Number.isInteger(n)))
            throw new Error("pairs must be [[atomIndexA, atomIndexB], …]")
          groups.push(p)
        }
      } else if (Array.isArray(args.atoms)) {
        const gs = args.atoms.every((n) => Number.isInteger(n)) ? [args.atoms] : args.atoms
        for (const g of gs) {
          if (!Array.isArray(g) || g.length < 2 || g.length > 4 || !g.every((n) => Number.isInteger(n)))
            throw new Error("atoms must be 2–4 atom indices, or a list of those")
          groups.push(g)
        }
        if (args.kind === undefined)
          kind = groups[0].length === 2 ? "distance" : groups[0].length === 3 ? "angle" : "dihedral"
      } else if (typeof args.a === "string" && typeof args.b === "string") {
        groups.push([firstAtomIndex(structure, args.a), firstAtomIndex(structure, args.b)])
      }
      if (!groups.length)
        throw new Error("measure needs {pairs:[[i,j],…]}, {atoms:[i,j,k(,l)]}, or {a,b} selections")
      const bad = groups.find((g) => g.length !== measureArity(kind))
      if (bad)
        throw new Error(`${kind} needs ${measureArity(kind)} atoms per measurement — got ${bad.length}`)
      deps.addMeasure(it, kind, groups)
      const measurements = groups.map((g) => ({
        kind,
        atoms: g,
        value: +measureValue(kind, g.map((i) => atomPos(structure, i) as [number, number, number])).toFixed(2),
        unit: measureUnit(kind),
      }))
      const out: Record<string, unknown> = {
        structure: it.name, kind, count: groups.length, measurements,
        changed: ["measurements"],
      }
      if (kind === "distance")
        out.distances = measurements.map((m) => ({
          a: m.atoms[0], b: m.atoms[1], dist_angstrom: m.value,
        }))
      return out
    }
    case "clear_measurements": {
      const n = deps.measurementCount()
      deps.clearMeasurements()
      return { cleared: n, changed: ["measurements"] }
    }
    default:
      throw new Error(`unknown op "${op}"${didYouMean(op, OPS)} — ops: ${OPS.join(", ")}`)
  }
}
