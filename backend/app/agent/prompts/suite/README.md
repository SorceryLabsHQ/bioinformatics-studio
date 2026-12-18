# Sorcery Studios: the prompt suite

These are the prompts the product ships with. They are composed when a
session starts, not stored as a single blob:

```
final prompt  = base.{model-family}.md
              + <env> context: cwd, platform, date, workspace
              + fragment for the active agent mode
              + skills index (long-form — models absorb it better)
              + summary of enabled packs
              + capabilities filtered through policy (what decide() allows)
```

Rules:
- Every prompt is a plain file — diff-friendly, hot-reloaded, zero code
  changes required.
- Bases exist per model family: `system/base.md` is the fallback; add
  `base.anthropic.md`, `base.openai.md`, `base.local.md` when tuning
  calls for it (local models want shorter, plainer wording).
- Each mode is a fragment appended when its flag flips — one file each.
- `agents/` holds sub-agent persona prompts, never the main identity.
- `tools/` holds one file per dispatch tool, injected as that tool's
  docstring — treat the doc as the contract. Stay terse; depth goes in
  skills.
- `skills/` carries the on-demand depth (gene-retrieval playbook,
  RNA-seq QC, docking…) — the prompt only ever sees the *index*.
- `catalog/` backs the dispatch tools as a self-describing ops registry
  (`bio_fetch.providers.json`: 41 providers × 125 ops;
  `studio_control.ops.json`: ~25 studio ops). The agent browses it
  through tool calls — none of it is prompt text.
