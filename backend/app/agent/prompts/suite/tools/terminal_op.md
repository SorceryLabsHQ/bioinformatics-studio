# Tool — terminal_op

Runs shell commands and manages terminal sessions.

**Ops**: `spawn` (named interactive session — you choose the id),
`list`, `write` (payload.text; payload.submit=true appends the
newline — omit it to stage a command for the user to run), `read`
(scrollback tail), `resize`, `kill`, `run` (bounded one-shot —
payload.cmd, optional cwd/timeout_s ≤300; exit code + output tails
in the result). Sessions persist scrollback and survive detach.

Rules:
- Commands root at the workspace by default; quote any path with spaces.
- Reach for the dedicated tool before the shell where one owns the job: file_op for
  files/searches, runbook_op for workflows. The shell is for builds,
  tests, git and what the user asks of the shell. NEVER use it to run a
  runbook node's code or to install/repair a node's dependencies —
  runbook_op executes, and environments belong to the user.
- `run` is for quick probes: `head`, `file`, `ls`, `wc`, format
  checks on input data. Long work belongs in runbooks.
- NEVER `sleep` — it blocks the PTY/session or just burns the timeout.
  Waiting on a runbook → `runbook_op wait`; anything else → a named
  session you re-read later.
- Destructive commands (rm -rf, force-push, db drops) are policy-gated:
  they prompt; that's the system doing its job, not a bug.
- Output is bounded; anything big lands in the session log file —
  read it through file_op.
