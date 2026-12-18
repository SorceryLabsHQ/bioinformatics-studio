---
name: end-to-end-analysis
description: Staged plan→build→run→verify pattern for multi-step analyses (any assay)
tags: workflow, pipeline, staging, research, verification
---

# End-to-end analysis playbook

For multi-stage pipeline requests in any assay, including build-only.
Build-only stops after validation; execution requires a request to run.
The failure
mode to avoid: one monolithic DAG, built blind, declared done on a
green status.

## 1. Understand the data BEFORE the catalog

- Probe inputs first: `file_op ls/stat`, `file_op read` for small
  files, `terminal_op run` for `head`/`file`/`ls`/`gzip -t` on big or
  binary ones. Establish: assay type (single-cell vs bulk vs other),
  shape (samples×features — are columns samples or group means?),
  compression, column layout, raw counts vs normalized values.
- If reference/published outputs sit next to the data (cluster
  assignments, marker tables, benchmark files), note them — they are
  the validation stage, not decoration.

## 2. Stage the work

- One `.runbook` per stage under `runbook/`, each writing its own
  `results/<stage>/`: e.g. `01_ingest_qc`, `02_cluster`, `03_de`,
  `04_enrich`, `05_report`. For Hi-C: preprocessing, matrices,
  domains/loops, reporting. GO/enrichment belongs in its own stage.
  A stage consumes the previous stage's
  output FILES — cheap to re-cast one stage.
- Input files use separate `sys:data:string` nodes per consumer to keep
  wiring local. Duplicate literals, never expensive producer nodes.
  Keep real dependency edges inside a stage. Cross-stage input files
  must be verified before running the next stage.
- Destinations (`out_file`, `png_path`, `csv_path`, `out_dir`) are
  params — set them, never wire into them.

## 3. Per-stage QA gates

After each cast, verify before moving on:
- Build/run the current stage before adding dependent stages; fetch
  its catalog contracts once, in batches of at most 12.
- `runbook_op wait` → then `artifacts`/`node_logs` on the stage's
  outputs.
- Expected files exist, non-empty, plausible (a preview of a table
  beats a byte count).
- Sanity checks a scientist would do: cell/sample counts vs the ingest
  log, cluster count vs expectation, rows in the enrichment table.
- A node exiting 0 with empty/all-failed output = FAILED stage. Say
  so; fix or stop.

## 4. Validate, don't just report

- Compare against the reference from step 1 when one exists (overlap,
  ARI, marker agreement) — compare-to-self is repeatability.
- Distinguish [VERIFIED] / [INFERRED] in the final report; end with an
  Analysis Trail: what ran, what failed, what's unverified.
- Write a README/manifest in the project listing every produced file.
