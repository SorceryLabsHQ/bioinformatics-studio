/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/** Persisted spatial-viewer state — the Vitessce counterpart of
 *  NGLViewState: serializes into node params (.runbook/.spatial) so a
 *  saved document reopens with the same layout, layers, and selections.
 *  `null` layout means "use the default preset". */

export type ColorBy = "cluster" | "expression"

export interface SpatialLayoutItem {
  component: string
  x: number
  y: number
  w: number
  h: number
}

export interface SpatialViewState {
  v: 1
  layout: SpatialLayoutItem[] | null
  coordination: Record<string, unknown>
  dataset: {
    cluster_key?: string
    feature?: string
    color_by?: ColorBy
    embedding?: string
  }
  layers: {
    point_size?: number
    opacity?: number
    boundaries?: boolean
  }
}

export function defaultViewState(): SpatialViewState {
  return {
    v: 1,
    layout: null,
    coordination: {},
    dataset: { color_by: "cluster" },
    layers: {},
  }
}

/** Untrusted params → a valid SpatialViewState: unknown view types and
 *  malformed entries are dropped, never crash — a saved doc must always
 *  reopen. `known` is the set of component names we can emit. */
export function migrateViewState(
  raw: unknown,
  known: Set<string>,
): SpatialViewState {
  const base = defaultViewState()
  if (!raw || typeof raw !== "object") return base
  const r = raw as Record<string, unknown>

  const ds = r.dataset as Record<string, unknown> | undefined
  if (ds) {
    if (typeof ds.cluster_key === "string" && ds.cluster_key)
      base.dataset.cluster_key = ds.cluster_key
    if (typeof ds.feature === "string" && ds.feature)
      base.dataset.feature = ds.feature
    if (ds.color_by === "cluster" || ds.color_by === "expression")
      base.dataset.color_by = ds.color_by
    if (typeof ds.embedding === "string" && ds.embedding)
      base.dataset.embedding = ds.embedding
  }

  const ly = r.layers as Record<string, unknown> | undefined
  if (ly) {
    if (typeof ly.point_size === "number") base.layers.point_size = ly.point_size
    if (typeof ly.opacity === "number") base.layers.opacity = ly.opacity
    if (typeof ly.boundaries === "boolean") base.layers.boundaries = ly.boundaries
  }

  if (r.coordination && typeof r.coordination === "object")
    base.coordination = r.coordination as Record<string, unknown>

  if (Array.isArray(r.layout)) {
    const items = r.layout
      .map((it): SpatialLayoutItem | null => {
        if (!it || typeof it !== "object") return null
        const o = it as Record<string, unknown>
        const component = String(o.component ?? "")
        if (!known.has(component)) return null
        const nums = (k: string) =>
          typeof o[k] === "number" && Number.isFinite(o[k]) ? (o[k] as number) : 0
        return {
          component,
          x: Math.max(0, Math.min(11, Math.round(nums("x")))),
          y: Math.max(0, Math.round(nums("y"))),
          w: Math.max(1, Math.min(12, Math.round(nums("w") || 1))),
          h: Math.max(1, Math.round(nums("h") || 1)),
        }
      })
      .filter((x): x is SpatialLayoutItem => x !== null)
    base.layout = items.length ? items : null
  }
  return base
}
