# db=campaigns — the run provenance graph

This is NOT the knowledge graph (db=graph holds scientific entities).
campaigns is the *experiment lineage* store: every optimization
campaign a router ever ran, one tree of runs per campaign.

## What a campaign is

- Root run of a runbook containing an optimize-mode router.
- Each child run carries `delta` — the parameter overrides that
  spawned it — plus `verdict` (kept | discarded | crashed | pending),
  `decided_by` (router:<node> for controller proposals, user:branch
  for manual branches), `from_node` (where its cone re-executed),
  depth/iteration, and its `metrics`.
- Campaign `status`: active → converged | budget_exhausted | failed |
  stopped. `objective` is {metric, goal, target}; `budget`/`spent` are
  the ceilings.

## Ops

- `list` — every campaign: name, status, run_count, best metric,
  runbook_path. Start here to find the campaign_id.
- `get {campaign_id}` — header: objective, budget spent/limits,
  metric_trace (best-so-far series — the convergence curve), best.
- `tree {campaign_id}` — every run row: parent linkage, overrides,
  decided_by, verdict, metrics. The full provenance graph.
- `history {campaign_id}` — just the trials: {overrides, score,
  verdict, iteration} per run — the same ledger an optimize router
  reads before proposing its next overrides.

## Answering typical questions

- "What did the campaign try?" → `history`
- "Which configuration won?" → `get` (best) then `tree` for that run's
  overrides
- "Why did it stop?" → `get` (status) + `tree` (last rows' verdicts /
  decision.rejected)
- "What ran runbook X?" → `list`, match runbook_path
- One run's details/logs → db=runs `get`/`node_status`/`artifacts`
