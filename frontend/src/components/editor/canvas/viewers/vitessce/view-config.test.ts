/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment node
import { describe, expect, it } from "vitest"
import {
  appendLayoutItem,
  availablePalette,
  buildViewConfig,
  defaultLayout,
  satisfies,
  type PrepareMeta,
} from "./view-config"
import { defaultViewState, migrateViewState } from "./view-state"
import { KNOWN_COMPONENTS } from "./view-config"

const meta: PrepareMeta = {
  cache_id: "abc123",
  obs_count: 100,
  feature_count: 2000,
  obs_keys: { leiden: "categorical", n_genes: "int64" },
  embeddings: ["umap"],
  spatial_key: "spatial",
  feature_names: ["CD3D", "MS4A1"],
}

describe("palette", () => {
  it("offers every view for a full spatial dataset", () => {
    const names = availablePalette(meta).map((p) => p.component)
    for (const c of ["spatial", "scatterplot", "featureList", "obsSets", "heatmap"])
      expect(names).toContain(c)
  })
  it("hides matrix views for obs_only conversions", () => {
    const names = availablePalette({ ...meta, obs_only: true }).map((p) => p.component)
    expect(names).not.toContain("heatmap")
    expect(names).toContain("spatial")
  })
  it("hides spatial/embedding when the dataset lacks them", () => {
    const m = { ...meta, spatial_key: null, embeddings: [] }
    const names = availablePalette(m).map((p) => p.component)
    expect(names).not.toContain("spatial")
    expect(names).not.toContain("scatterplot")
    expect(satisfies(m, null)).toBe(true)
  })
})

describe("defaultLayout", () => {
  it("4-panel for spatial+embedding", () => {
    const l = defaultLayout(meta)
    expect(l.map((i) => i.component)).toEqual(
      ["spatial", "scatterplot", "featureList", "obsSets"])
    expect(l.every((i) => i.x >= 0 && i.x + i.w <= 12)).toBe(true)
  })
  it("degrades gracefully with no spatial/embedding", () => {
    const l = defaultLayout({ ...meta, spatial_key: null, embeddings: [] })
    expect(l.length).toBeGreaterThan(0)
    expect(l.every((i) => KNOWN_COMPONENTS.has(i.component))).toBe(true)
  })
})

describe("appendLayoutItem", () => {
  it("stacks below the deepest card", () => {
    const l = defaultLayout(meta)
    const next = appendLayoutItem(l, "heatmap")
    expect(next).toHaveLength(l.length + 1)
    const added = next[next.length - 1]
    expect(added.y).toBe(Math.max(...l.map((i) => i.y + i.h)))
  })
})

