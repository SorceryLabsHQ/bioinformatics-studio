---
name: incremental-data-analysis
description: Build-one-node, run it, inspect real output, then add the next — for light data analysis (tables, stats, plots, chem/omics downstream). NOT for alignment or compute-heavy stages.
tags: workflow, analysis, verification, incremental, tabular, chemistry, scrna-seq
---

# Incremental data analysis

Scope: analysis whose nodes finish in seconds to a few minutes —
tabular curation, filtering/joins, statistics, plots, modelling on
small/medium tables, single-cell downstream, cheminformatics tables.

OUT of scope: alignment, variant calling, assembly, Hi-C/ChIP
preprocessing, docking batches, MD, GPU training — anything slow or
costly to re-run. For those use `end-to-end-analysis`: build the whole
stage, cast once, verify outputs.

The failure mode to avoid: wiring every node, casting, then patching
crashes for 15 minutes while nobody looks at whether the numbers make
sense. A green node is not a correct node.

## 0. Plan before building

- Write the node chain and, for EACH node, one acceptance check — a
  fact about its OUTPUT, not its status. Put it in the todo list.
- Name 2-3 canaries up front: entities that MUST survive every filter
  (a known drug, a control sample, a marker gene, a reference
  compound). A filter that drops a canary is wrong until proven
  otherwise.
- Sourcing order is unchanged (existing node → adapter → script last).
  `sys:blueprint:runbook` is allowed — needs `set_hints`
  {experimental:true} on that runbook for the campaign config.
- Table input but only a single-item pack node exists (e.g. rdkit
  Descriptors)? First look for a table/batch-capable node. If none, ONE
  batch script node may call the SAME library functions row-wise —
  state in the todo which pack node it batches and why. Equivalence
  check is mandatory: run the pack node on 2-3 rows by hand and
  confirm the batch node gives identical values. Never improvise new
  chemistry/statistics logic in it.

## 1. Fixture first

Run on a small slice (first ~100-500 rows/cells/compounds) via the
node's `limit`/head param. Iterations should cost seconds. Remove the
cap only after every node passes (step 3).

## 2. One node at a time

Repeat per node:
1. Add ONE node (plus its adapter, if needed) and wire it to the last
   verified output. Compile must be clean.
2. `cast_node` it (or cast the stage if upstream artifacts aren't
   bound — never skip ahead and build more nodes to work around that).
3. `runbook_op wait`, then READ the output: `artifacts` / `node_logs` /
   `file_op read` for a few real rows — not a byte count.
4. Check against its acceptance check:
   - row counts in vs out, with the rejected rows' reasons
   - canaries still present
   - value ranges plausible, no all-null/constant columns
   - join/key match rate (a 30% match is a bug, not a result)
   - sample 3-5 rows and read them like a scientist would
5. Fail → fix THIS node and re-run it. Don't add the next node on top
   of an unverified one. Same node failing a third time with different
   fixes → stop and tell the user what you tried.

Anomaly rule: a surprising number (p = 0.0, R² jumping between runs,
zero outputs, an effect with the wrong sign) is investigated or
surfaced, never rounded into the narrative.

## 3. Scale and accept

- Remove fixture caps; do ONE full-stage cast as the acceptance test —
  it confirms, it is not the debugger.
- Re-run every acceptance check on the full output.

## 4. Report from artifacts

- Every number in the final message is copied from an artifact
  (summary JSON/CSV) read AFTER the last cast. If anything re-ran,
  re-read — models and splits can change between casts.
- Tag [VERIFIED] only what an artifact shows; everything else
  [INFERRED]. List deviations from the plan (replaced nodes, dropped
  checks) explicitly.
- Statistics: state n, unit of independence, and test used. Pairs or
  rows derived from the same items are not independent samples.
