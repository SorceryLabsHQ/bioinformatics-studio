/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Field-form for the Structure/Track data nodes — the same layout as
 * Sorcery Studio's DataTypeNode (labeled rows, real selects for
 * the enums, JSON textarea for options) instead of one raw JSON blob.
 * Every field writes a merged params.value dict — the spec stays the
 * node's single value param, so execution is untouched. */

import { Handle, Position } from "@xyflow/react"
import { useCanvas } from "../store"
import { cn } from "@/lib/utils"
import { dtypeInfo } from "../model/dtypes"
import { portHandleCls } from "../port-handle"
import { INTERACTIONS, SITE_SURFACE_OPTIONS } from "./ngl/interactions"
import { LOOK_OPTIONS } from "./ngl/look"
import type { PortSpec } from "../model/types"

/* ── option tables — verbatim from Bio's DataTypeNode ─────────────── */

const HIGLASS_FILE_TYPES: Record<string, { label: string; tracks: string[] }> = {
  cooler:     { label: "Cooler (.mcool/.cool)",     tracks: ["heatmap", "horizontal-heatmap", "vertical-heatmap", "1d-heatmap"] },
  bigwig:     { label: "BigWig (.bw/.bigwig)",      tracks: ["line", "bar", "horizontal-line", "horizontal-bar", "1d-heatmap"] },
  bed:        { label: "BED (.bed)",                tracks: ["bedlike", "bar", "horizontal-bar"] },
  bed2d:      { label: "BEDPE (.bedpe/.bed2d)",     tracks: ["2d-rectangle-domains", "horizontal-2d-rectangle-domains", "vertical-2d-rectangle-domains"] },
  vcf:        { label: "VCF (.vcf/.vcf.gz)",        tracks: ["bedlike"] },
  gff:        { label: "GFF/GTF (.gff/.gtf)",       tracks: ["gene-annotations", "horizontal-gene-annotations"] },
  chromsizes: { label: "Chrom sizes (.sizes)",      tracks: ["chromosome-labels", "horizontal-chromosome-labels", "vertical-chromosome-labels"] },
  hitile:     { label: "Hitile (.hitile)",          tracks: ["line", "bar", "horizontal-line", "horizontal-bar"] },
  multivec:   { label: "Multivec (.multivec/.mv5)", tracks: ["heatmap", "horizontal-multivec", "vertical-multivec"] },
}

const HIGLASS_POSITIONS = ["center", "top", "bottom", "left", "right", "whole", "gallery"]

const NGL_FILE_TYPES: Record<string, string> = {
  auto: "Auto (from extension)",
  pdb: "PDB (.pdb/.ent)",
  cif: "mmCIF (.cif/.mmcif)",
  gro: "GRO (.gro)",
  pqr: "PQR (.pqr)",
  mol2: "MOL2 (.mol2)",
  sdf: "SDF (.sdf)",
}

const NGL_REPRESENTATIONS = [
  "cartoon", "backbone", "ball+stick", "licorice", "hyperball",
  "line", "point", "ribbon", "surface", "rocket", "helixorient",
  "contact", "distance", "label",
]

const NGL_COLOR_SCHEMES = [
  "default", "atomindex", "chainindex", "chainname", "element",
  "residueindex", "resname", "sstruc", "uniform", "molecule",
  "bfactor", "hydrophobicity", "occupancy", "random",
]

const DEFAULT_STRUCTURE_SPEC = {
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
  role: "auto",
  smiles: "",
  ligand_resname: "",
  name: "",
  options: "",
}

const DEFAULT_TRACK_SPEC = {
  file_path: "",
  file_type: "cooler",
  track_type: "auto",
  position: "center",
  name: "",
  view_group: 0,
  options: "",
}

/* ── field primitives — same row rhythm as the rest of the node ───── */

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <div className="mb-0.5 text-[9px] text-muted-foreground">{label}</div>
      {children}
    </div>
  )
}

const inputCls =
  "nodrag h-6 w-full rounded border border-border/60 bg-transparent px-1.5 text-[11px] outline-none focus:border-primary/60"
const selectCls = `${inputCls} cursor-pointer bg-background`
const areaCls =
  "nodrag w-full resize-y rounded border border-border/60 bg-transparent px-1.5 py-1 font-mono text-[10px] outline-none focus:border-primary/60"

function Select({
  value,
  options,
  onChange,
}: {
  value: string
  options: [string, string][]
  onChange: (v: string) => void
}) {
  return (
    <select
      className={selectCls}
      value={value}
      onChange={(e) => onChange(e.target.value)}
    >
      {options.map(([v, label]) => (
        <option key={v} value={v}>
          {label}
        </option>
      ))}
    </select>
  )
}

/* ── the form — one of two shapes, keyed by the node's dtype ──────── */

