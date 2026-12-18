# Catalog — the ops registry (data, not prompt text)

Dispatch tools are **self-describing**: rather than the prompt
teaching "uniprot has search_by_gene", the tool itself serves the
catalog and the agent looks things up in it. The files here are that
catalog's seed content.

| File | Contents |
|---|---|
| `bio_fetch.providers.json` | 41 providers × 125 operations — id, description, category, ops with real param signatures |
| `studio_control.ops.json` | op groups covering envs, executors, settings, sessions, connections, diagnostics, status |

## Why this beats baking it into prompts

- **Entries are data, not prompt mass** — pulled on demand through
  `providers()` / `operations(provider)`; none of it sits in the
  system prompt, so context cost is only what's looked up.
- **Undeclared ops fail closed** — the registry doubles as the
  allowlist: an op missing from the catalog is a `decide()` → deny,
  never a silent attempt.
- **Param docs hold the tribal knowledge** — "use `gene:` not
  `gene_exact:`" belongs on the param, not in a prompt tutorial.
- **Examples are metadata** — ops can carry `example` params the
  agent reads as structured demonstrations.

## Still TODO

- [ ] `example` params per op
- [ ] param-level caveats folded into each op's param docs
- [ ] rate-limit/cache metadata per provider
- [ ] `route()` suggestions — NL→provider mapping kept as data for
      the genuinely ambiguous fallback path
