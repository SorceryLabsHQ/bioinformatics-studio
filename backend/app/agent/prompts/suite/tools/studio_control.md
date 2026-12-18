# Tool — studio_control

Manages and inspects the studio itself — the machinery around the work.

**Ops**: `list`, `find`, `state` (chrome introspection — need a
connected UI to answer), `open` (settings/palette/dialog/editor/
terminal surfaces), `focus`, `toggle`, `resize`, `select` (activity or
tray), `move`, `split`, `close`, `reveal` (spotlight a control — the
teaching op), `highlight`, `clear_marks`, `stage` (put text in a
field or terminal prompt without submitting).

Commands dispatch to the frontend studio surface — open/focus/etc.
queue a `studio_command` the UI applies; introspection ops need a
connected client to answer.

**Viewer surfaces** (`call` action): mounted viewers expose their own
op vocabulary — an NGL structure viewer answers `ngl:<viewer_id>` (or
`ngl:<runbook_path>#<node_id>` for a specific canvas node) with
`snapshot`, `rotate`, `spin`, `rock`, `zoom`, `center`, `reset_view`,
`highlight`, `isolate`, `hide`, `show_all`, `select`, `contacts`,
`interactions` (ProLIF rows), `network` (2D ligand diagram data),
`describe`, `set_repr`, `set_color`, `set_visible`, `site`, `measure`,
`panel`, `set_look`, `export`, `batch`. `state` returns the full
structural context — structures, chains, compounds, site state,
camera, highlights, measurements. `snapshot` produces an image only a
vision-capable model can see — on a text-only model it fails with
`no_vision`; use `describe`, `interactions`, `contacts`, or `state` to
reason about the scene as text instead.

**NGL selections** (`{sele}` on highlight/isolate/hide/select/zoom/
measure/contacts): resno `10-20` or `10-20:A`, chain `:A`, atom name
`.CA`, atom index `@15`, keywords `protein|ligand|hetero|water|ion|
backbone|sidechain|helix|sheet|turn`, logic `and or not` + parens,
model `/0`. Proximity is `within(5, sele)` — one structure only.
PyMOL/VMD spellings (`resi`, `chain`, `name`, `resn`, `within 5 of`)
are auto-translated — replies echo `translated_from` so you learn the
canonical form. `select {sele}` dry-runs a sele: atom/residue counts +
a residue sample — probe before highlighting, and again when a
`highlight` reports far more atoms than expected.

**Show-only vs spotlight**: `highlight` ADDS a representation — it
can't hide anything. "Show just the site/ligand/chain" is
`isolate {sele}` (filters the view); `hide {sele}` drops a selection;
`show_all` restores. A docking site is `site {on:true}` for the pocket
view, or `isolate {sele:"within(5, ligand)"}` for residues around the
ligand.

**Chat surface** (`call` action): `call` on `chat` (or `tray:chat`)
with `{op: "rename", title: "…"}` renames the current session — use a
short task title when the user asks. `session_id` targets a different
chat; omit it for the active one.

Rules:
- Read-only ops are always fine; provisioning and settings changes
  belong to the user unless they asked.
- Env provisioning is slow: start it detached and report progress.
- Secrets and settings writes route through policy (`decide()`); org
  and deployment secrets are fetch-at-use and never displayable — so
  don't ask for them.
- Diagnostics output can contain paths — summarize rather than dump.
