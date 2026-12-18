/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Binding-site interaction types — the `key`s are NGL's own contact
 * representation params (verified against the vendored ngl.umd.js),
 * labels mirror NGL's internal names, and colors approximate the color
 * NGL draws per type so the legend swatch reads true. Mol* computes
 * the same set in packages/model/src/props/computed/interactions —
 * this is that taxonomy, on NGL's renderer. */

import type { Option } from "./constants"

export interface InteractionDef {
  key: string
  label: string
  /** legend swatch — approximates the color NGL draws for this type */
  color: string
  /** enabled in the pocket view unless the user or saved state opts out */
  on: boolean
}

export const INTERACTIONS: InteractionDef[] = [
  { key: "hydrogenBond", label: "H-bond", color: "#2b83ba", on: true },
  { key: "weakHydrogenBond", label: "Weak H-bond", color: "#c5ddec", on: true },
  { key: "hydrophobic", label: "Hydrophobic", color: "#808080", on: true },
  { key: "ionicInteraction", label: "Ionic", color: "#f0c814", on: false },
  { key: "waterHydrogenBond", label: "Water bridge", color: "#5fa8d3", on: false },
  { key: "backboneHydrogenBond", label: "Backbone H-bond", color: "#76a9cf", on: false },
  { key: "halogenBond", label: "Halogen bond", color: "#40ffbf", on: false },
  { key: "metalCoordination", label: "Metal coordination", color: "#8c4099", on: false },
  { key: "cationPi", label: "Cation-π", color: "#ff8000", on: false },
  { key: "piStacking", label: "π-π stacking", color: "#8cb366", on: false },
]

export const DEFAULT_SITE_TYPES = INTERACTIONS.filter((i) => i.on).map((i) => i.key)

export const isInteractionKey = (v: unknown): boolean =>
  typeof v === "string" && INTERACTIONS.some((i) => i.key === v)

/** spec/view-state shape → enabled keys. `null` when `v` isn't a list;
 *  an array (even empty) is authoritative — unknown keys are dropped. */
export function normalizeSiteTypes(v: unknown): string[] | null {
  if (!Array.isArray(v)) return null
  return [...new Set(v.filter(isInteractionKey))]
}

/* The pocket surface around the site: hydrophobicity tint (the
 * historical look), a solid gold fill (the pocket reads as a golden
 * patch), or hidden entirely. */

export type SiteSurface = "hydrophobicity" | "gold" | "off"

export const SITE_SURFACE_OPTIONS: Option[] = [
  { value: "hydrophobicity", label: "Hydrophobicity tint" },
  { value: "gold", label: "Gold" },
  { value: "off", label: "Hidden" },
]

export function isSiteSurface(v: unknown): v is SiteSurface {
  return v === "hydrophobicity" || v === "gold" || v === "off"
}

/** contact params for a sele — the enabled types as NGL boolean flags */
export function siteContactParams(sele: string, types: string[]): Record<string, unknown> {
  const params: Record<string, unknown> = { sele }
  for (const t of types) if (isInteractionKey(t)) params[t] = true
  return params
}
