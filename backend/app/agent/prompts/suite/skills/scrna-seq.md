---
name: scrna-seq
description: Single-cell RNA-seq checklist — data provenance, stage order, required plots, validation
tags: scrna-seq, scanpy, rna-seq, clustering, markers, enrichment
---

# scRNA-seq checklist (scanpy pack)

## Before building

- **Raw counts or normalized?** Probe the matrix: integer UMI counts
  → full QC/normalize path. Non-integer values or per-cell totals ≈
  10⁴–10⁶ → already normalized — skip `normalize_total` (a second
  normalization skews markers and fold-changes; say so in the report).
- **Format:** 10x mtx dirs need matrix.mtx + features.tsv + barcodes.tsv
  (gzipped or plain; 2- or 3-column features). The Scanpy Read node
  handles all of these — if it fails, the fix is an adapter node, not
  terminal preprocessing.

## Canonical stages

1. ingest → QC metrics (`total_counts`, `n_genes_by_counts`, `pct_counts_mt`)
   → filter cells/genes → write `results/qc/`
2. normalize → HVG → PCA → neighbors → UMAP → Leiden →
   `results/clustering/`
3. markers per cluster (wilcoxon) → `results/differential_expression/`
4. enrichment on top markers per cluster — Enrichr wants gene SYMBOLS
   (features.tsv may carry ENSG ids — map first); QuickGO/STRING for
   cross-check → `results/enrichment/`
5. comparison vs published labels/markers when present →
   `results/comparison.md`

## Plots that matter

- UMAP colored by cluster + by a QC covariate (total_counts, pct_mt)
- QC violins (n_genes, total_counts, pct_mito)
- marker dotplot/heatmap (top ~5 genes per cluster)
- GO bar/dot plot if enrichment ran
A single UMAP is not a report.

## Wiring pitfalls seen

- Plot/markers nodes need the h5ad that CONTAINS the embedding: feed
  them from the `umap` stage's output (leiden on the umap h5ad keeps
  X_umap), not from a parallel branch.
- Small populations (proliferating, interferon-response) are easy to
  lose: default Leiden resolution merges them. If reference labels
  exist, compare and flag missed populations honestly.