describe("buildViewConfig", () => {
  const st = migrateViewState({
    dataset: { cluster_key: "leiden", color_by: "cluster" },
  }, KNOWN_COMPONENTS)

  it("emits a valid anndata.zarr dataset + layout", () => {
    const c = buildViewConfig(meta, st, "http://x/api/spatial/s/t/abc/store.zarr")
    const ds = (c.datasets as any[])[0]
    const file = ds.files[0]
    expect(file.fileType).toBe("anndata.zarr")
    expect(file.url).toContain("store.zarr")
    const layout = c.layout as any[]
    expect(layout.map((l) => l.component)).toEqual(
      ["spatialBeta", "scatterplot", "featureList", "obsSets"])
    expect(layout[0].coordinationScopes.dataset).toBe("D")
    expect((c.coordinationSpace as any).dataset).toEqual({ D: "ds" })
  })

  it("binds the spot layer to the shared colour/selection scopes", () => {
    const c = buildViewConfig(meta, st, "u") as any
    expect(c.layout[0].coordinationScopes.spotLayer).toBe("SL")
    const by = c.coordinationScopesBy.spotLayer
    expect(by.obsColorEncoding).toEqual({ SL: "C" })
    expect(by.featureSelection).toEqual({ SL: "F" })
    expect(by.obsSetSelection).toEqual({ SL: "S" })
    expect(c.datasets[0].files[0].options.obsSpots).toEqual({ path: "obsm/spatial" })
  })

  it("clusterExpr is a second dataset wired to its own scope", () => {
    const m: PrepareMeta = {
      ...meta, cluster_expr: { col: "leiden", n: 6 },
    }
    const s = migrateViewState({
      layout: [{ component: "clusterHeatmap", x: 0, y: 0, w: 12, h: 2 }],
    }, KNOWN_COMPONENTS)
    const c = buildViewConfig(m, s, "u/x/store.zarr") as any
    expect(c.datasets).toHaveLength(2)
    expect(c.datasets[1].files[0].url).toContain("cluster_expr.zarr")
    expect(c.datasets[1].files[0].options.obsFeatureMatrix)
      .toEqual({ path: "X" })
    expect(c.layout[0].component).toBe("heatmap")
    expect(c.layout[0].coordinationScopes.dataset).toBe("D2")
  })

  it("renders Visium HD bins as seamless squares at half pitch", () => {
    const hd: PrepareMeta = { ...meta, bin_level: "square_016um" }
    const c = buildViewConfig(hd, st, "u") as any
    const cs = c.coordinationSpace
    expect(cs.obsType).toEqual({ D: "bin" })
    expect(cs.spatialSpotShape).toEqual({ SS: "square" })
    // slight overlap over the 16µm pitch — kills hairline seams
    expect(cs.spatialSpotRadius).toEqual({ SR: 8.8 })
    expect(cs.spatialSpotFilled).toEqual({ SF: true })
    expect(c.coordinationScopesBy.spotLayer.spatialSpotShape)
      .toEqual({ SL: "SS" })
  })

  it("expression color_by wires geneSelection + featureSelection", () => {
    const s = migrateViewState({
      dataset: { feature: "CD3D", color_by: "expression" },
    }, KNOWN_COMPONENTS)
    const c = buildViewConfig(meta, s, "u")
    const cs = c.coordinationSpace as any
    expect(cs.obsColorEncoding.C).toBe("geneSelection")
    expect(cs.featureSelection.F).toEqual(["CD3D"])
  })

  it("obs-only drops the feature matrix file option", () => {
    const c = buildViewConfig({ ...meta, obs_only: true }, st, "u")
    const file = (c.datasets as any[])[0].files[0]
    expect(file.options.obsFeatureMatrix).toBeUndefined()
    expect(file.options.obsSets).toBeDefined()
  })

  it("obsSets are single-level per-column entries, primary first", () => {
    const c = buildViewConfig(meta, st, "u")
    const sets = (c.datasets as any[])[0].files[0].options.obsSets
    expect(sets).toEqual([{ name: "leiden", path: "obs/leiden" }])
  })

  it("caps obsSets columns on hundred-thousand-spot datasets", () => {
    const big: PrepareMeta = {
      ...meta,
      obs_count: 499_290,
      obs_keys: {
        graphclust: "categorical",
        kmeans_2: "categorical",
        kmeans_3: "categorical",
        kmeans_4: "categorical",
      },
    }
    const c = buildViewConfig(big, st, "u")
    const sets = (c.datasets as any[])[0].files[0].options.obsSets
    // one membership entry per obs per column — only the primary survives
    expect(sets).toEqual([{ name: "Graph-based", path: "obs/graphclust" }])
  })

  it("respects a persisted custom layout and drops unsatisfiable views", () => {
    const s = migrateViewState({
      layout: [{ component: "heatmap", x: 0, y: 0, w: 12, h: 2 }],
    }, KNOWN_COMPONENTS)
    const full = buildViewConfig(meta, s, "u")
    expect((full.layout as any[]).map((l) => l.component)).toEqual(["heatmap"])
    const obsOnly = buildViewConfig({ ...meta, obs_only: true }, s, "u")
    // heatmap can't render without a matrix — filtered out
    expect((obsOnly.layout as any[])).toHaveLength(0)
  })
})

describe("migrateViewState", () => {
  it("defaults on junk", () => {
    expect(migrateViewState(null, KNOWN_COMPONENTS)).toEqual(defaultViewState())
    expect(migrateViewState("x", KNOWN_COMPONENTS).layout).toBeNull()
  })
  it("drops unknown components and clamps geometry", () => {
    const s = migrateViewState({
      layout: [
        { component: "bogus", x: 0, y: 0, w: 1, h: 1 },
        { component: "heatmap", x: 99, y: -3, w: 50, h: 0.2 },
      ],
    }, KNOWN_COMPONENTS)
    expect(s.layout).toHaveLength(1)
    expect(s.layout![0]).toEqual({ component: "heatmap", x: 11, y: 0, w: 12, h: 1 })
  })
  it("round-trips dataset + layers", () => {
    const s = migrateViewState({
      dataset: { feature: "X", color_by: "expression" },
      layers: { point_size: 4, opacity: 0.5, boundaries: true },
    }, KNOWN_COMPONENTS)
    expect(s.dataset.feature).toBe("X")
    expect(s.layers).toEqual({ point_size: 4, opacity: 0.5, boundaries: true })
  })
})