export function SpecFields({
  tabId,
  nodeId,
  dtype,
  value,
  port,
}: {
  tabId: string
  nodeId: string
  dtype: "structure" | "track"
  value: unknown
  /** the `value` out-port — mounts the source handle so the row stays
   *  connectable (same rule as ParamRow) */
  port?: PortSpec
}) {
  const apply = useCanvas((s) => s.apply)
  // an edge into the file_path socket feeds the path — the typed field
  // mutes (it stays visible so un-wiring restores it, but exec ignores
  // it while the port is linked)
  const wiredPath = useCanvas((s) =>
    (s.docs[tabId]?.model.edges ?? []).some(
      (e) => e.to === `${nodeId}.file_path`
    )
  )
  const defaults = dtype === "structure" ? DEFAULT_STRUCTURE_SPEC : DEFAULT_TRACK_SPEC
  const spec: Record<string, unknown> =
    value && typeof value === "object" && !Array.isArray(value)
      ? { ...defaults, ...(value as Record<string, unknown>) }
      : { ...defaults }
  const set = (k: string, v: unknown) =>
    apply(tabId, [{ op: "set_param", id: nodeId, key: "value", value: { ...spec, [k]: v } }])
  const str = (k: string) => String(spec[k] ?? "")
  const info = dtypeInfo(dtype)

  return (
    <div className="relative flex flex-col gap-1.5 px-2 py-1.5">
      {port && (
        <Handle
          type="source"
          position={Position.Right}
          id={port.id}
          className={portHandleCls("out")}
          style={{ background: info.color }}
        />
      )}
      <Field label={wiredPath ? "File Path — wired" : "File Path"}>
        <textarea
          className={cn(
            areaCls,
            wiredPath && "cursor-not-allowed opacity-50"
          )}
          rows={2}
          defaultValue={str("file_path")}
          placeholder={dtype === "structure" ? "structures/1CKB.pdb" : "data/sample.mcool"}
          disabled={wiredPath}
          title={
            wiredPath
              ? "fed by the wired file_path input — unlink the edge to type a path"
              : undefined
          }
          onBlur={(e) => set("file_path", e.target.value)}
        />
      </Field>

      {dtype === "structure" ? (
        <>
          <Field label="PDB ID (fetched from RCSB if no file path)">
            <input
              className={cn(
                `${inputCls} font-mono uppercase`,
                wiredPath && "cursor-not-allowed opacity-50"
              )}
              defaultValue={str("pdb_id")}
              placeholder="1CRN"
              maxLength={4}
              disabled={wiredPath}
              title={
                wiredPath
                  ? "ignored while file_path is wired"
                  : undefined
              }
              onBlur={(e) => set("pdb_id", e.target.value)}
            />
          </Field>
          <div className="grid grid-cols-2 gap-1.5">
            <Field label="File Type">
              <Select
                value={str("file_type")}
                options={Object.entries(NGL_FILE_TYPES)}
                onChange={(v) => set("file_type", v)}
              />
            </Field>
            <Field label="Representation">
              <Select
                value={str("representation")}
                options={NGL_REPRESENTATIONS.map((r) => [r, r])}
                onChange={(v) => set("representation", v)}
              />
            </Field>
          </div>
          <div className="grid grid-cols-2 gap-1.5">
            <Field label="Color Scheme">
              <Select
                value={str("color_scheme")}
                options={NGL_COLOR_SCHEMES.map((c) => [c, c])}
                onChange={(v) => set("color_scheme", v)}
              />
            </Field>
            <Field label="Name (optional)">
              <input
                className={inputCls}
                defaultValue={str("name")}
                placeholder="Protein A"
                onBlur={(e) => set("name", e.target.value)}
              />
            </Field>
          </div>
          <div className="grid grid-cols-2 gap-1.5">
            {/* look is scene-level — the backend hoists the first set
             *  entry's look onto the scene spec */}
            <Field label="Look">
              <Select
                value={str("look") || "flat"}
                options={LOOK_OPTIONS.map((o) => [o.value, o.label])}
                onChange={(v) => set("look", v === "flat" ? "" : v)}
              />
            </Field>
            <Field label="Assembly (optional)">
              <input
                className={inputCls}
                defaultValue={str("assembly")}
                placeholder="AU"
                onBlur={(e) => set("assembly", e.target.value)}
              />
            </Field>
          </div>
          <label className="flex items-center gap-1.5 text-[11px]">
            <input
              type="checkbox"
              className="nodrag size-3 accent-primary"
              checked={spec.auto_preset === true}
              onChange={(e) => set("auto_preset", e.target.checked)}
            />
            Auto extras — ligands as sticks, ions as spheres
          </label>
          <label className="flex items-center gap-1.5 text-[11px]">
            <input
              type="checkbox"
              className="nodrag size-3 accent-primary"
              checked={spec.sites_on === true}
              onChange={(e) => set("sites_on", e.target.checked)}
            />
            Show binding site at load
          </label>
          {spec.sites_on === true && (
            <div className="space-y-1.5 rounded border border-border/50 p-1.5">
              <div className="grid grid-cols-2 gap-1.5">
                <Field label="Ligand sele (optional)">
                  <input
                    className={inputCls}
                    defaultValue={str("site_compound")}
                    placeholder="all ligands"
                    onBlur={(e) => set("site_compound", e.target.value)}
                  />
                </Field>
                <Field label="Pocket surface">
                  <Select
                    value={str("site_surface") || "hydrophobicity"}
                    options={SITE_SURFACE_OPTIONS.map((o) => [o.value, o.label])}
                    onChange={(v) => set("site_surface", v)}
                  />
                </Field>
              </div>
              <Field label="Interaction types (comma list — blank = defaults)">
                <input
                  className={cn(inputCls, "font-mono")}
                  defaultValue={
                    Array.isArray(spec.site_types)
                      ? (spec.site_types as string[]).join(", ")
                      : str("site_types")
                  }
                  placeholder={INTERACTIONS.filter((i) => i.on)
                    .map((i) => i.key)
                    .join(", ")}
                  onBlur={(e) =>
                    set(
                      "site_types",
                      e.target.value
                        .split(",")
                        .map((s) => s.trim())
                        .filter(Boolean)
                    )
                  }
                />
              </Field>
            </div>
          )}
          {/* ProLIF auto-annotations — how the viewer's inline
           *  fingerprint should read THIS entry. auto = by file type
           *  (sdf/mol2/pdbqt → ligand, pdb/cif/gro → protein) */}
          <div className="space-y-1.5 rounded border border-border/50 p-1.5">
            <div className="grid grid-cols-2 gap-1.5">
              <Field label="Interaction role">
                <Select
                  value={str("role") || "auto"}
                  options={[
                    ["auto", "Auto (by file type)"],
                    ["protein", "Protein"],
                    ["ligand", "Ligand"],
                  ]}
                  onChange={(v) => set("role", v)}
                />
              </Field>
              <Field label="Ligand resname (extract from this file)">
                <input
                  className={cn(inputCls, "font-mono uppercase")}
                  defaultValue={str("ligand_resname")}
                  placeholder="STI"
                  maxLength={4}
                  title="HETATM resname to pull out of THIS structure as the ligand — the docked-complex case"
                  onBlur={(e) => set("ligand_resname", e.target.value)}
                />
              </Field>
            </div>
            <Field label="SMILES template (pdbqt / resname ligands)">
              <input
                className={cn(inputCls, "font-mono")}
                defaultValue={str("smiles")}
                placeholder="bond orders for bond-orderless formats"
                onBlur={(e) => set("smiles", e.target.value)}
              />
            </Field>
          </div>
        </>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-1.5">
            <Field label="File Type">
              <Select
                value={str("file_type")}
                options={Object.entries(HIGLASS_FILE_TYPES).map(([k, m]) => [k, m.label])}
                onChange={(v) => {
                  // reset track_type when it isn't valid for the new
                  // file type — same rule as Bio's form
                  const meta = HIGLASS_FILE_TYPES[v] ?? HIGLASS_FILE_TYPES.cooler
                  const tt = str("track_type")
                  apply(tabId, [
                    {
                      op: "set_param",
                      id: nodeId,
                      key: "value",
                      value: {
                        ...spec,
                        file_type: v,
                        track_type: tt !== "auto" && meta.tracks.includes(tt) ? tt : "auto",
                      },
                    },
                  ])
                }}
              />
            </Field>
            <Field label="Position">
              <Select
                value={str("position")}
                options={HIGLASS_POSITIONS.map((p) => [p, p])}
                onChange={(v) => set("position", v)}
              />
            </Field>
          </div>
          <Field label="Track Type">
            <Select
              value={(() => {
                const tracks = (HIGLASS_FILE_TYPES[str("file_type")] ?? HIGLASS_FILE_TYPES.cooler).tracks
                const tt = str("track_type")
                return tt !== "auto" && tracks.includes(tt) ? tt : "auto"
              })()}
              options={[
                ["auto", `Auto (${(HIGLASS_FILE_TYPES[str("file_type")] ?? HIGLASS_FILE_TYPES.cooler).tracks[0]})`],
                ...(HIGLASS_FILE_TYPES[str("file_type")] ?? HIGLASS_FILE_TYPES.cooler).tracks.map(
                  (t): [string, string] => [t, t]
                ),
              ]}
              onChange={(v) => set("track_type", v)}
            />
          </Field>
          <div className="grid grid-cols-2 gap-1.5">
            <Field label="Name (optional)">
              <input
                className={inputCls}
                defaultValue={str("name")}
                placeholder="Replicates"
                onBlur={(e) => set("name", e.target.value)}
              />
            </Field>
            <Field label="View Group">
              <input
                className={inputCls}
                type="number"
                defaultValue={Number(spec.view_group ?? 0)}
                onBlur={(e) => {
                  if (Number.isNaN(e.target.valueAsNumber)) return
                  set("view_group", e.target.valueAsNumber)
                }}
              />
            </Field>
          </div>
        </>
      )}

      <Field label="Options (JSON, optional)">
        <textarea
          className={areaCls}
          rows={2}
          defaultValue={
            typeof spec.options === "string"
              ? spec.options
              : JSON.stringify(spec.options ?? {})
          }
          placeholder={
            dtype === "structure"
              ? '{"radiusScale": 0.3, "opacity": 0.8}'
              : '{"valueScaleMin": 0, "valueScaleMax": 5}'
          }
          onBlur={(e) => set("options", e.target.value)}
        />
      </Field>
    </div>
  )
}
