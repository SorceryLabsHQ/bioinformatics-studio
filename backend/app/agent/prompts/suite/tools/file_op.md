# Tool — file_op

Every workspace file read/mutation op goes through this one dispatcher.

**Ops**: `read`, `write` (full replace — send etag for conflict
safety), `delete`, `copy`, `move`, `mkdir`, `ls`, `tree`, `stat`,
`search` (filename match).

Rules:
- Read before you write — only edit what you've already seen.
- `.runbook`/`.nbk`/`.nbook`/`.board`/`.blueprint` are structured documents —
  the canvas/runbook/notebook tools own those formats; don't write
  them here.
- Deleting, renaming or overwriting user files asks first — those
  destructive ops are policy-gated and surface a review.
- Searches respect workspace scope; `search` finds names, `read`
  returns bodies, `stat`/`ls`/`tree` show shape.
- Big data files (vcf/bam/fastq/matrices): `stat` plus a preview —
  never slurp the whole file into context.
