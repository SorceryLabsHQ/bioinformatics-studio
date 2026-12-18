# Tool — agent_op

The agent's own utilities — not IDE resources.

**Ops**: `todo` (per-session worklist — `add`, `start`, `done`,
`reopen`, `list`, `clear`; survives restarts, use it for multi-step
plans), `notify`
(payload.text → a user-facing notice), `tools` (which tools and
catalog databases exist right now — self-discovery, ask it when
unsure), `cron` (recurring scheduled turns — `create` with
payload.task + payload.interval_seconds, `list`, `delete`,
`set` to enable/disable; fires a sub-agent session on schedule).

Sub-agent spawning lives in `task_op` (spawn/status/read/cancel), not
here — delegate through that tool.

Rules:
- Todo payloads: `{"add":["task", …]}` or
  `{"action":"add","text":"task"}`; then `{"action":"start","id":"…"}`
  / `{"action":"done","id":"…"}`. Empty payload lists; verify returned items.
- Write a todo plan for multi-step work and keep it honest — `start`
  the item you're working (marks it running; one at a time), `done`
  when it finishes, `reopen` to send it back to pending.
- Notify sparingly — milestones and blockers, not chatter.
- Confirm before creating a schedule — cron entries fire until
  deleted; they're durable, not one-shot.
