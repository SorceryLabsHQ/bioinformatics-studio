# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Runtime schema — problems/schema/runtime.md verbatim. These live in
the PER-USER store (invariant 12): a user's runs/workflows are never in
admin scope. hub.db keeps its deployment-level `runs` registry — same
names, different files, no collision."""

RUNTIME_SCHEMA = """
-- A single execution of a .runbook. plan_hash binds it to the exact
-- compiled definition (plan immutability).
CREATE TABLE IF NOT EXISTS runs (
    id            TEXT PRIMARY KEY,
    runbook_path  TEXT NOT NULL,
    graph_rev     INTEGER NOT NULL DEFAULT 0,
    plan_hash     TEXT NOT NULL DEFAULT '',
    status        TEXT NOT NULL DEFAULT 'queued'
                  CHECK(status IN ('queued','running','paused',
                                   'completed','failed','cancelled',
                                   'interrupted')),
    trigger_kind  TEXT NOT NULL DEFAULT 'manual'
                  CHECK(trigger_kind IN ('manual','schedule','watch','agent')),
    trigger_detail TEXT NOT NULL DEFAULT '',      -- 'full' | 'node:<id>' | 'from:<id>'
    session_id    TEXT,
    started_at    TEXT,
    ended_at      TEXT,
    error         TEXT,                           -- JSON NodeError (run-level)
    env_snapshot  TEXT,                           -- JSON: flags + env
    flags_snapshot TEXT,
    node_sigs     TEXT,                           -- JSON {node_id: sig} —
                                                -- cone resume matches a
                                                -- node's upstream, not the
                                                -- whole plan_hash
    created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_runs_status   ON runs(status);
CREATE INDEX IF NOT EXISTS idx_runs_runbook  ON runs(runbook_path, created_at);

-- Per-node execution — the canvas status rings read this.
CREATE TABLE IF NOT EXISTS node_runs (
    id            TEXT PRIMARY KEY,
    run_id        TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    node_id       TEXT NOT NULL,                 -- blueprint-scoped (bp_1/inner)
    scope_path    TEXT NOT NULL DEFAULT '',      -- zone iteration path
    origin_file   TEXT NOT NULL DEFAULT '',      -- the file that called it —
                                                 -- blueprint internals attribute
                                                 -- logs here, not the bp file
    title         TEXT NOT NULL DEFAULT '',
    kind          TEXT NOT NULL DEFAULT 'tool',
    language      TEXT NOT NULL DEFAULT '',
    status        TEXT NOT NULL DEFAULT 'queued'
                  CHECK(status IN ('queued','running','waiting',
                                   'completed','failed','cancelled',
                                   'skipped')),
    attempt       INTEGER NOT NULL DEFAULT 1,
    pid           INTEGER,
    job_ref       TEXT,
    queued_at     TEXT, started_at TEXT, ended_at TEXT,
    exit_code     INTEGER,
    log_lines     INTEGER NOT NULL DEFAULT 0,    -- collapsed nodes show the count
    last_log      TEXT,                          -- bounded tail excerpt
    error         TEXT,                          -- JSON NodeError
    UNIQUE(run_id, node_id, scope_path, attempt)
);
CREATE INDEX IF NOT EXISTS idx_noderuns_run ON node_runs(run_id, node_id, scope_path);
CREATE INDEX IF NOT EXISTS idx_noderuns_status ON node_runs(run_id, status);

-- The ordered event log — the single runtime write path. seq monotonic
-- per run; WS stream and status API both project from this.
CREATE TABLE IF NOT EXISTS run_events (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id        TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    seq           INTEGER NOT NULL,
    node_id       TEXT,
    scope_path    TEXT NOT NULL DEFAULT '',
    kind          TEXT NOT NULL
                  CHECK(kind IN ('queued','running','waiting','log',
                                 'log_tick','output','display','completed',
                                 'failed','cancelled','artifact','progress',
                                 'skipped','run_status')),
    payload       TEXT,                          -- JSON
    ts            TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(run_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_events_run ON run_events(run_id, seq);

-- Produced outputs — the resume checkpoint + "where's my data" index.
-- Rows are metadata only; bytes live under <data>/artifacts/<run>/…
CREATE TABLE IF NOT EXISTS artifacts (
    id            TEXT PRIMARY KEY,
    run_id        TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    node_id       TEXT NOT NULL,
    scope_path    TEXT NOT NULL DEFAULT '',
    port_id       TEXT,
    path          TEXT NOT NULL,
    dtype         TEXT,
    bytes         INTEGER,
    checksum      TEXT,
    meta          TEXT,                          -- JSON (preview stats)
    created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_artifacts_run ON artifacts(run_id, node_id);
CREATE INDEX IF NOT EXISTS idx_artifacts_checksum ON artifacts(checksum);

-- Scheduled/watch producers — same queue as the Run button.
CREATE TABLE IF NOT EXISTS schedules (
    id            TEXT PRIMARY KEY,
    runbook_path  TEXT NOT NULL,
    kind          TEXT NOT NULL CHECK(kind IN ('cron','watch')),
    spec          TEXT NOT NULL,
    enabled       INTEGER NOT NULL DEFAULT 1,
    max_concurrent INTEGER NOT NULL DEFAULT 1,
    miss_policy   TEXT NOT NULL DEFAULT 'run_once'
                  CHECK(miss_policy IN ('run_once','skip','catch_up')),
    last_run_id   TEXT,
    created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Loop progress, incremental — survives restarts; the JSON manifest
-- artifact is generated FROM this table, never the other way round.
CREATE TABLE IF NOT EXISTS loop_items (
    run_id        TEXT NOT NULL,
    loop_node     TEXT NOT NULL,
    idx           INTEGER NOT NULL,
    scope_path    TEXT NOT NULL DEFAULT '',
    status        TEXT NOT NULL DEFAULT 'pending'
                  CHECK(status IN ('pending','running','ok','failed','skipped')),
    error         TEXT,
    artifact_refs TEXT,
    updated_at    TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(run_id, loop_node, idx)
);
CREATE INDEX IF NOT EXISTS idx_loopitems_run
    ON loop_items(run_id, loop_node, status);

-- INPUT LINEAGE — which artifact (or inline value) fed which port.
-- Written inside _resolve_inputs, which already holds the binding.
-- Multi ports get one row per edge, keyed port_id + '[i]' suffix.
CREATE TABLE IF NOT EXISTS node_inputs (
    run_id       TEXT NOT NULL,
    node_id      TEXT NOT NULL,
    scope_path   TEXT NOT NULL DEFAULT '',
    attempt      INTEGER NOT NULL DEFAULT 1,
    port_id      TEXT NOT NULL,
    source       TEXT NOT NULL,       -- 'artifact'|'resume'|'injected'|'pin'|'param'|'default'
    artifact_id  TEXT,                -- artifacts.id when source is artifact/resume
    src_run_id   TEXT,                -- the run that owns it (resume reads a parent)
    value_hash   TEXT,                -- sha256 of canonical JSON for inline values
    UNIQUE(run_id, node_id, scope_path, attempt, port_id)
);
CREATE INDEX IF NOT EXISTS idx_nodeinputs_art
    ON node_inputs(artifact_id);
CREATE INDEX IF NOT EXISTS idx_nodeinputs_run
    ON node_inputs(run_id, node_id, scope_path);

-- PER-NODE ENVIRONMENT — what is needed to judge reproducibility.
CREATE TABLE IF NOT EXISTS node_env (
    run_id        TEXT NOT NULL,
    node_id       TEXT NOT NULL,
    scope_path    TEXT NOT NULL DEFAULT '',
    attempt       INTEGER NOT NULL DEFAULT 1,
    deterministic TEXT NOT NULL,      -- 'yes' | 'seeded' | 'no' | 'unknown'
    seed          TEXT,
    runtime       TEXT,               -- interpreter / container digest when known
    pack_digest   TEXT,               -- nodepack content digest
    model_version TEXT,
    host          TEXT,
    UNIQUE(run_id, node_id, scope_path, attempt)
);
CREATE INDEX IF NOT EXISTS idx_nodeenv_run
    ON node_env(run_id, node_id, scope_path);

-- Durable per-run key/value — activations, notebook init flags, gate
-- linkage. Anything that must survive a restart lives here, not in
-- the in-memory entry dict.
CREATE TABLE IF NOT EXISTS run_state (
    run_id        TEXT NOT NULL,
    key           TEXT NOT NULL,
    value         TEXT,
    updated_at    TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(run_id, key)
);

-- EXPERIMENT TREE (EXPERIMENT_TREE §1) — a campaign is a tree of
-- ordinary runs linked by perturbations. Verdicts/iteration state live
-- HERE, never on `runs` — that table's CHECK constraints stay frozen.
CREATE TABLE IF NOT EXISTS campaigns (
    id             TEXT PRIMARY KEY,
    runbook_path   TEXT NOT NULL,
    root_run_id    TEXT NOT NULL,            -- the baseline run
    status         TEXT NOT NULL DEFAULT 'active'
                   CHECK(status IN ('active','converged','budget_exhausted',
                                    'stopped','failed')),
    objective      TEXT,                     -- JSON: metric names, dirs, weights
    budget         TEXT NOT NULL,            -- JSON ceilings (EXPERIMENT_TREE §4)
    spent          TEXT NOT NULL DEFAULT '{}', -- JSON counters — controller only
    created_by     TEXT,
    created_at     TEXT NOT NULL DEFAULT (datetime('now')),
    ended_at       TEXT
);

CREATE TABLE IF NOT EXISTS campaign_runs (
    campaign_id    TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
    run_id         TEXT NOT NULL,            -- runs.id (not an FK: runs may be pruned)
    parent_run_id  TEXT,                     -- NULL only for the root
    depth          INTEGER NOT NULL DEFAULT 0,
    iteration      INTEGER NOT NULL DEFAULT 0,
    replicate      INTEGER NOT NULL DEFAULT 0,  -- 0 = first execution of this key
    from_node      TEXT,                     -- restart point; NULL = full run
    delta          TEXT,                     -- JSON perturbation, write-once
    dedup_key      TEXT,
    decided_by     TEXT,                     -- 'user'|'router:<node>'|'agent:<s>'|'controller'
    decision       TEXT,                     -- JSON recorded verdict — replay source
    verdict        TEXT NOT NULL DEFAULT 'pending'
                   CHECK(verdict IN ('pending','kept','discarded','crashed','dead')),
    tombstone      INTEGER NOT NULL DEFAULT 0,
    UNIQUE(campaign_id, run_id)
);
CREATE INDEX IF NOT EXISTS idx_cr_parent ON campaign_runs(campaign_id, parent_run_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_cr_dedup
    ON campaign_runs(campaign_id, dedup_key, replicate)
    WHERE dedup_key IS NOT NULL;

-- SCORED METRICS (PROVENANCE_GRAPH §2) — written by the supervisor
-- when a node commits a `score`-dtype output. SQL-queryable for
-- metric_trace / pareto_front; UNIQUE makes a double-write a bug,
-- retries REPLACE (latest attempt wins the same key).
CREATE TABLE IF NOT EXISTS run_metrics (
    run_id          TEXT NOT NULL,
    node_id         TEXT NOT NULL,
    scope_path      TEXT NOT NULL DEFAULT '',
    name            TEXT NOT NULL,
    value           REAL NOT NULL,
    higher_is_better INTEGER NOT NULL,
    weight          REAL NOT NULL DEFAULT 1.0,
    predicted       INTEGER NOT NULL,       -- 1 = model output, 0 = measurement
    model_version   TEXT,
    UNIQUE(run_id, node_id, scope_path, name)
);
CREATE INDEX IF NOT EXISTS idx_rm_run ON run_metrics(run_id, name);

-- Gate requests — durable human checkpoints. In the per-user runtime
-- DB: the run's owner holds the row; cross-user approver routing goes
-- through the resolve endpoint's owner lookup (orchs registry).
CREATE TABLE IF NOT EXISTS gate_requests (
    id            TEXT PRIMARY KEY,
    run_id        TEXT NOT NULL,
    node_id       TEXT NOT NULL,
    scope_path    TEXT NOT NULL DEFAULT '',
    message       TEXT NOT NULL DEFAULT '',
    approvers     TEXT NOT NULL DEFAULT '[]',   -- JSON user ids/roles
    status        TEXT NOT NULL DEFAULT 'pending'
                  CHECK(status IN ('pending','approved','rejected',
                                   'expired','cancelled')),
    decision_by   TEXT,
    comment       TEXT,
    created_at    TEXT NOT NULL DEFAULT (datetime('now')),
    expires_at    TEXT,                          -- ISO or NULL (wait forever)
    decided_at    TEXT
);
CREATE INDEX IF NOT EXISTS idx_gates_run ON gate_requests(run_id, status);
"""

# bumps when a migration below needs to run — ensure_schema applies
# RUNTIME_SCHEMA idempotently first, then migrations in order
_SCHEMA_VERSION = 5


def ensure_schema(store) -> None:
    """Apply DDL idempotently (all CREATE ... IF NOT EXISTS). Called by
    every runtime object that touches these tables — ArtifactStore alone
    shouldn't need a RuntimeStore to exist first."""
    with store._write_lock:
        conn = store._conn()
        conn.executescript(RUNTIME_SCHEMA)
        cur = conn.execute("PRAGMA user_version")
        ver = int(cur.fetchone()[0])
        if ver < 2:
            _migrate_v2(conn)
        if ver < 3:
            _migrate_v3(conn)
        if ver < 4:
            _migrate_v4(conn)
        if ver < 5:
            _migrate_v5(conn)
        conn.execute(f"PRAGMA user_version={_SCHEMA_VERSION}")
        conn.commit()


def _migrate_v2(conn) -> None:
    """v1 → v2: `waiting` joined node_runs.status and run_events.kind
    CHECKs. SQLite can't alter a CHECK — rebuild the tables. Runs are
    short-lived and v1 predates blueprint execution, so rows carry over
    verbatim (a v1 'waiting' row can't exist — the status couldn't be
    written)."""
    has_waiting_nr = conn.execute(
        "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND "
        "name='node_runs' AND sql LIKE '%''waiting''%'").fetchone()[0]
    if not has_waiting_nr and conn.execute(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND "
            "name='node_runs'").fetchone()[0]:
        conn.executescript("""
            BEGIN;
            CREATE TABLE node_runs_v2 (
                id            TEXT PRIMARY KEY,
                run_id        TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
                node_id       TEXT NOT NULL,
                scope_path    TEXT NOT NULL DEFAULT '',
                origin_file   TEXT NOT NULL DEFAULT '',
                title         TEXT NOT NULL DEFAULT '',
                kind          TEXT NOT NULL DEFAULT 'tool',
                language      TEXT NOT NULL DEFAULT '',
                status        TEXT NOT NULL DEFAULT 'queued'
                              CHECK(status IN ('queued','running','waiting',
                                               'completed','failed','cancelled',
                                               'skipped')),
                attempt       INTEGER NOT NULL DEFAULT 1,
                pid           INTEGER,
                job_ref       TEXT,
                queued_at     TEXT, started_at TEXT, ended_at TEXT,
                exit_code     INTEGER,
                log_lines     INTEGER NOT NULL DEFAULT 0,
                last_log      TEXT,
                error         TEXT,
                UNIQUE(run_id, node_id, scope_path, attempt)
            );
            INSERT INTO node_runs_v2 SELECT * FROM node_runs;
            DROP TABLE node_runs;
            ALTER TABLE node_runs_v2 RENAME TO node_runs;
            CREATE INDEX idx_noderuns_run
                ON node_runs(run_id, node_id, scope_path);
            CREATE INDEX idx_noderuns_status ON node_runs(run_id, status);
            COMMIT;
        """)
    has_waiting_ev = conn.execute(
        "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND "
        "name='run_events' AND sql LIKE '%''waiting''%'").fetchone()[0]
    if not has_waiting_ev and conn.execute(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND "
            "name='run_events'").fetchone()[0]:
        conn.executescript("""
            BEGIN;
            CREATE TABLE run_events_v2 (
                id            INTEGER PRIMARY KEY AUTOINCREMENT,
                run_id        TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
                seq           INTEGER NOT NULL,
                node_id       TEXT,
                scope_path    TEXT NOT NULL DEFAULT '',
                kind          TEXT NOT NULL
                              CHECK(kind IN ('queued','running','waiting','log',
                                             'log_tick','output','display',
                                             'completed','failed','cancelled',
                                             'artifact','progress','skipped',
                                             'run_status')),
                payload       TEXT,
                ts            TEXT NOT NULL DEFAULT (datetime('now')),
                UNIQUE(run_id, seq)
            );
            INSERT INTO run_events_v2 SELECT * FROM run_events;
            DROP TABLE run_events;
            ALTER TABLE run_events_v2 RENAME TO run_events;
            CREATE INDEX idx_events_run ON run_events(run_id, seq);
            COMMIT;
        """)


def _migrate_v3(conn) -> None:
    """v3: runs.node_sigs — per-node plan signatures so a single-node
    cast can reuse upstream artifacts while the target's upstream cone
    is unchanged, instead of requiring the whole plan_hash to match.
    Old rows keep NULL → cone match skipped, exact-hash fallback only."""
    cols = {r[1] for r in conn.execute("PRAGMA table_info(runs)")}
    if "node_sigs" not in cols:
        conn.execute("ALTER TABLE runs ADD COLUMN node_sigs TEXT")


def _migrate_v4(conn) -> None:
    """v4: campaigns.name — user-set label so a sidebar full of
    camp_<id> rows is navigable. NULL = show the id (unchanged)."""
    cols = {r[1] for r in conn.execute("PRAGMA table_info(campaigns)")}
    if "name" not in cols:
        conn.execute("ALTER TABLE campaigns ADD COLUMN name TEXT")


def _migrate_v5(conn) -> None:
    """v5: campaigns.plot_spec — the AI-designed dashboard spec for
    this campaign's Plots section. Write-once (one bounded model call),
    then the frontend renders it live off campaign_runs/run_metrics —
    the spec is a data binding, never a snapshot. NULL = auto-derive
    plots from the campaign shape (the no-AI fallback)."""
    cols = {r[1] for r in conn.execute("PRAGMA table_info(campaigns)")}
    if "plot_spec" not in cols:
        conn.execute(
            "ALTER TABLE campaigns ADD COLUMN plot_spec TEXT")
