/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/** Pure (meta, view_state, urls) → Vitessce ViewConfig. No React, no
 *  fetch — exhaustively unit-tested. Component names are Vitessce
 *  ViewType camelCase values (constants-internal/src/constants.ts). */

import type { SpatialViewState, SpatialLayoutItem } from "./view-state"

/** POST /api/spatial/prepare response shape (meta.json + cache_id). */
export interface PrepareMeta {
  cache_id: string
  obs_count: number
  feature_count: number
  obs_keys: Record<string, string>
  embeddings: string[]
  obsm_keys?: string[]
  spatial_key: string | null
  obs_only?: boolean
  feature_names?: string[]
  feature_names_truncated?: boolean
  /** Visium HD composite bin level, e.g. "square_016um" */
  bin_level?: string | null
  /** cluster × gene mean-expression sidecar (cluster_expr.zarr) */
  cluster_expr?: { col: string; n: number } | null
}

export interface PaletteEntry {
  component: string
  label: string
  /** the dataset capability this view needs (hidden otherwise) */
  needs: "spatial" | "embedding" | "matrix" | "obsSets" | "clusterExpr" | null
  minW: number
  minH: number
}

export const PALETTE: PaletteEntry[] = [
  { component: "spatial", label: "Spatial", needs: "spatial", minW: 4, minH: 1 },
  { component: "scatterplot", label: "Embedding", needs: "embedding", minW: 4, minH: 1 },
  { component: "featureList", label: "Genes", needs: null, minW: 3, minH: 1 },
  { component: "obsSets", label: "Cell sets", needs: "obsSets", minW: 3, minH: 1 },
  { component: "heatmap", label: "Heatmap", needs: "matrix", minW: 4, minH: 1 },
  { component: "clusterHeatmap", label: "Cluster expr", needs: "clusterExpr", minW: 4, minH: 1 },
  { component: "layerController", label: "Layers", needs: "spatial", minW: 3, minH: 1 },
  { component: "status", label: "Status", needs: null, minW: 3, minH: 1 },
  { component: "description", label: "Description", needs: null, minW: 3, minH: 1 },
]

export const KNOWN_COMPONENTS = new Set(PALETTE.map((p) => p.component))

/* a heatmap is obs × genes rendered at a few px/obs — past ~50k obs it
 * collapses into a solid field (the official Visium HD config omits it
 * entirely). Spot/scatter views are deck.gl, they scale fine. */
export const HEATMAP_MAX_OBS = 50_000

export function satisfies(meta: PrepareMeta, needs: PaletteEntry["needs"]): boolean {
  if (needs === "spatial") return meta.spatial_key != null
  if (needs === "embedding") return meta.embeddings.length > 0
  if (needs === "matrix")
    return !meta.obs_only && meta.obs_count <= HEATMAP_MAX_OBS
  if (needs === "obsSets")
    return Object.values(meta.obs_keys).some((d) => d === "categorical")
  if (needs === "clusterExpr") return meta.cluster_expr != null
  return true
}

export function availablePalette(meta: PrepareMeta): PaletteEntry[] {
  return PALETTE.filter((p) => satisfies(meta, p.needs))
}

/** Default 4-panel preset — only views the dataset can actually fill. */
export function defaultLayout(meta: PrepareMeta): SpatialLayoutItem[] {
  const items: SpatialLayoutItem[] = []
  const push = (c: string, x: number, y: number, w: number, h: number) =>
    items.push({ component: c, x, y, w, h })
  const hasSpatial = meta.spatial_key != null
  const hasEmb = meta.embeddings.length > 0
  if (hasSpatial && hasEmb) {
    push("spatial", 0, 0, 6, 2)
    push("scatterplot", 6, 0, 6, 2)
    push("featureList", 0, 2, 6, 1)
    push("obsSets", 6, 2, 6, 1)
  } else if (hasEmb) {
    push("scatterplot", 0, 0, 8, 2)
    push("featureList", 8, 0, 4, 2)
    push("obsSets", 0, 2, 12, 1)
  } else if (hasSpatial) {
    push("spatial", 0, 0, 8, 2)
    push("obsSets", 8, 0, 4, 2)
    push("featureList", 0, 2, 12, 1)
  } else {
    push("featureList", 0, 0, 6, 2)
    push("status", 6, 0, 6, 2)
  }
  return items
}

const embeddingPath = (name: string) =>
  `obsm/${name.startsWith("X_") ? name : `X_${name}`}`

