# Tool — db_query

Structured local queries, never raw SQL. Unsure of an operation's
arguments? `operation:"help", params:{"op":"operation-name"}` returns
its contract. Reuse known contracts rather than rediscovering each turn.

**Databases**: `nodes` (installed node catalog — see below), `hub`
(Extension Hub packs — search/readme/nodes/install/install_status/
verify; `nodes {pack}` IS the pack's contracts — read raw files only
if it leaves doubt, batched: `file {paths:[…]}`; `install` IS the
pipeline — default provisions the env, `nodes_only:true` when the
env already exists, never a hand-run install.sh), `runs` (run
history — `active`, `get`, `status`, `node_status`, `events_after`,
`artifacts`, `list`), `campaigns` (optimization campaigns — the
PROVENANCE graph of parameter search: `list` all campaigns,
`tree`/`history`/`get` {campaign_id} show every run's overrides →
score, verdict and who decided it. "What did we try", "which config
won", "the example branch campaign" → here, NOT db=graph), `state` (app state — `get`, `set`, `workspaces`,
`recents`, `sessions`, `envs` (interpreter envs `set_env` uses);
`set` only accepts agent-namespaced keys),
`graph` (knowledge graphs — entities + typed relations; SEVERAL named
graphs, pick one with `graph_id`, omit for the default. Orient with
`describe`/`list`, then `search {query}`, `neighbors`, `path`
(`undirected`, `exclude_types:["go_term"]`), `hubs`
(`by:"pagerank"`, `exclude_types:["go_term"]` — raw degree is GO noise),
`summarize`, `conflicts`. Write with `ingest` / `bio_fetch(ingest=true)`
or `add_node`/`add_edge` (`confidence` honest: `extracted` needs
evidence, else `inferred`). One graph per investigation: `create
{title}` for a new topic, reuse when extending one. Dedupe:
`resolve_entities` (dry run first). Combine topics: `overlap` then
`combine`), `profile` (the USER's standing rules and habits, shared by
every chat — active rules are already in your system prompt, follow
them. When the user states a lasting instruction, record it:
`add_rule {text, quote:<their exact words>, scope_kind, scope_value}`;
if their words don't name what it applies to, `ask_user` first — never
guess a scope), `memory` (long-term recall — `remember`, `recall`,
`forget`, `stats`), `knowledge` (curated entries + workspace
instruction files — `add`, `search`, `list`, `instructions`), `bio`
(external bio-DB schemas — `list`, `get`, `endpoints`, `search`; what
endpoints exist, not live data — fetching is bio_fetch's job), `skills`
(local skills AND published hub spells as ONE catalog: `search
{queries:[…]}` ranks both, `index` counts/lists both, `invoke
{names:[…]}` returns bodies for either; `hub_runbook {slug}` fetches a
spell's runbook), `tasks`
(background tasks/sub-agent runs — `list`, `get`, `cancel`).

**Finding nodes — batch it.** `nodes` results are compact digests
(`ref`, title, one-line desc, typed ports with defaults and output
field names — never the script source):
- `search_many` `{queries:["capability", …], limit_each:4}` — max 12
  queries per call. Returns
  `{queries:{q:[ref…]}, nodes:{ref:digest}, no_match:[q…]}`.
- `search` `{query, limit:8, pack?}` — one ranked query (word-OR with
  synonyms; plain words work: "align reads", "admet toxicity").
- `get_many` `{node_ids:[ref…], include_code?:true}` — max 12 ids;
  fetch current-stage specs once. Source code only when ports/docs
  leave doubt. Reuse retained contracts.
- `get` / `list` (paged, compact) / `by_pack` — single lookups.
Batch capabilities; split larger requests into groups of at most 12.

**Write shapes — copy, don't guess.** `add_node`/`add_edge` wrap
their payload: `add_node {node:{id,label,node_type?,source?,
properties?,xrefs?}}` — `id` namespaced (`gene:BRCA1`,
`uniprot:P38398`); `node_type` ∈ gene|protein|disease|pathway|
go_term|compound|drug|reaction|phenotype|variant|organism|structure|
study|interaction|module|rule|habit|scope|paper|other; `source` = any
`db=bio` provider name (clinvar, uniprot, pubchem…), `user` for
facts the user stated, or `custom` — never invent others. `add_edge
{edge:{source,target,relation?,evidence?,confidence?}}` — `relation`
∈ is_a|part_of|regulates|positively_regulates|negatively_regulates|
participates_in|associated_with|interacts_with|targets|xref|same_as|
encodes|causes|treats|related_to|other; `confidence` ∈ extracted|
inferred|ambiguous (`extracted` needs `evidence`). `file_op write`
needs `payload:{content}`. Pick a graph with `graph_id` on EVERY call — omitted =
`main`. Arg corrections get recorded to
`db=knowledge` (category `tool_pattern`) — `help` lists them.

**Ops are named per-db** — declared in the catalog; each op has typed
params. `db_query(db="nodes", operation="search", params={"query":
"bwa"})` → what nodes exist. An unknown op returns the valid list.

Rules:
- "What's running / which nodes exist / what failed" gets answered by
  querying — not guessing.
- Read-heavy by design — state-mutating writes belong to the owning
  tool (canvas_apply, runbook_op), not this one.
- Artifacts are paths: a `runs` row points at files — open them with
  file_op rather than expecting bytes back.
- External biological data goes through `bio_fetch`; this tool covers
  local state alone.
