# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""h5ad → zarr(v2) + meta.json — the Vitessce spatial converter.

Standalone: runs in the USER's env (conda/venv with anndata), never
imported by the backend process — the backend has no anndata dep.
argv: <src.h5ad> <out_dir> [obs_only|full] [bin_level]

Writes <out_dir>/store.zarr and <out_dir>/meta.json; meta carries what
the frontend needs to build a view config without touching the matrix:
obs columns, embedding keys, obsm["spatial"] presence, counts, and the
first chunk of feature names for the gene-search select.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

# obs/var string columns often land as pandas nullable StringArray —
# anndata >=0.11 refuses them by default; opt in so any env converts
import anndata as _ad
_ad.settings.allow_write_nullable_strings = True
del _ad

MAX_FEATURES = 4096


def main() -> int:
    src, out_dir = Path(sys.argv[1]), Path(sys.argv[2])
    obs_only = len(sys.argv) > 3 and sys.argv[3] == "obs_only"
    bin_level = sys.argv[4] if len(sys.argv) > 4 else None
    out_dir.mkdir(parents=True, exist_ok=True)

    import pandas as pd
    import anndata as ad  # noqa: E402 — intentionally late: this script's
    # own argv check runs before the heavy import so `python
    # spatial_convert.py` with bad args fails fast in any env

    bin_level_used = None
    if src.suffix.lower() == ".h5":
        # 10x feature-barcode matrix (feature_slice / filtered_…_matrix.h5)
        import h5py
        with h5py.File(src) as h:
            if "feature_slices" in h:
                import visium_hd_composite as hd  # sibling in node_runtime/
                try:
                    bin_level_used = hd.resolve_level(h, bin_level)
                    a = hd.read(h, with_expression=not obs_only,
                                level=bin_level_used)
                except ValueError as e:
                    print(f"UNSUPPORTED: {e}", file=sys.stderr)
                    return 3
            else:
                a = None
        if a is None:
            import scanpy as sc
            a = sc.read_10x_h5(src)
    else:
        a = ad.read_h5ad(src)
    # nullable strings serialize as masked groups (mask/values) that the
    # Vitessce zarr reader can't resolve — plain object arrays always
    # write as readable .zarray chunks
    for df in (a.obs, a.var):
        df.index = df.index.astype(str).astype(object)
        for col in df.columns:
            if pd.api.types.is_string_dtype(df[col]):
                df[col] = df[col].astype(object)
    if obs_only:
        # clustering/scatter don't need X — obs + embeddings + var names
        a = ad.AnnData(obs=a.obs, var=a.var.copy(), obsm=dict(a.obsm))
    store = out_dir / "store.zarr"
    # v2 layout is what Vitessce's AnnData loaders read; the kwarg only
    # exists on newer anndata — older releases write v2 by default
    try:
        a.write_zarr(store, zarr_format=2)
    except TypeError:
        a.write_zarr(store)

    cluster_expr = None
    if not obs_only:
        # cluster × gene mean-expression sidecar — a real 125k×genes
        # heatmap is a flat field; 15 clusters × genes stays readable.
        # Written as its own anndata store so the frontend's clusterExpr
        # panel is just a second anndata.zarr dataset + heatmap view.
        preferred = ("graphclust", "leiden", "louvain")
        cats = [c for c in a.obs.columns
                if str(a.obs[c].dtype) == "category"]
        cat = next((c for p in preferred for c in cats if c == p),
                   cats[0] if cats else None)
        if cat is not None:
            import numpy as np
            codes = a.obs[cat].cat
            X = a.X
            means = np.stack([
                np.asarray(
                    X[np.asarray(a.obs[cat] == g).ravel()]
                    .mean(axis=0)).ravel()
                for g in codes.categories])
            ce = ad.AnnData(
                X=means.astype(np.float32),
                obs=pd.DataFrame(index=[str(g) for g in codes.categories]),
                var=a.var.copy())
            try:
                ce.write_zarr(out_dir / "cluster_expr.zarr", zarr_format=2)
            except TypeError:
                ce.write_zarr(out_dir / "cluster_expr.zarr")
            cluster_expr = {"col": cat, "n": len(codes.categories)}

    var_names = [str(v) for v in a.var_names]
    obs = {str(c): ("categorical" if str(a.obs[c].dtype) == "category"
                    else str(a.obs[c].dtype)) for c in a.obs.columns}
    meta = {
        "format": "sorcery-spatial-1",
        "source": src.name,
        "obs_count": int(a.n_obs),
        "feature_count": int(a.n_vars),
        "obs_keys": obs,
        "embeddings": [k[2:] for k in a.obsm.keys() if k.startswith("X_")]
                      or list(a.obsm.keys()),
        "obsm_keys": list(a.obsm.keys()),
        "spatial_key": "spatial" if "spatial" in a.obsm else None,
        "uns_keys": list(a.uns.keys()),
        "layers": list(a.layers.keys()),
        "obs_only": obs_only,
        "bin_level": bin_level_used,
        "cluster_expr": cluster_expr,
        "feature_names": var_names[:MAX_FEATURES],
        "feature_names_truncated": len(var_names) > MAX_FEATURES,
    }
    (out_dir / "meta.json").write_text(json.dumps(meta))
    return 0


if __name__ == "__main__":
    if len(sys.argv) < 3:
        print("usage: spatial_convert.py <src.h5ad> <out_dir> [obs_only|full]",
              file=sys.stderr)
        sys.exit(2)
    sys.exit(main())
