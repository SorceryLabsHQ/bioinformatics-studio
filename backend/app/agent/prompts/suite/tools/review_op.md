# Tool — review_op

The file-review queue — every file you write or delete is snapshotted
first (once per file per session), so the user can audit agent changes
against untouched state.

**Ops**: `list` (pending changes in this session), `diff` (before/after
for a review id). `accept`/`reject` return an error — those are the
user's buttons in the UI, not yours.

Rules:
- Don't manage the queue yourself — it exists for the user's audit.
- After making changes, mention that they're pending review so the
  user knows to look at the review bar.
- `reject` is destructive (it restores/removes files) — which is
  exactly why only the user can do it.
