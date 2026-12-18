# Tools — canvas_apply & canvas_read

Inspect and mutate the workflow canvas through scoped patches — never
blind rewrites.

**canvas_apply(ws, path, ops[])** — one atomic commit of scoped operations:
`add_node`, `remove_node`, `move_node`, `resize_node`, `set_param`,
`del_param`, `update_params`, `set_label`, `set_desc`, `add_edge`,
`remove_edge`, `rename`, `set_env`, `set_hints` (merges doc `schema_hints` —
`{experimental:true}` enables Blueprint CONFIG; null deletes a key).
Ops/parser validation is atomic; compilation is reported AFTER
saving. `ok:true` does not imply `compile.ok:true`.

**canvas_read(ws, path, scope, target?)** — inspect without mutating.
Scopes: `summary` (counts, node titles/kinds), `node` (one node's full
spec — ports, params, code), `subgraph` (a node plus its wired
neighbors), `code` (one node's script source). `target` = node id for
node/subgraph/code. Read before you edit.

Rules: `.runbook` files are never raw-written via file_op — the canvas
tools own the graph. Find nodes with `db_query nodes search_many` before authoring
any node code. Edge handles are typed — incompatible wiring fails
validation.

## Building a pipeline — stage files, bounded edits

1. **Plan first.** Name stage files and input/output handoffs.
   Batch `search_many` (max 12 queries), then `get_many` (max 12 ids)
   for the current stage. Reuse retained specs; fetch only missing
   contracts (source only when ports/docs leave doubt). Probe supplied
   inputs; for a template without data, state assumptions.
2. **Explain the wiring** briefly: input nodes, settings and output paths.
3. **Apply to the current stage's file.** Build-only: batch its nodes
   and edges. Execution: verify this stage before building the next.
   Single-node execution requires valid upstream artifacts.
   Give each node a short `id` (`{"op":"add_node","node":{"id":"…",
   "ref":"…"}}`) and wire with
   `{"op":"add_edge","edge":{"src":"id.port","dst":"id.port"}}`.
   Don't position nodes — new ones are laid out left→right by the
   graph (and never move existing ones); `move_node` is only for
   deliberately rearranging.
   `init:true` creates a new file. Endpoints may be an id, `id.port`,
   or a node's title; a missing port is inferred when only one fits
   (dtype/name) — otherwise the error lists the `port:dtype` choices.
4. **Read the result, don't re-read the file.** `compile` reports
   type/socket/cycle errors for the whole doc, `nodes_added` lists the
   ids created, `warnings` carries lints. Fix errors from that result;
   `canvas_read` is for inspecting existing canvases.

## Values — literals vs data nodes

- A node's own settings (threads, seed, thresholds, radius…) are its
  input ports. Set them with `set_param` on THAT node: no extra node,
  no wire, visible on the card. Each node gets its own value by default.
- Interpreters are selected, not wired: `set_env` on the doc sets the
  default env for every script node, `set_env` + `id` overrides one
  node. Env ids come from `db_query(state, envs)` — `conda:*`/`venv:*`;
  never guess an id or path. Pack nodes carry their own provisioned
  env — don't override those.
- Prefer one input data node per consumer (e.g. separate
  `sample.mcool` file nodes for TADs and loops), rather than a shared
  hub. Scalar settings/output destinations belong on each consumer.
  A genuinely shared control value can stay shared when requested.
- Duplicate literal inputs, not processing nodes. Keep real output
  edges within a stage; replacing them with paths loses execution
  ordering. Across stage files, verify the producer's file first.
- Use the catalog title as the node label; adapters get functional
  names. Internal refs are identities, not user-facing titles.
- Title data nodes for what they hold ("ref_genome", "input_smiles"),
  not "String".
- Every node needs `desc` — one line on what it does here (~10 words;
  `add_node desc`/`set_desc`), else the card shows the ref's generic line.
- A data node's value is `params.value` — the title is a label only;
  a path left in the title emits "" downstream.

## Authoring a node (last resort)

Only when no catalog node does it. Pass the SOURCE on `add_node` — never
build the node by hand, never touch `in`/`out`, never put code in a text
field of a bare `sys:script:*` node:

`{"op":"add_node","node":{"id":"qc","title":"QC: Count Rows",
"description":"…","tags":["qc"],"language":"python",
"source_code":"def count_rows(csv_path, min_len=3):\n    import pandas as pd\n    …\n    print(f'kept {n} rows → {out_csv}')\n    return {\"n_rows\": n, \"out_csv\": out_csv}"}}`

- ONE self-contained function. Its parameters ARE the input ports, the
  dict it returns IS the output ports (keys). Imports inside the body.
  No call at module level, no `if __name__`. Always `print()` what the
  node produced before returning — counts, score, output paths — the
  console is the node's output surface; a silent run looks broken.
- Name the entry with `function_name` when the code has several defs
  (prefix helpers with `_`). Optional hub-style `inputs`/`outputs`
  (`[{name,type,description}]`) only add docs/dtypes.
- The node is validated like a hub pack node before it is written: bad
  syntax, a missing function, drift between declared and real ports →
  `bad_node` with the issue codes; nothing is written. Fix and resend.
- `nodes_added` returns the REAL derived `in`/`out` port ids — wire with
  those, not `args`/`result`. Editing `code` later re-validates and
  re-derives; a port that is already wired can't be dropped.
- Return file paths, never `display()` them — a real file becomes a
  file artifact (images pop out); every port echoes `[output]` itself.
- Deliverable paths are absolute — cwd is the ephemeral `__work__`
  dir, so a relative `out_file` never reaches the project; anchor on
  `SORCERY_RUNBOOK_DIR`/`SORCERY_WS_ROOT` or an absolute path.

## Optimisation loops — Router `mode:"optimize"` + the campaign controller

When the ask is to **tune** something ("sweep k until the score passes",
"find the threshold that maximises X"), the flow is a pipeline feeding a
`sys:agent:router` node — a cast then spawns a *campaign*: every run's
verdict reruns the pipeline with new values, budgeted and deduplicated
by the controller. You build the doc; the controller owns the runs.

Router params that matter:
- `mode: "optimize"` — without it the router only picks a branch once.
- `objective: {metric, goal:"max"|"min", target?}` — `metric` names a
  metric a node emitted; hitting `target` converges the campaign early.
- `tunables` — the search space: `[{target:"node.port",
  min, max, step}]` or `{target, values:[...]}` for a choice sweep.
  Empty means "every tunable declared on the nodes".
- `strategy` — `"search"` is a deterministic seeded policy (no model
  needed); `"llm"` delegates each verdict to the decision service.
- `budget` — ceilings merged over defaults; set `max_runs` (total runs)
  and `replicates` (repeats per configuration). Default `max_runs` is
  60 — lower it when the user said "a few tries".
- `seed` — same seed + same history = same proposals (replayable).

Tunable mechanics (violations fail the campaign at run time):
- Declare on the TARGET node: `"tunables": [{"port":"k","type":"int",
  "min":0,"max":100}]` on the node dict, or `{target:"node.port", …}`
  in the router's `tunables` param.
- Only **unwired** inputs tune — a wired port is fed by the edge and a
  pin does nothing. A `sys:data:*` node's `value` tunes too.
- Overrides apply only to nodes in the `rerun_from` descendant cone —
  put the router downstream of what it tunes.

When NOT to use it: a one-shot build, a question, a fetch, a pipeline
the user wants to inspect — that's a plain runbook. Campaigns exist for
repeated runs driven by a metric; pilot small first (`max_runs` ~8,
`replicates` 1), widen only when the pilot's metric moves.

Findings log (opt-in): a long campaign or a requested record → keep one
line per wave in a `findings.nbook` (`notebook_op create`/`append`), terse:
`tried {k:40,seed:7} → qed 0.81 (best); next: narrow k to 35–45`. It
survives context compaction better than the transcript and is the
artifact a reviewer reads.

## Result QA — plausibility gates

A `sys:blueprint:gate` after a result-producing node checks the output
before the user trusts it: wire the result into its `in` port and set
`rules` `[{node:"<producer>", path:"<port>.<field>", op, value}]` with
`when_false:"ask"` so a failed check defers to a human. Beyond
comparisons (`is`, `lt`, `ge`, `contains`, `exists`…), shape ops catch
silent bad results: `non_empty` (rows/chars exist), `finite` (no
NaN/inf), `in_range value:"lo,hi"`, `unique`. One gate at the decision
point — not one per node.
