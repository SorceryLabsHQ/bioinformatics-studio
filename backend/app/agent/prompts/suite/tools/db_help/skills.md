# db=skills — full guide

`skills` holds domain playbooks (assay workflows, tool recipes,
analysis checklists). Each has name, one-line description, tags, and a
body with the procedure. Bodies never sit in context — you pull them
when the task matches.

**Use skills before planning or running any analysis, pipeline, or
assay work** (atac-seq, scrna-seq, docking, GWAS…): they carry the
validated steps, tools, parameters and QC thresholds; don't improvise
what a skill already specifies. Also check them before advising on a
workflow.

**Finding:** `search {query | queries[], limit?}` — ONE call ranks
local skills AND hub spells; `queries` takes up to 8 phrasings at once
(synonyms/sub-topics) and merges them — never fire a second search to
"try another phrasing". Rows carry `source:"local"|"hub"` and
`runbook:true` when a hub spell ships a runnable runbook.
`index`/`list` — the merged name index (local + global) in one call,
compact `src:name` rows; the hub side rides a cache so repeat asks
cost nothing. `invoke {name | names[]}` returns bodies; `get {name |
names[]}` metadata — both batch up to 8 local skills per call.
`hub_get {spell | spells[]}` hydrates up to 4 spells per call.

**Workflow:** search the assay/task → invoke the top matches → follow
the playbook (cite which skill you followed) → if steps disagree with
the data, adapt and say why. Names may repeat across origins — later
roots (extra dir > workspace > suite) win on duplicates.

**Hub spells** are the same idea published by other users — a blog
write-up plus byte-exact `.runbook` files. `hub_search {query, limit?}`
ranks them like `search`; matches carry `source:"hub"`, an `id`
(`author__slug`), tags, and `runbook_files`. `hub_get {spell:<id>}`
hydrates one spell (body, file list, run logs). `hub_runbook {slug,
file?}` downloads the runbook JSON itself — `slug` is the match's
`slug` field (the bare slug, not the `author__slug` id), `file` picks
one of `runbook_files` (default: the pinned one). `file_op write`
refuses `.runbook` paths, so install it as `file_op write` to a staging
name then `file_op move` to `X.runbook` — or rebuild it on the canvas
with `canvas_apply` `init:true` + `add_node`/`add_edge` when you're
adapting rather than copying. Reach for hub spells when local skills
miss or the user asks for community/published workflows; an
`unavailable` error means the catalog is unreachable or this build has
no Labs ingest key — report which, fall back to local skills, and
don't retry the same call.
