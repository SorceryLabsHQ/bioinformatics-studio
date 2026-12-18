# Pack images

Every domain pack is a thin layer on the worker image — the pot/selfhost
split lives in `Dockerfile.server`; packs only ADD a seed payload (and
optionally conda envs / tools).

## Seed contract

At first workspace contact each user gets (`userctx._seed_manifest`):

- `workspaces.json` — `{"version": N, "folders": [{path, name, copy}]}`
  registers roots. `copy:true` (default) gives the user a writable tree
  inside their workspace AND its own top-level root; `false` registers
  the shared image path. Bump `version` to re-seed existing users.
- `nodes/*.json` — hub node specs, landed via `validate_pack` +
  `entries_from_report` (same path as a real install) into the user's
  CustomNodeStore.
- `data/` (per pack) — files copied into the user's workspace.

Nodes must be the **hub spec shape** (`source_code`/`inputs`/`outputs`) —
the seeder normalizes them; storing installed entries directly also works.

## Layout per pack

```
packs/<id>/
  Dockerfile         # FROM $BASE + COPY payloads into /opt/seed
  workspaces.json    # root specs + seed version
  nodes/*.json       # node packs to seed (optional)
  data/              # workspace seed payload (optional)
  example-data/      # conda/tooling extras (optional)
```

## Build

```bash
packs/build.sh bio-databases                # local image, tests
packs/build.sh <pack> --base sorcery-studio-worker:latest
```

Adding a pack: `mkdir packs/<id>`, copy the `bio-databases` files, swap payloads, and run `packs/build.sh <id>`.
