# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Visium HD composite HDF5 (`*_feature_slice.h5`) → AnnData.

The Loupe-family container stores everything as sparse (row, col, data)
rasters on a pixel grid: per-gene counts at 2um (`feature_slices/<i>`),
and clusters / UMAP / PCA at binned grids (`<level>_gene_expression_*`,
e.g. square_008um / square_016um). Runs inside the user's env next to
anndata/scipy — never imported by the backend process.
"""
from __future__ import annotations

import json

import numpy as np

# the full 8um matrix is ~240M non-zeros (GBs on disk, unusable in a
# browser) — keep the most-expressed genes; picked from per-gene totals
MAX_GENES = 1500


def is_composite(h) -> bool:
    return "feature_slices" in h and "features" in h


def levels(h) -> dict[str, int]:
    """{level_name: binning_scale} for every gene-expression clustering
    level in the file (square_008um → 4, square_016um → 8, …)."""
    out: dict[str, int] = {}
    for k in h["secondary_analysis/clustering"]:
        if "_gene_expression_" not in k:
            continue
        lvl = k.split("_gene_expression_", 1)[0]
        if lvl in out:
            continue
        md = json.loads(h["secondary_analysis/clustering"][k]
                        .attrs.get("metadata_json", "{}"))
        out[lvl] = int(md.get("binning_scale") or 0)
    return out


def resolve_level(h, level: str | None) -> str:
    """Pick the binned grid to read. `auto`/None → coarsest level (fewest
    bins — the only sane default at Visium HD scale); an explicit level
    name or substring ("16", "016um") is honoured, else ValueError."""
    lv = levels(h)
    if not lv:
        raise ValueError("no gene-expression clustering levels in this file")
    if level and level != "auto":
        if level in lv:
            return level
        cand = [k for k in lv if level in k]
        if len(cand) == 1:
            return cand[0]
        raise ValueError(
            f"bin level {level!r} not in this file "
            f"(available: {', '.join(sorted(lv))})")
    return max(lv, key=lambda k: (lv[k], k))


def _coo(g):
    return g["row"][:].astype(np.int64), g["col"][:].astype(np.int64), g["data"][:]


def read(h, with_expression: bool = True, level: str | None = None):
    import anndata as ad
    import pandas as pd
    import scipy.sparse as sp

    meta = json.loads(h.attrs["metadata_json"])
    nrows, ncols = int(meta["nrows"]), int(meta["ncols"])
    spot_pitch = float(meta.get("spot_pitch") or 2.0)  # um per 2um pixel
    lvl = resolve_level(h, level)
    prefix = f"{lvl}_gene_expression_"
    clusters = h["secondary_analysis/clustering"]
    names = [k for k in clusters if k.startswith(prefix)]
    if not names:
        raise ValueError(f"no clustering under {prefix}")
    base = next((k for k in names if k.endswith("graphclust")), names[0])
    scale = int(json.loads(clusters[base].attrs["metadata_json"])["binning_scale"])
    gr, gc = -(-nrows // scale), -(-ncols // scale)  # binned grid dims

    r0, c0, _ = _coo(clusters[base])
    flat = r0 * gc + c0
    order = np.argsort(flat)
    flat = flat[order]
    n = len(flat)
    lookup = np.full(gr * gc, -1, dtype=np.int64)
    lookup[flat] = np.arange(n)

    def layer(g, fill, dtype):
        r, c, d = _coo(g)
        out = np.full(n, fill, dtype=dtype)
        idx = lookup[r * gc + c]
        ok = idx >= 0
        out[idx[ok]] = d[ok]
        return out

    obs = pd.DataFrame(index=[f"s_{r}_{c}" for r, c in
                              zip(flat // gc, flat % gc)])
    for k in names:
        lab = layer(clusters[k], 0, np.int64)
        obs[k.removeprefix(prefix)] = pd.Categorical(
            np.where(lab == 0, "NA", lab.astype(str)))

    def stack(group):
        cols = [layer(group[str(i)], np.nan, np.float32)
                for i in range(len(group))]
        return np.stack(cols, axis=1)

    # physical um coords — bin indices alone are ~unit pitch, which makes
    # the viewer's um-scale spot radius overlap every neighbour (the
    # "stripes on zoom" artefact). Bin centres, um per axis.
    pitch_um = spot_pitch * scale
    bin_r, bin_c = flat // gc, flat % gc
    spatial = np.stack([(bin_c + 0.5) * pitch_um,
                        (bin_r + 0.5) * pitch_um], axis=1).astype(np.float32)
    obsm = {"spatial": spatial}
    for src, dst in (("umap", "X_umap"), ("pca", "X_pca")):
        grp = h[f"secondary_analysis/{src}"]
        key = next((k for k in grp if k.startswith(f"{lvl}_")), None)
        if key:
            obsm[dst] = stack(grp[key])

    var_names = [s.decode() for s in h["features/name"][:]]
    seen: dict[str, int] = {}
    for i, v in enumerate(var_names):  # gene names repeat — keep unique
        seen[v] = seen.get(v, 0) + 1
        if seen[v] > 1:
            var_names[i] = f"{v}-{seen[v]}"
    var = pd.DataFrame(index=var_names)

    if not with_expression:
        return ad.AnnData(obs=obs, var=var, obsm=obsm)

    fs = h["feature_slices"]
    totals = np.array([
        float(fs[str(gi)]["data"][:].sum()) if str(gi) in fs else 0.0
        for gi in range(len(var_names))])
    keep = np.sort(np.argsort(-totals)[:MAX_GENES])
    rows, cols, vals = [], [], []
    for j, gi in enumerate(keep):
        r, c, d = _coo(fs[str(gi)])
        idx = lookup[(r // scale) * gc + (c // scale)]
        ok = idx >= 0
        rows.append(idx[ok]); cols.append(np.full(ok.sum(), j)); vals.append(d[ok])
    X = sp.coo_matrix(
        (np.concatenate(vals).astype(np.float32),
         (np.concatenate(rows), np.concatenate(cols))),
        shape=(n, len(keep))).tocsc()  # csc: gene-wise reads in the browser
    return ad.AnnData(X=X, obs=obs, var=var.iloc[keep].copy(), obsm=obsm)
