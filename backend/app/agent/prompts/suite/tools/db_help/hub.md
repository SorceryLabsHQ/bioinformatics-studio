# db=hub — full guide

The Extension Hub is the pack registry: other users publish **packs** of
canvas nodes (docking, qc, chipseq, rnaseq, …), each with a README, a
declared environment and a version history. `db=nodes` is what is
already installed; `db=hub` is the registry itself.

**Read before you install.** `search` → `get` → `readme` costs three
cheap calls and answers "does this pack do what the user asked". The
README is that pack's skill — ports, env, parameter quirks, worked
examples. The node digests in `nodes` do not carry that.

**Ops**

- `search {query, tag?, owner?, limit?}` — ranked pack rows:
  `id` (`owner/name`), description, tags, `latest_version`. Plain words
  beat long phrases ("docking", "variant calling"). `*`, `all`, or
  `everything` returns the whole catalog, not a literal star match.
- `get {pack}` — manifest: display name, tags, license,
  `latest_version`, declared `environment` (what an install will build).
- `nodes {pack, limit?}` — the nodes it provides as digests (ports,
  language, one-line description) + `node_count`. Palette refs only
  exist **after** install.
- `readme {pack, remember?}` — the pack's usage guide. `remember:true`
  files it in `db=knowledge` (category procedural, tag `hub:<pack>`) so
  later turns recall it without another hub call.
- `tree {pack}` / `file {pack, path}` — repo layout and raw files
  (`install.sh`, `manifest.json`, data). Use these to answer "what does
  its installer do" — never to run it.
- `versions {pack}` — published versions; pin with
  `install {pack, version}`.
- `installed` — packs in this user's palette with node counts, missing
  nodes, orphans.
- `verify {pack}` — every node the pack promised is present? Returns
  `ok`, `missing`, `extra`, `tracked`. Run it after an install and
  before wiring the pack's nodes.
- `install {pack, version?, wait?, timeout_s?, nodes_only?}` — **the
  only install path.** Fetch nodes → validate → provision the declared
  environment (conda/venv) or run the shipped `install.sh` as a tracked
  pkg job → land the nodes. Returns `install_id`, `status`, and — when
  `wait:true` — the outcome plus `verify`. Two modes: the default
  provisions the environment, `nodes_only:true` skips it entirely (no
  env build, no install.sh — nodes land with their declared env and
  run on the system interpreter if none). Use `nodes_only:true` when
  the environment is already on this host — a prior install
  provisioned it, the user says the tools/env exist, or provisioning
  failed and they want just the nodes. Default when unsure: a missing
  env breaks the nodes at run time.
- `install_status {install_id | pack}` — `status`, `phase`, live `log`
  (install phases + the provisioning job's output tail), `installed`,
  `skipped`, `error`, and `verify` once done.
- `wait_install {install_id, timeout_s?}` — block until it settles.
- `remove {pack}` — uninstall: drops its nodes + install record; the
  registry copy is untouched.

**Rules**

- Never run `install.sh`, `pip install`, `conda create` or a terminal
  command to make a pack work. `install` is that pipeline, with the
  job logged, cancellable and audited — a hand-run script is none of
  those, and the node env pin comes from the provisioned interpreter.
- Installs are detached. Start one, then do other work and poll
  `install_status`; only use `wait:true` / `wait_install` when the next
  step genuinely depends on the result.
- After install: `verify` (or `db=hub installed`) → then
  `db=nodes search pack=<id>` → `get_many` the refs you will wire.
- `skipped` node ids are nodes that failed validation — say so instead
  of wiring around them silently.
- Uninstalling is the user's call unless they asked; it deletes palette
  nodes their runbooks may reference.
- Hub down / not signed in: reads still work anonymously; `install`
  needs no hub account (it is the studio's own pipeline), but a private
  pack will 404. Report the hub error verbatim.
