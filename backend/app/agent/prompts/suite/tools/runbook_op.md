# Tool — runbook_op

The execution side of .runbook workflows — lifecycle plus inspection.

**Ops**: `inventory` (every .runbook in the workspace with node/edge
counts and totals — answers "how many runbooks/nodes" in ONE call;
optional `ws`), `cast` (full run), `cast_node` (single node), `stop`,
`reset` (the canvas Reset button — deletes ALL of a runbook's runs:
logs, outputs, statuses; the graph file is untouched; refuses while
a run is live — stop it first; casts cap each node at `node_timeout_s`
default 3600s — a node that hangs dies as a timeout, payload
`node_timeout_s` overrides, 0 = no cap), `wait` (block until the run settles —
returns final status + elapsed; payload `node_id` waits on one node,
`timeout_s` bounds, default 600s), `status`, `runs` (history),
`events` (event log after a seq), `artifacts` (one node's outputs —
small text files come back with inline `preview` + line count, so
empty/header-only tables are visible), `node_logs` (one node's
stdout), `publish` (copy a committed `{node_id}.{port}` artifact to
a ws-relative `dest`).

Deliverables: node cwd is an ephemeral `__work__/<node>` — relative
`out_file`s never reach the project. Anchor on absolute paths
(`SORCERY_RUNBOOK_DIR`/`SORCERY_WS_ROOT` in node env) or `publish`.
Each stage writes its own file; verify files exist after a run and
name them — green status ≠ delivered.

Rules:
- Cast only when the user asked for results — building a runbook does
  not include running it.
- A run that fails with a missing module/command is an environment
  gap, not something to fix: report the node and what's missing (the
  status result carries a `hint`), and stop. No installs, no terminals.
- `cast*` binds a compiled `plan_hash` — the run lives detached from
  your session, so closing or disconnecting won't stop it; `stop` will.
- `cast_node`/`cast_from` attempt upstream reuse using matching
  signatures and prior artifacts; they do not guarantee all inputs
  exist. Inspect missing bindings before retrying. For staged analyses,
  cast one stage file, wait and verify its outputs before the next.
- Waiting → `wait`, always. NEVER `sleep` in a terminal (it queues
  every later command) and never poll `status`/`events` in a loop —
  one wait, then inspect.
- A wait timeout is not proof of a hung node: zero logs can mean quiet
  computation. Inspect logs/events, elapsed time and node limits.
  Never issue a third blind wait; diagnose before waiting again.
- `status`/`runs` are how you learn "what's running" — check them
  before saying anything about run state; don't infer from memory.
- Node params belong to the graph — change them via canvas_apply,
  never by editing code mid-run.
- A body/step node showing `skipped` while upstream `completed` is a
  RUNTIME fact, not a bug in that node's script — check `events` once,
  report the evidence, stop. Never edit node code/paths/wiring to
  chase a skip, don't loop on re-casts, and `ok`/`completed` is not
  proof the work ran — name which nodes actually executed.