/** First free y-slot for a new view appended to an existing layout. */
export function appendLayoutItem(
  layout: SpatialLayoutItem[],
  component: string,
  minW = 4,
  minH = 1,
): SpatialLayoutItem[] {
  const bottom = layout.reduce((m, it) => Math.max(m, it.y + it.h), 0)
  return [
    ...layout,
    { component, x: 0, y: bottom, w: Math.max(minW, 6), h: minH },
  ]
}

/** our palette keys → Vitessce view names (spots need the beta view) */
const VITESSCE_VIEW: Record<string, string> = {
  spatial: "spatialBeta",
  layerController: "layerControllerBeta",
  /* our cluster×gene sidecar is a plain anndata heatmap on a SECOND
   * dataset (obs = cluster labels) — same Vitessce view type */
  clusterHeatmap: "heatmap",
}

/** Loupe-style display names for 10x cluster column ids. */
function setDisplayName(col: string): string {
  if (col === "graphclust") return "Graph-based"
  const km = col.match(/^kmeans_(\d+)_clusters$/)
  if (km) return `K-means ${km[1]}`
  return col
}

export function buildViewConfig(
  meta: PrepareMeta,
  state: SpatialViewState,
  storeUrl: string,
  name = "spatial",
): Record<string, unknown> {
  const ds = state.dataset
  const embed = ds.embedding ?? meta.embeddings[0]
  const categorical = Object.keys(meta.obs_keys).filter(
    (k) => meta.obs_keys[k] === "categorical")
  /* Each obsSets column materializes one membership entry per obs in the
   * browser — passing all columns (or worse, one multi-level path) on a
   * 100k+-spot Visium HD binnings exhausts the tab. Keep the colour-by
   * column plus the preferred clustering first; big datasets get just
   * the primary column. */
  const preferred = ["graphclust", "leiden", "louvain"]
    .find((p) => categorical.includes(p)) ?? categorical[0]
  const primary = ds.cluster_key && categorical.includes(ds.cluster_key)
    ? ds.cluster_key : preferred
  /* natural ordering — graphclust/leiden first, then kmeans_2..kmeans_N
   * numerically (lexical sort puts _10_ before _2_) */
  const rest = categorical.filter((c) => c !== primary)
    .sort((a, b) => {
      const na = Number(a.match(/(\d+)/)?.[1])
      const nb = Number(b.match(/(\d+)/)?.[1])
      return (Number.isNaN(na) || Number.isNaN(nb) ? 0 : na - nb)
        || (Number(b === preferred) - Number(a === preferred))
        || a.localeCompare(b)
    })
  const obsSetCols = categorical.length
    ? [primary, ...rest]
        .slice(0, meta.obs_count > 200_000 ? 1 : categorical.length)
    : []
  const colorBy = ds.color_by ?? "cluster"
  /* Visium HD composite: obs are square µm-sized bins, not point spots —
   * the official spatialdata-visium-hd config renders them as square
   * tiles (obsType 'bin'), half-pitch radius so they butt seamlessly.
   * radius 10 stays the fallback for ordinary spot data. */
  const binUm = Number(/square_(\d+)um/.exec(meta.bin_level ?? "")?.[1])
  const isHd = Number.isFinite(binUm) && binUm > 0
  const obsType = isHd ? "bin" : "spot"
  const spotShape = isHd ? "square" : "circle"
  /* half-pitch tiles butt exactly — antialiased edges leave dark seams
   * that read as a dotted grid on zoom; a small overlap merges them */
  const spotRadius = isHd ? binUm * 0.55 : 10

  const fileOptions: Record<string, unknown> = {
    obsSets: obsSetCols.length
      ? obsSetCols.map((c) => ({ name: setDisplayName(c), path: `obs/${c}` }))
      : undefined,
    obsEmbedding: meta.embeddings.length
      ? [{
          path: embeddingPath(embed ?? meta.embeddings[0]),
          dims: [0, 1],
          embeddingType: (embed ?? meta.embeddings[0]).toUpperCase(),
        }]
      : undefined,
    obsSpots: meta.spatial_key ? { path: `obsm/${meta.spatial_key}` } : undefined,
    obsFeatureMatrix: meta.obs_only ? undefined : { path: "X" },
    featureLabels: { path: "var/_index" },
  }

  const layout = (state.layout?.length ? state.layout : defaultLayout(meta))
    .filter((it) => satisfies(meta, PALETTE.find((p) => p.component === it.component)?.needs ?? null))

  const shared = {
    dataset: "D",
    obsType: "D",
    featureType: "D",
    featureValueType: "D",
    obsColorEncoding: "C",
    featureSelection: "F",
    obsSetSelection: "S",
    obsSetColor: "S",
  }

  /* Persisted coordination can carry our old inert seed (a "Cell sets"
   * root that no longer exists) or an empty palette — either blocks the
   * loader's auto-selection (initialValue must be null) and leaves every
   * spot default-grey. Drop those, keep real user selections. */
  const coord = { ...(state.coordination ?? {}) } as Record<string, any>
  const sel = coord.obsSetSelection?.S
  if (sel == null
      || (Array.isArray(sel) && sel.every((p) => p?.[0] === "Cell sets")))
    delete coord.obsSetSelection
  const setColor = coord.obsSetColor?.S
  if (setColor == null || (Array.isArray(setColor) && setColor.length === 0))
    delete coord.obsSetColor

  return {
    version: "1.0.16",
    name,
    datasets: [{
      uid: "ds",
      name,
      files: [{
        fileType: "anndata.zarr",
        url: storeUrl,
        options: Object.fromEntries(
          Object.entries(fileOptions).filter(([, v]) => v !== undefined)),
        coordinationValues: {
          obsType,
          featureType: "gene",
          featureValueType: "expression",
        },
      }],
    },
    /* cluster × gene means as a second anndata store — a tiny (n_clusters
     * × genes) dense matrix the stock heatmap renders fine at any obs
     * count */
    ...(meta.cluster_expr ? [{
      uid: "ds2",
      name: `${meta.cluster_expr.col} × genes`,
      files: [{
        fileType: "anndata.zarr",
        url: storeUrl.replace(/store\.zarr$/, "cluster_expr.zarr"),
        options: {
          obsFeatureMatrix: { path: "X" },
          featureLabels: { path: "var/_index" },
        },
        coordinationValues: {
          obsType: "cluster",
          featureType: "gene",
          featureValueType: "expression",
        },
      }],
    }] : [])],
    coordinationSpace: {
      dataset: meta.cluster_expr ? { D: "ds", D2: "ds2" } : { D: "ds" },
      obsType: meta.cluster_expr
        ? { D: obsType, D2: "cluster" } : { D: obsType },
      featureType: { D: "gene" },
      featureValueType: { D: "expression" },
      obsColorEncoding: {
        C: colorBy === "expression" ? "geneSelection" : "cellSetSelection",
      },
      featureSelection: { F: ds.feature ? [ds.feature] : [] },
      /* null = "uninitialized" — the obsSets loader then applies its own
       * auto-selection (every cluster of the primary set + a palette).
       * A non-matching seed value leaves every spot default-grey. */
      obsSetSelection: { S: null },
      obsSetColor: { S: null },
      embeddingType: { E: embed ? embed.toUpperCase() : undefined },
      spotLayer: { SL: "__dummy__" },
      spatialLayerVisible: { SV: true },
      spatialLayerOpacity: { SO: 1 },
      spatialSpotRadius: { SR: spotRadius },
      spatialSpotShape: { SS: spotShape },
      spatialSpotFilled: { SF: true },
      featureValueColormap: { CM: "plasma" },
      featureValueColormapRange: { CR: [0, 1] },
      ...coord,
    },
    layout: layout.map((it) => ({
      component: VITESSCE_VIEW[it.component] ?? it.component,
      x: it.x,
      y: it.y,
      w: it.w,
      h: it.h,
      coordinationScopes: it.component === "scatterplot"
        ? { ...shared, embeddingType: "E" }
        : it.component === "spatial"
          ? { ...shared, spotLayer: "SL" }
          : it.component === "clusterHeatmap"
            ? { ...shared, dataset: "D2", obsType: "D2" }
            : shared,
    })),
    /* spatialBeta draws spots through a spotLayer whose colour/selection
     * are LAYER-level coordination — bind them to the same scopes the
     * gene list / cell sets / scatterplot write, or the spots never
     * recolour */
    coordinationScopesBy: {
      spotLayer: {
        obsType: { SL: "D" },
        obsColorEncoding: { SL: "C" },
        featureSelection: { SL: "F" },
        obsSetSelection: { SL: "S" },
        obsSetColor: { SL: "S" },
        spatialLayerVisible: { SL: "SV" },
        spatialLayerOpacity: { SL: "SO" },
        spatialSpotRadius: { SL: "SR" },
        spatialSpotShape: { SL: "SS" },
        spatialSpotFilled: { SL: "SF" },
        featureValueColormap: { SL: "CM" },
        featureValueColormapRange: { SL: "CR" },
      },
    },
    initStrategy: "auto",
  }
}
