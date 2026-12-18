/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Option lists + human labels. Values are NGL's own identifiers (they
 * go straight to addRepresentation / colorScheme); labels are what the
 * user reads. */

export interface Option {
  value: string
  label: string
}

export const VIEWER_REPRS: Option[] = [
  { value: "cartoon", label: "Cartoon" },
  { value: "surface", label: "Surface" },
  { value: "ball+stick", label: "Ball & stick" },
  { value: "licorice", label: "Licorice" },
  { value: "ribbon", label: "Ribbon" },
  { value: "backbone", label: "Backbone" },
  { value: "spacefill", label: "Spacefill" },
  { value: "line", label: "Line" },
  { value: "rope", label: "Rope" },
  { value: "contact", label: "Contacts" },
  { value: "label", label: "Labels" },
]

export const VIEWER_COLORS: Option[] = [
  { value: "default", label: "Default" },
  { value: "chainid", label: "Chain" },
  { value: "chainname", label: "Chain name" },
  { value: "element", label: "Element" },
  { value: "residueindex", label: "Residue index" },
  { value: "resname", label: "Residue type" },
  { value: "sstruc", label: "Secondary structure" },
  { value: "bfactor", label: "B-factor" },
  { value: "hydrophobicity", label: "Hydrophobicity" },
  { value: "uniform", label: "Uniform" },
  { value: "molecule", label: "Molecule" },
  { value: "random", label: "Random" },
]

/** representations that make sense on an arbitrary atom selection */
export const SELE_REPRS: Option[] = VIEWER_REPRS.filter((o) =>
  ["ball+stick", "licorice", "surface", "spacefill", "contact", "label"].includes(
    o.value,
  ),
)

const labelOf = (list: Option[], value: string) =>
  list.find((o) => o.value === value)?.label ?? value

export const reprLabel = (value: string) => labelOf(VIEWER_REPRS, value)
export const colorLabel = (value: string) => labelOf(VIEWER_COLORS, value)

/** A spec that names no representation gets the Mol* / PDBe-style
 *  auto preset: the main repr (cartoon) plus the non-polymer pieces a
 *  bare cartoon hides. Each is skipped when its selection matches no
 *  atoms. */
export const AUTO_EXTRAS = [
  { repr: "ball+stick", sele: "ligand" },
  { repr: "spacefill", sele: "ion" },
] as const

/** Radix Select forbids an empty-string item value, so "all ligands"
 *  (stored as '' on the item) travels through the UI as this token */
export const ALL_LIGANDS = "__all__"

/** drawer width — also the dock's right inset while the drawer is open */
export const PANEL_WIDTH = "min(300px, 85%)"
