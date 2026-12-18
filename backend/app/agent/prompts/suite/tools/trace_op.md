# Tool: trace_op

Read campaign journals (.tracebook + the .minitrace detail files in the
sibling dir of the same stem — they merge automatically) as STRUCTURE,
never raw JSONL. Actions return projections, not the file:

- `find` — list .tracebook files in the workspace, newest first, with
  minitrace counts. Start here when the user says "the campaign" or
  "my last run" without naming a file.
- `summary` — per run: id, node, status, iteration ledger (seq,
  status, latency, outcome, scores, bindings, proposed_by), score
  stats (n/min/mean/max), node calls aggregated per node (calls,
  failures, total/max ms), error list.
- `report` — the same as bounded markdown tables. Answer report/write-
  up asks from it directly.
- `iter {i}` — one iteration: its span (outcome, energy, scores,
  binds) plus its node_call spans (name, ref, lang, status, ms,
  status_message, port names). Drill here when a row looks wrong.
- `errors` — failed/cancelled spans, spans with status_message, and
  item-ledger errors, per run.
- `spans` — flat chronological log with `kind`/`status`/`limit`/
  `offset` filters for paging.

Args: {path} — the .tracebook, or a .minitrace for one iteration's
detail. `ws` is OPTIONAL — omit it and the file is found across all
workspaces (an absolute path inside a workspace works too). `run`
narrows to one campaign run (ids in `runs[].run_id`).
Read-only and free: answer from `summary` first, then `iter`/`errors`/
`spans` for the one thing still unclear — don't re-read the file.
