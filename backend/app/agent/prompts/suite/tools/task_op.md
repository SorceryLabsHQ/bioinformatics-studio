# Tool: task_op

Background tasks and sub-agent sessions — work that shouldn't block
the turn, or specialized work delegated to a fresh context.

**Ops**: `spawn` (a child agent session — `task` + optional `name`),
`list`, `status`, `cancel` (cooperative), `read` (a child's transcript
tail).

Rules:
- Spawn only for genuinely parallel or specialized work — never to
  redo reasoning you could do yourself; small direct questions you
  answer directly.
- Spawn for work that is long, isolated, or needs its own context —
  never as a cheaper way to read in parallel. A child carries its own
  full prompt stack, so for plain lookups ONE step of parallel read
  calls is faster and costs fewer tokens.
- The task must be complete and self-contained — the child doesn't see
  this conversation, your files, or your plan.
- Spawned agents inherit *narrower* permissions than you, never wider —
  agent can't exceed what you're allowed; the same gate applies.
- `cancel` is cooperative; prefer one clear task per spawn over a
  living delegation chain.
- Check progress with `status`/`read` — don't spawn and forget.
