# db=graph — full guide

`graph` (the knowledge graph — entities + typed relations,
**several named graphs** per user). Orient first: `describe` (graph
shape — types, relations, confidence mix, hubs, the other graphs; with
`node_id` it groups one entity's relations compactly) and `list` (every
graph: id, title, size). Find: `search {query}` — natural words work
("proteins that interact with TP53"): tokenised, ranked, matches label,
id, properties and xrefs, type words filter by node_type; pass
`graph_id:"*"` to search ALL graphs and see which one holds a hit.
`find` is the exact `label_contains`/`node_type` variant. Walk:
`neighbors`/`neighborhood` (also `node_ids:[…]`, `limit`; `neighbors`
filters by `node_type` / `relation` and projects `fields` — properties
like `in_graphs` included, id always kept), `path` ("how do A and B
connect" — directed by default; pass `undirected:true` for symmetric
relations like interacts_with; generic hubs such as GO terms make
cheap, meaningless bridges, so pass `exclude_types:["go_term"]` /
`exclude_relations:["xref"]` to see only meaningful routes), `subgraph`. Analysis:
`communities`, `surprising`, `hubs` (`by:"pagerank"|"betweenness"|"degree"`,
`exclude_types:["go_term"]` — raw degree is dominated by GO annotation
noise), `summarize` (communities + key members + strongest bridges —
read this before raw nodes), `conflicts` (opposed relations between one
pair), `stale {older_than_days}` (edges due for re-fetch; every edge is
stamped `fetched_at`/`via`, re-ingest refreshes `last_seen`). `path` also
takes `min_weight` (drop weak STRING edges) and `weighted:true` (the
single strongest route). Dedupe: `resolve_entities` (dry run by default —
shows ids that are one entity; `dry_run:false` merges them into the
canonical id, keeping aliases and evidence). Write: `ingest` (provider record →
parsed extraction, edges land `extracted` with evidence — prefer it, or
`bio_fetch(ingest=true)`), `add_node`/`add_edge` (set `confidence`
honestly: `extracted` needs evidence, otherwise `inferred`/`ambiguous`),
**Bulk:** `add_nodes {nodes:[…]}` / `add_edges {edges:[…]}` validate
the whole list first and write atomically (`skip_invalid:true` loads the
good rows); for thousands, have a script write `{nodes:[…],edges:[…]}`
JSON and call `import_file {ws,path,graph_id}` — the rows never pass
through your context. Never hand-loop add_node per row or delegate that
to a sub-agent. `update_node` (merge new properties/xrefs into an EXISTING entity —
add_node and re-ingest never overwrite), `add_hyperedge {label,
members:[ids], confidence}` (an n-ary relation — complex, pathway step —
as one `interaction` node with a participant edge to each member;
confidence defaults `inferred`; `extracted` is accepted only with
`evidence`).
**Which graph?** Every `db=graph` op and `bio_fetch(ingest=true)` take
`graph_id`; omit it for the default graph. Keep ONE graph per
investigation/topic: `create {title}` (descriptive title → returns
`graph_id`) when the work is a new topic; reuse an existing graph when
extending the same topic (check `list`/`search graph_id:"*"` first —
don't duplicate). To relate topics: `overlap {graph_ids:[…]}` (shared
entities) then `combine {graph_ids:[…], title}` → a NEW graph (sources
untouched) whose nodes carry `in_graphs` provenance, so bridge entities
are visible. Providers name one entity differently (uniprot:P04637 /
gene:TP53 / protein:TP53): `overlap` lists these as
`same_name_different_id`, and `combine` links them with `inferred`
`same_as` edges (`link_same_label:false` to skip). A combined graph is a
snapshot: `combine {graph_id:<combined id>}` REFRESHES it from its
members (curation kept, nothing overwritten). `merge`/`diff` need a whole graph pasted as JSON —
rarely what you want; use `combine`/`overlap`)
