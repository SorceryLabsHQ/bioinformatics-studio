# Tool — notebook_op

Structured edits to `.nbk`/`.nbook` notebook documents — the lab
record. file_op refuses .nbk/.nbook writes and canvas_apply rejects
.nbk/.nbook paths: this tool owns the format.

**Ops**: `read` (numbered blocks as {i, type, text} — text keeps its
markdown marks: **bold**, `code`, [links](url), - [ ] task boxes; read
before you edit; `section` scopes the digest to one heading's run —
prefer it over digesting the whole journal), `ingest{payload.file, label?, index?}`
(a workspace file → notebook blocks, decoded server-side — the way to
insert big JSON/pickle/image data; never paste bulk data as
markdown), `append` / `insert_after{index}` / `update{index}` /
`replace` — all take `payload.markdown` or `payload.blocks` of
ProseMirror nodes, `delete_block{index}`, `create` (new `.nbook` —
use that extension for files you create; fails if the file exists).
`index` works top-level or inside payload.

All ops take {ws, path}; writes take `payload.markdown` (`create`:
+`payload.title?`). `ws` is the id or folder name in session context.

**Rich blocks**: `payload.block = {kind, ...args}` inserts one
interactive block (any write op accepts it; `{"block": {...}}` entries
inside `payload.blocks` mix with raw nodes). Kinds: `structure`
{src or pdb_id — NGL 3D viewer}, `image` {src, alt?}, `file_table`
{src — CSV/TSV/JSON/parquet}, `query` {sql, sources?}, `db_import`
{sources, db_path?}, `datasheet` {columns, rows — typed editable
table}, `calc` {calc: dilution|molarity|serial|mastermix|od|tm|convert,
inputs?}, `buffer` {recipe: pbs1x|pbs10x|tae50x|tbe10x|tbs1x|tbst|te|
tris1m|edta05|lb|soc|sdspage10x|transfer10x|loading6x, vol_ml?},
`timer` {label?, minutes?|seconds?}, `sequence` {src — FASTA/GenBank},
`higlass` {viewconf}, `entity` {src — registry .entity.json chip},
`columns` {columns: [markdown, ...] — 2–4 side-by-side}, `node_output`
{path, node_id, title? — live runbook output}. File srcs are
workspace-relative (converted to notebook-relative for you). On `read`
a custom block shows {type, custom:true, ref} — ref identifies its
target (src/sql/pdb/...).

**Markdown that lands**: `#`-`######` headings, paragraphs, `-`/`*`/`+`
bullets, `1.` ordered lists, `- [ ]`/`- [x]` tasks, ``` fences (with a
language), `>` quotes, `---` rules, `| a | b |` tables (header row,
then `|---|` line), and inline **bold**, *italic*,
__bold__, ~~strike~~, `code`, [text](https://href).

Rules:
- Never hand-serialize the .nbk JSON envelope — send markdown.
- Headings need their `#`s — "## Title" is a heading, "Title" is a
  paragraph. To re-type an existing block (paragraph → heading),
  `update{index}` rewrites it in one call — no insert+delete dance.
- Block indexes come from `read`, not from guessing.
- Custom blocks come from `payload.block` (above) — markdown can't
  produce them; update{index} REPLACES the block, so never update a
  custom-block index unless you mean to remove the embed.
- The notebook is the lab record — write what a scientist would keep:
  methods, results, decisions, not scratch. Writes are atomic and show
  up as reviewable diffs.
