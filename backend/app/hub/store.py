# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Hub store — admin-scope database (Store per problems/schema/hub.md).

Physically separate from the per-user db.sqlite even in desktop mode:
identity, sessions, orgs, policy rules, encrypted secrets, and the
audit chain live here. In server mode the supervisor owns this file
and workers never read it; on desktop the "admin" is the machine's
owner. The split being physical means tier-1 deployment is a process
split, not a schema fork.
"""

import os
import sqlite3
import stat
import threading
from pathlib import Path

SCHEMA = """
CREATE TABLE IF NOT EXISTS meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
INSERT OR IGNORE INTO meta VALUES ('schema_version', '1');

-- app user ↔ OS account mapping (the spawn table, schema/hub.md)
CREATE TABLE IF NOT EXISTS os_users (
    id            TEXT PRIMARY KEY,
    app_username  TEXT UNIQUE NOT NULL,
    password_hash TEXT,                          -- NULL until set
    os_username   TEXT UNIQUE,                   -- NULL = unmapped (desktop-style)
    os_uid        INTEGER,
    os_gid        INTEGER,
    home_dir      TEXT,
    sorcery_id    TEXT,                          -- linked license account (future)
    firebase_uid  TEXT UNIQUE,                   -- linked Sorcery account (Firebase auth)
    auth_provider TEXT,                          -- firebase sign_in_provider ('anonymous' guests have no Labs doc)
    license_tier  TEXT,
    is_admin      INTEGER NOT NULL DEFAULT 0,    -- deployment super-admin
    is_active     INTEGER NOT NULL DEFAULT 1,
    worker_socket TEXT,
    worker_pid    INTEGER,
    last_seen     TEXT,
    created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS sessions_registry (
    id            TEXT PRIMARY KEY,
    user_id       TEXT NOT NULL REFERENCES os_users(id) ON DELETE CASCADE,
    token_hash    TEXT NOT NULL,
    issued_at     TEXT NOT NULL DEFAULT (datetime('now')),
    expires_at    TEXT NOT NULL,
    revoked       INTEGER NOT NULL DEFAULT 0,
    ip            TEXT,
    user_agent    TEXT,
    device_fp     TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions_registry(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_hash ON sessions_registry(token_hash);

CREATE TABLE IF NOT EXISTS orgs (
    id            TEXT PRIMARY KEY,
    name          TEXT NOT NULL UNIQUE,
    plan          TEXT NOT NULL DEFAULT 'free',
    created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS org_memberships (
    org_id        TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    user_id       TEXT NOT NULL REFERENCES os_users(id) ON DELETE CASCADE,
    role          TEXT NOT NULL DEFAULT 'member'
                  CHECK(role IN ('owner','admin','member')),
    created_at    TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (org_id, user_id)
);

CREATE TABLE IF NOT EXISTS teams (
    id            TEXT PRIMARY KEY,
    org_id        TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    name          TEXT NOT NULL,
    created_at    TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(org_id, name)
);

CREATE TABLE IF NOT EXISTS team_memberships (
    team_id       TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    user_id       TEXT NOT NULL REFERENCES os_users(id) ON DELETE CASCADE,
    created_at    TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (team_id, user_id)
);

-- Team invites — email-keyed pre-authorization grants
-- (problems/multi_user/TEAM_INVITES.md). No token links: the provider-
-- verified email at first sign-in IS the proof. Lifecycle is exactly
-- once: pending → consumed | revoked | expired.
CREATE TABLE IF NOT EXISTS invites (
    id            TEXT PRIMARY KEY,
    email         TEXT NOT NULL,              -- normalized lowercase
    role_preset   TEXT,                       -- org role owner|admin|member
    is_admin      INTEGER NOT NULL DEFAULT 0, -- deployment-admin grant on claim
    org_id        TEXT REFERENCES orgs(id) ON DELETE CASCADE,
    team_ids      TEXT NOT NULL DEFAULT '[]', -- JSON array
    note          TEXT NOT NULL DEFAULT '',
    invited_by    TEXT NOT NULL,
    created_at    TEXT NOT NULL DEFAULT (datetime('now')),
    expires_at    TEXT NOT NULL,
    consumed_at   TEXT,
    consumed_by   TEXT,
    revoked_at    TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_invites_pending_email
    ON invites(email) WHERE consumed_at IS NULL AND revoked_at IS NULL;

-- Policy rules — layered (product < deployment < org), deny-wins
-- (POLICY_ENGINE.md; evaluator is ours, model casbin-inspired)
CREATE TABLE IF NOT EXISTS policy_rules (
    id            TEXT PRIMARY KEY,
    layer         TEXT NOT NULL CHECK(layer IN ('product','deployment','org')),
    org_id        TEXT REFERENCES orgs(id) ON DELETE CASCADE,
    subject       TEXT NOT NULL,                 -- user:<id>|team:<id>|org:<id>|*
    action        TEXT NOT NULL,                 -- 'secret:use','agent:set_mode',…
    resource      TEXT NOT NULL DEFAULT '*',     -- wildcard 'org:*','/data/**'
    effect        TEXT NOT NULL CHECK(effect IN ('allow','deny','ask')),
    condition     TEXT,                          -- JSON predicate (deferred)
    created_by    TEXT NOT NULL,
    created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_policy_lookup ON policy_rules(layer, org_id, action);

-- Secrets: ciphertext ONLY (Fernet, keyed by hub.key) — invariant 9.
-- key_ref is the public identifier; values never leave the runtime.
CREATE TABLE IF NOT EXISTS secrets (
    key_ref       TEXT PRIMARY KEY,              -- 'org:anthropic', 'user:alice/nrdb'
    scope         TEXT NOT NULL CHECK(scope IN ('deployment','org','team','user')),
    scope_id      TEXT,                          -- org/team/user id for scoped refs
    ciphertext    TEXT NOT NULL,
    created_by    TEXT NOT NULL,
    created_at    TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Who may USE a secret (grant != view — nobody views values)
CREATE TABLE IF NOT EXISTS secret_grants (
    key_ref       TEXT NOT NULL REFERENCES secrets(key_ref) ON DELETE CASCADE,
    subject       TEXT NOT NULL,                 -- user:<id>|team:<id>|org:<id>
    granted_by    TEXT NOT NULL,
    created_at    TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (key_ref, subject)
);

-- Append-only, hash-chained audit log (MULTI_USER_OS_ACCOUNTS §audit).
-- Application code has INSERT+SELECT paths only — there is no update or
-- delete function to call.
CREATE TABLE IF NOT EXISTS audit_events (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    seq           INTEGER NOT NULL UNIQUE,
    ts            TEXT NOT NULL DEFAULT (datetime('now')),
    actor_user_id TEXT NOT NULL,
    os_uid        INTEGER,
    os_username   TEXT,
    session_id    TEXT,
    source_ip     TEXT,
    category      TEXT NOT NULL,                 -- auth|file|terminal|workflow|ai|admin|api|secret|policy|org
    action        TEXT NOT NULL,
    resource      TEXT,
    detail        TEXT,                          -- JSON (full detail — institutional log)
    result        TEXT NOT NULL CHECK(result IN ('ok','denied','error')),
    prev_hash     TEXT NOT NULL,
    event_hash    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_actor ON audit_events(actor_user_id, ts);
CREATE INDEX IF NOT EXISTS idx_audit_cat ON audit_events(category, ts);
CREATE INDEX IF NOT EXISTS idx_audit_os ON audit_events(os_uid, ts);

-- Workflow runs — deployment-level (admin sees all), each run is one
-- isolated execution INSTANCE of a flow/runbook file: same source file,
-- many runs, each with its own workdir so concurrent instances of the
-- same flow can't cross-contaminate (MULTI_USER_OS_ACCOUNTS + ORCHESTRATOR).
CREATE TABLE IF NOT EXISTS runs (
    id            TEXT PRIMARY KEY,
    user_id       TEXT NOT NULL REFERENCES os_users(id) ON DELETE CASCADE,
    title         TEXT NOT NULL,
    source        TEXT NOT NULL,                 -- flow/runbook path the run was cast from
    status        TEXT NOT NULL DEFAULT 'queued'
                  CHECK(status IN ('queued','running','done','failed','cancelled')),
    workdir       TEXT,                          -- isolated per-run dir
    os_username   TEXT,                          -- bound account the run executes as
    triggered_by  TEXT NOT NULL,                 -- 'user' | 'schedule' | 'api' | 'agent'
    created_at    TEXT NOT NULL DEFAULT (datetime('now')),
    started_at    TEXT,
    ended_at      TEXT,
    meta          TEXT                           -- JSON: env lock, executor, artifacts…
);
CREATE INDEX IF NOT EXISTS idx_runs_user ON runs(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(status);

-- Append-only run log — replayed into the RunDetail log viewer.
CREATE TABLE IF NOT EXISTS run_events (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id        TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    ts            TEXT NOT NULL DEFAULT (datetime('now')),
    level         TEXT NOT NULL DEFAULT 'info'
                  CHECK(level IN ('info','ok','warn','err')),
    text          TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_run_events ON run_events(run_id, id);

-- License claims cache — Sorcery ID → entitlement (future; offline-verifiable)
CREATE TABLE IF NOT EXISTS license_claims (
    sorcery_id    TEXT PRIMARY KEY,
    tier          TEXT NOT NULL,
    seat_count    INTEGER,
    features      TEXT,
    issued_at     TEXT NOT NULL,
    expires_at    TEXT NOT NULL,
    signature     TEXT NOT NULL
);
"""


class HubStore:
    """Same threading model as the per-user Store: thread-local conns,
    one write lock, WAL. Kept as its own class so the supervisor can own
    it without the worker schema riding along."""

    def __init__(self, data_dir: Path) -> None:
        self.data_dir = data_dir
        data_dir.mkdir(parents=True, exist_ok=True)
        self.db_path = data_dir / "hub.db"
        self._local = threading.local()
        self._write_lock = threading.Lock()
        with self._write_lock:
            self._conn().executescript(SCHEMA)
            self._migrate()
            self._conn().commit()
        # credential material is protected at FILE level (0600). The
        # data ROOT must stay traversable: tier-1 node processes demoted
        # to per-user OS accounts cross it on the way to their workdirs —
        # tightening it to 0700 here broke every run with
        # 'env: cannot change directory … Permission denied'. Privacy
        # between users lives one level down, where it belongs: each
        # users/<id> dir is chowned to that user's bound OS account
        # (userctx.user_dir).
        for p in (self.db_path, Path(f"{self.db_path}-wal"),
                  Path(f"{self.db_path}-shm")):
            if p.exists():
                os.chmod(p, stat.S_IRUSR | stat.S_IWUSR)
        if stat.S_IMODE(self.db_path.parent.stat().st_mode) == stat.S_IRWXU:
            # repair what earlier versions forced — they chmodded the
            # data root itself 0700 on every boot. exact-0700 is our own
            # fingerprint; any other mode is operator intent, untouched.
            os.chmod(self.db_path.parent, 0o755)

    def _migrate(self) -> None:
        """Idempotent column adds for DBs created before the column
        existed (CREATE TABLE IF NOT EXISTS won't add them)."""
        cols = {r[1] for r in self._conn().execute("PRAGMA table_info(os_users)")}
        if "firebase_uid" not in cols:
            self._conn().execute(
                "ALTER TABLE os_users ADD COLUMN firebase_uid TEXT"
            )
            self._conn().execute(
                "CREATE UNIQUE INDEX IF NOT EXISTS idx_users_firebase "
                "ON os_users(firebase_uid)"
            )
        if "auth_provider" not in cols:
            self._conn().execute(
                "ALTER TABLE os_users ADD COLUMN auth_provider TEXT"
            )
        scols = {r[1] for r in self._conn().execute(
            "PRAGMA table_info(sessions_registry)")}
        if "device_fp" not in scols:
            self._conn().execute(
                "ALTER TABLE sessions_registry "
                "ADD COLUMN device_fp TEXT NOT NULL DEFAULT ''"
            )

    def _conn(self) -> sqlite3.Connection:
        conn = getattr(self._local, "conn", None)
        if conn is None:
            conn = sqlite3.connect(self.db_path, timeout=15.0)
            conn.row_factory = sqlite3.Row
            conn.execute("PRAGMA journal_mode=WAL")
            conn.execute("PRAGMA foreign_keys=ON")
            conn.execute("PRAGMA busy_timeout=5000")
            self._local.conn = conn
        return conn

    def read(self, sql: str, params: tuple = ()) -> list[sqlite3.Row]:
        return self._conn().execute(sql, params).fetchall()

    def read_one(self, sql: str, params: tuple = ()) -> sqlite3.Row | None:
        return self._conn().execute(sql, params).fetchone()

    def txn(self, fn):
        """Run fn(conn) under the write lock; commit on success, rollback
        on failure. Without the rollback a failed execute (IntegrityError,
        busy) leaves the implicit transaction open — and in WAL that conn
        keeps the write lock, so every later writer burns its busy_timeout
        and dies 'database is locked'."""
        with self._write_lock:
            conn = self._conn()
            try:
                result = fn(conn)
                conn.commit()
                return result
            except BaseException:
                conn.rollback()
                raise

    def write(self, sql: str, params: tuple = ()) -> None:
        self.txn(lambda c: c.execute(sql, params))

    def write_returning_id(self, sql: str, params: tuple = ()) -> int:
        return self.txn(lambda c: c.execute(sql, params).lastrowid or 0)

    def close_thread_conn(self) -> None:
        conn = getattr(self._local, "conn", None)
        if conn is not None:
            conn.close()
            self._local.conn = None
