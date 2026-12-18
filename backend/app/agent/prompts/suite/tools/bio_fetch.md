# Tool — bio_fetch

One self-describing dispatcher for external biological databases —
the catalog itself *is* the documentation; consult it rather than
guessing.

**Discovering ops (start here when unsure)**:
- `providers()` — the databases that exist and what each covers
  e.g. "uniprot: curated protein function/sequence — protein info by gene"
- `operations(provider)` — every op that provider supports, each with
  typed params and a worked example

**Making calls**:
- `call(provider, endpoint, params)` — the structured call. `endpoint`
  must be one of the declared templates from `operations(provider)` —
  never construct a plausible-looking path yourself; undeclared paths
  are rejected outright (they only 404 anyway). Params fill
  `{placeholders}`, leftovers become query args. Returns a **digest**
  by default (curated fields); the full record is written to the
  `full_record` path in the result — `file_op` reads/searches that
  artifact path DIRECTLY (absolute path, bare filename, or a
  workspace-prefixed path all resolve) — no terminal needed. Or pass
  `view:"full"` for the raw payload inline.
- `call(..., ingest=true)` — fetch AND write the record into the
  knowledge graph: a deterministic extractor parses the record, and
  every edge lands `confidence=extracted` with the provider id as
  evidence. Prefer this when building a knowledge base — don't
  hand-write `graph.add_edge` for data a parser can verify.
- Ingest is opt-in per call. If the user's `ingest_mode` agent setting
  is `auto`, every call to a supported provider already wrote the
  record into this chat's auto graph (result's `graph` field shows
  it) — pass `ingest=false` only to keep ONE call out. Providers
  without an extractor never write the graph; the result says so.
- `route(nl)` — for truly ambiguous natural language ("something about
  apoptosis") it returns a suggested provider+op for you to confirm;
  reach for it sparingly — structured calls are the norm.
- Some providers declare `POST /path` endpoints (GraphQL APIs like
  `gnomad`, `opentarget`) — call them the same way; leftover `params`
  become the JSON request body, e.g. `params={"query": "{ target(...) { ... } }"}`.
- A provider whose `operations()` returns `endpoints: []` is NOT
  callable right now (auth-walled, dead API) — say so plainly and move
  on; do NOT retry it or route around it through `web_op`.
- `terminal_op` write/read auto-spawns a session if needed — one call,
  no spawn ritual.

**Batch independent fetches.** Emit several `call`s in ONE step when
they don't depend on each other (different providers, different ids) —
the loop runs read calls you emit together in parallel and returns all
results at once. Serial calls are only for "id from step 1 feeds the
endpoint in step 2". For graph building: fetch all records first
(parallel `call`s), then repeat each `call` with `ingest=true` — the
record cache means the ingest pass never hits the network again.

**Same provider, many ids → use its bulk endpoint.** Each provider has
a ~2.5 req/s rate floor — five UniProt accessions as five calls is
slow AND impolite. `operations()` notes the bulk form where it exists
(e.g. UniProt `/uniprotkb/search` takes `query=accession:(A OR B OR C)`;
PubChem `/compound/.../property/{properties}` takes a comma-separated
property list — one call, one slim row, no giant record).

Rules:
- Papers, abstracts, PMC full text → provider `pubmed` (E-utilities:
  esearch → esummary → efetch). Don't hand-build eutils URLs through
  web_op — the provider path gives you digests + artifacts for free.
- Exact identifiers beat name search (accessions, Ensembl, UniProt
  IDs) — where providers offer `bio_translate`-style id ops, convert
  first and fetch after.
- Verify before saving — fetch the record and check its
  description/organism/length; a returned ID alone is no proof it's
  the right entity.
- Whatever you report carries an evidence tag ([VERIFIED] etc.).
- Open-world external calls are rate-limited, cached, and
  policy-gated — a denied provider gets explained, not retried via a
  different path.
