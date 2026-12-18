# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Per-user store — owns the one database this worker talks to (Store 2,
STATE_PERSISTENCE.md). Default: ~/.sorcery/db.sqlite; the path is
configurable via config.json / SORCERY_DATA_DIR / PUT /api/storage/data-dir.

Threading: FastAPI runs sync endpoints in a threadpool, so connections
are thread-local (sqlite3 objects can't cross threads) and every write
serializes through one lock. WAL lets readers proceed while a writer
commits.

The schema mirrors problems/schema/: settings/workspace/ui_state/recent
now; runs, node_runs, run_events (append-only), artifacts, search_index,
permission_grants land with the orchestrator.
"""

import getpass
import json
import os
import sqlite3
import stat
import threading
from pathlib import Path
from typing import Any

from .security import new_id

SCHEMA = """
CREATE TABLE IF NOT EXISTS meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
INSERT OR IGNORE INTO meta VALUES ('schema_version', '1');

-- Reopen-state authority: settings the UI/agent write through
-- StateService, scoped so workspace overrides layer on user defaults.
CREATE TABLE IF NOT EXISTS settings (
    scope      TEXT NOT NULL DEFAULT 'user' CHECK (scope IN ('user', 'workspace')),
    key        TEXT NOT NULL,
    value      TEXT NOT NULL,            -- JSON
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (scope, key)
);

-- Local identity until real accounts land. Singleton row (id = 1).
CREATE TABLE IF NOT EXISTS profile (
    id          INTEGER PRIMARY KEY CHECK (id = 1),
    username    TEXT NOT NULL,
    display_name TEXT,
    avatar_seed TEXT,
    avatar_url  TEXT,
    email       TEXT,                          -- synced from the linked Sorcery account
    created_at  TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Open tabs, panel layout, canvas viewport per file.
CREATE TABLE IF NOT EXISTS ui_state (
    scope      TEXT NOT NULL DEFAULT 'user' CHECK (scope IN ('user', 'workspace')),
    key        TEXT NOT NULL,
    value      TEXT NOT NULL,            -- JSON
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (scope, key)
);

-- Recent files/workspaces/runbooks for the open picker.
CREATE TABLE IF NOT EXISTS recent (
    kind      TEXT NOT NULL CHECK (kind IN ('file', 'workspace', 'runbook')),
    path      TEXT NOT NULL,
    opened_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (kind, path)
);

-- Agent chat: sessions outlive windows — the conversation is
-- backend-owned so a closed frontend loses nothing (AGENT_CHAT_COMPONENTS:
-- every streamed thing has a target; replay rebuilds identical UI).
CREATE TABLE IF NOT EXISTS agent_sessions (
    id         TEXT PRIMARY KEY,
    title      TEXT,
    model      TEXT,
    archived   INTEGER NOT NULL DEFAULT 0,   -- closed tab ≠ deleted chat:
                                           -- 1 keeps it in history
    forked_from TEXT,                        -- source session id on
                                           -- clones — history badges it
    routine_id TEXT,                         -- the routine whose runs own
                                           -- this chat — fresh-chat tabs
                                           -- and sub-agent children carry
                                           -- it so the UI can show the
                                           -- agent's avatar/identity
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS agent_messages (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL REFERENCES agent_sessions(id),
    role       TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'tool', 'system')),
    content    TEXT NOT NULL,
    tool_calls TEXT,                     -- JSON array of {id,tool,input,status,output}
    meta       TEXT,                     -- JSON {mode,model,skills[],mentions[]}
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Multi-root workspaces: every registered folder gets its own recursive
-- watcher (files/watcher.py). status flips to 'missing' when the root
-- is deleted out from under us — the row stays so it can resurrect.
CREATE TABLE IF NOT EXISTS workspace_folders (
    id             TEXT PRIMARY KEY,
    path           TEXT NOT NULL UNIQUE,
    name           TEXT,
    added_at       TEXT NOT NULL DEFAULT (datetime('now')),
    last_opened_at TEXT
);

-- Notification center — persisted per user so a notice survives
-- disconnects (the bus is a signal, not a log). Producers pick stable
-- ids ("run:<id>") when a live event should UPDATE one row — e.g. a
-- run's notification flips running → done and carries progress —
-- instead of stacking a row per transition.
CREATE TABLE IF NOT EXISTS notifications (
    id         TEXT PRIMARY KEY,
    kind       TEXT NOT NULL DEFAULT 'info',    -- run | agent | system | pkg | file
    title      TEXT NOT NULL,
    body       TEXT,
    status     TEXT NOT NULL DEFAULT 'info',    -- running|done|failed|cancelled|info
    progress   REAL,                            -- 0..1 while running, else NULL
    data       TEXT,                            -- JSON deep-link payload
    read_at    TEXT,                            -- NULL = unread
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_notifications_created
    ON notifications(created_at);

-- routines: user-declared agents with a trigger (schedule | watch |
-- mention | manual). The declarative spec lives on the routine row;
-- every fire lands a run row keyed by (routine_id, fire_key) so a
-- replayed event can never double-fire. Versions snapshot the spec on
-- every write so a bad edit restores cleanly.
CREATE TABLE IF NOT EXISTS agent_routines (
    id                  TEXT PRIMARY KEY,           -- rt-<hex>
    name                TEXT NOT NULL,
    description         TEXT NOT NULL DEFAULT '',
    instructions        TEXT NOT NULL,
    enabled             INTEGER NOT NULL DEFAULT 1,
    mode                TEXT NOT NULL DEFAULT 'hitl', -- hitl | auto
    model               TEXT NOT NULL DEFAULT '',   -- '' = chat default
    trigger_kind        TEXT NOT NULL DEFAULT 'manual',
    trigger_detail      TEXT NOT NULL DEFAULT '{}', -- JSON (schedule spec / watch path)
    hooks               TEXT NOT NULL DEFAULT '[]', -- JSON [{kind, condition}]
    cooldown_s          REAL NOT NULL DEFAULT 60,
    write_zone          TEXT NOT NULL DEFAULT '[]', -- JSON [abs path]
    max_fires_per_hour  INTEGER NOT NULL DEFAULT 0, -- 0 = server floor
    context             TEXT NOT NULL DEFAULT '[]', -- JSON [path] readable context
    fail_streak         INTEGER NOT NULL DEFAULT 0,
    next_run_at         REAL,                       -- epoch; schedule triggers only
    last_run_at         REAL,
    chat_session_id     TEXT,                       -- the routine's visible
                                                    -- chat tab; runs append
                                                    -- their turns there so
                                                    -- output lands in chat
    fresh_chat          INTEGER NOT NULL DEFAULT 0, -- 1 = every run gets its
                                                    -- own new chat session
                                                    -- instead of appending
                                                    -- to chat_session_id
    avatar_seed         TEXT NOT NULL DEFAULT '',   -- seeds the agent
                                                    -- avatar; stored at
                                                    -- create so renames
                                                    -- keep the same face
    personality         TEXT NOT NULL DEFAULT '',   -- free-text tone/role
                                                    -- injected into every
                                                    -- run's prompt
    created_at          TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at          TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_routines_next_run
    ON agent_routines(next_run_at) WHERE enabled = 1;

CREATE TABLE IF NOT EXISTS agent_routine_versions (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    routine_id  TEXT NOT NULL REFERENCES agent_routines(id) ON DELETE CASCADE,
    version     INTEGER NOT NULL,
    spec        TEXT NOT NULL,                      -- JSON routine snapshot
    created_at  TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(routine_id, version)
);

CREATE TABLE IF NOT EXISTS agent_routine_runs (
    id               TEXT PRIMARY KEY,              -- rr-<hex>
    routine_id       TEXT NOT NULL REFERENCES agent_routines(id) ON DELETE CASCADE,
    session_id       TEXT,                          -- archived agent session
    status           TEXT NOT NULL,                 -- queued|running|awaiting_approval|
                                                    -- completed|failed|cancelled|
                                                    -- interrupted|overlap_skipped|
                                                    -- deduped|skipped
    fired_by         TEXT NOT NULL,                 -- schedule|watch|file_created|
                                                    -- run_finished|chat_mention|
                                                    -- mention_requeue|manual|
                                                    -- boot_catchup|reconcile
    fire_key         TEXT NOT NULL,
    trigger_payload  TEXT NOT NULL DEFAULT '{}',    -- JSON
    depth            INTEGER NOT NULL DEFAULT 0,
    attempts         INTEGER NOT NULL DEFAULT 0,
    result           TEXT,
    error            TEXT,
    started_at       REAL,
    finished_at      REAL,
    created_at       REAL NOT NULL,
    UNIQUE(routine_id, fire_key)
);
CREATE INDEX IF NOT EXISTS idx_routine_runs_routine
    ON agent_routine_runs(routine_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_routine_runs_status
    ON agent_routine_runs(status) WHERE status IN ('queued', 'running',
                                                   'awaiting_approval');

CREATE TABLE IF NOT EXISTS agent_routine_approvals (
    id          TEXT PRIMARY KEY,                   -- ra-<hex>
    run_id      TEXT NOT NULL REFERENCES agent_routine_runs(id) ON DELETE CASCADE,
    routine_id  TEXT NOT NULL REFERENCES agent_routines(id) ON DELETE CASCADE,
    tool        TEXT NOT NULL,
    params      TEXT NOT NULL DEFAULT '{}',         -- canonical JSON
    status      TEXT NOT NULL DEFAULT 'pending',    -- pending|approved|rejected|expired
    single_use  INTEGER NOT NULL DEFAULT 1,
    created_at  REAL NOT NULL,
    resolved_at REAL
);
CREATE INDEX IF NOT EXISTS idx_routine_approvals_pending
    ON agent_routine_approvals(routine_id, status);

-- reconcile-scan watermark for watch triggers + file_created hooks:
-- last observed stat per watched path. pending_until defers fires
-- while a file is still being written (settle_s).
CREATE TABLE IF NOT EXISTS agent_routine_seen (
    path          TEXT PRIMARY KEY,
    mtime         REAL NOT NULL,
    size          INTEGER NOT NULL,
    pending_until REAL
);
"""


class Store:
    def __init__(self, data_dir: Path) -> None:
        self.data_dir = data_dir
        data_dir.mkdir(parents=True, exist_ok=True)
        self.db_path = data_dir / "db.sqlite"
        self._local = threading.local()
        self._write_lock = threading.Lock()
        self._sync = "FULL"
        self._migrate()
        # session/chat rows are protected at FILE level like hub.db —
        # and the -wal/-shm siblings too: sqlite creates them under the
        # process umask (0644) and they carry the same pages.
        for p in (self.db_path, Path(f"{self.db_path}-wal"),
                  Path(f"{self.db_path}-shm")):
            if p.exists():
                os.chmod(p, stat.S_IRUSR | stat.S_IWUSR)

    def set_synchronous(self, level: str) -> None:
        """'normal'|'full'|'off' — applied to every connection this
        Store makes, present and future. WAL + NORMAL stays consistent
        (a process crash can't corrupt); it only trades last-seconds
        durability on an OS crash for one less fsync per commit."""
        level = level.upper()
        if level not in ("NORMAL", "FULL", "OFF"):
            raise ValueError(f"synchronous must be NORMAL|FULL|OFF, got {level!r}")
        self._sync = level

    def _conn(self) -> sqlite3.Connection:
        conn = getattr(self._local, "conn", None)
        if conn is None:
            conn = sqlite3.connect(self.db_path, timeout=15.0)
            conn.row_factory = sqlite3.Row
            conn.execute("PRAGMA journal_mode=WAL")
            conn.execute("PRAGMA foreign_keys=ON")
            conn.execute("PRAGMA busy_timeout=5000")
            self._local.conn = conn
            self._local.sync = "FULL"
        # connections are per-thread, so a level set after a thread's
        # connection exists is picked up lazily here (idle threadpool
        # workers would otherwise stay on FULL forever)
        if self._local.sync != self._sync:
            conn.execute(f"PRAGMA synchronous={self._sync}")
            self._local.sync = self._sync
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

    def close_thread_conn(self) -> None:
        conn = getattr(self._local, "conn", None)
        if conn is not None:
            conn.close()
            self._local.conn = None

    # -- settings -----------------------------------------------------------

    def get_settings(self, scope: str = "user") -> dict[str, Any]:
        rows = self.read("SELECT key, value FROM settings WHERE scope = ?", (scope,))
        return {r["key"]: json.loads(r["value"]) for r in rows}

    def get_setting(self, key: str, scope: str = "user") -> Any:
        row = self.read_one(
            "SELECT value FROM settings WHERE scope = ? AND key = ?", (scope, key)
        )
        return json.loads(row["value"]) if row else None

    def set_setting(self, key: str, value: Any, scope: str = "user") -> None:
        self.write(
            """INSERT INTO settings (scope, key, value, updated_at)
               VALUES (?, ?, ?, datetime('now'))
               ON CONFLICT (scope, key) DO UPDATE SET
                   value = excluded.value, updated_at = excluded.updated_at""",
            (scope, key, json.dumps(value)),
        )

    def delete_setting(self, key: str, scope: str = "user") -> bool:
        def del_(conn):
            cur = conn.execute(
                "DELETE FROM settings WHERE scope = ? AND key = ?", (scope, key)
            )
            return cur.rowcount > 0

        return self.txn(del_)

    def update_setting_json(self, key: str, fn, scope: str = "user") -> Any:
        """Read-modify-write a JSON setting atomically under the write
        lock. `fn(current) -> new` — current is the decoded value or None.
        Concurrent callers serialize, so merge-style patches can't lose
        each other's fields (the naive get/set pair could)."""
        def upd(conn):
            row = conn.execute(
                "SELECT value FROM settings WHERE scope = ? AND key = ?",
                (scope, key),
            ).fetchone()
            new_value = fn(json.loads(row["value"]) if row else None)
            conn.execute(
                """INSERT INTO settings (scope, key, value, updated_at)
                   VALUES (?, ?, ?, datetime('now'))
                   ON CONFLICT (scope, key) DO UPDATE SET
                       value = excluded.value, updated_at = excluded.updated_at""",
                (scope, key, json.dumps(new_value)),
            )
            return new_value

        return self.txn(upd)

    # -- profile ------------------------------------------------------------

    def get_profile(self, username: str | None = None) -> dict[str, Any]:
        row = self.read_one("SELECT * FROM profile WHERE id = 1")
        if row is None:
            # caller passes the app username; getpass would put the
            # BACKEND's os user (e.g. 'root') into every per-user db
            self.write(
                "INSERT OR IGNORE INTO profile (id, username) VALUES (1, ?)",
                (username or getpass.getuser(),),
            )
            row = self.read_one("SELECT * FROM profile WHERE id = 1")
        return dict(row)

    def update_profile(
        self,
        display_name: str | None,
        avatar_seed: str | None,
        username: str | None = None,
        avatar_url: str | None = None,
        email: str | None = None,
        name_auto: str | None = None,
    ) -> dict[str, Any]:
        self.get_profile(username=username)
        self.write(
            """UPDATE profile SET
                   display_name = COALESCE(?, display_name),
                   avatar_seed  = COALESCE(?, avatar_seed),
                   avatar_url   = COALESCE(?, avatar_url),
                   email        = COALESCE(?, email),
                   name_auto    = COALESCE(?, name_auto),
                   updated_at   = datetime('now')
               WHERE id = 1""",
            (display_name, avatar_seed, avatar_url, email, name_auto),
        )
        return self.get_profile()

    # -- agent --------------------------------------------------------------

    def agent_session_id(self) -> str:
        import uuid

        # atomic check-or-create — two concurrent first calls can't race
        # a second session row into existence
        def ensure(current: Any) -> str:
            if isinstance(current, str):
                return current
            sid = uuid.uuid4().hex
            self._conn().execute(
                "INSERT INTO agent_sessions (id) VALUES (?)", (sid,)
            )
            return sid

        return self.update_setting_json("agent.session_id", ensure)

    def list_agent_sessions(self) -> list[dict[str, Any]]:
        """Every chat session with a message count + last activity — the
        frontend renders tabs from this, so a missing message count can't
        silently hide a session that has history."""
        rows = self.read(
            """SELECT s.*, COUNT(m.id) AS message_count,
                      MAX(m.created_at) AS last_activity
               FROM agent_sessions s
               LEFT JOIN agent_messages m ON m.session_id = s.id
               GROUP BY s.id
               ORDER BY s.created_at"""
        )
        return [dict(r) for r in rows]

    def create_agent_session(
        self, title: str | None = None, model: str | None = None,
        routine_id: str | None = None,
    ) -> dict[str, Any]:
        import uuid

        sid = uuid.uuid4().hex
        self.write(
            "INSERT INTO agent_sessions (id, title, model, routine_id)"
            " VALUES (?, ?, ?, ?)",
            (sid, title, model, routine_id),
        )
        return dict(
            self.read_one("SELECT * FROM agent_sessions WHERE id = ?", (sid,))
        )

    def get_agent_session(self, session_id: str) -> dict[str, Any] | None:
        row = self.read_one(
            "SELECT * FROM agent_sessions WHERE id = ?", (session_id,)
        )
        return dict(row) if row else None

    def patch_agent_session(
        self,
        session_id: str,
        title: str | None = None,
        model: str | None = None,
        archived: bool | None = None,
    ) -> dict[str, Any] | None:
        """None-prop semantics: a field stays untouched when omitted.
        Returns the updated row, or None when the session doesn't exist."""
        sets, params = [], []
        if title is not None:
            sets.append("title = ?")
            params.append(title)
        if model is not None:
            sets.append("model = ?")
            params.append(model)
        if archived is not None:
            sets.append("archived = ?")
            params.append(1 if archived else 0)
        if not sets:
            return self.get_agent_session(session_id)
        params.append(session_id)

        def apply(conn):
            cur = conn.execute(
                f"UPDATE agent_sessions SET {', '.join(sets)} WHERE id = ?",
                params,
            )
            if cur.rowcount == 0:
                return None
            row = conn.execute(
                "SELECT * FROM agent_sessions WHERE id = ?", (session_id,)
            ).fetchone()
            return dict(row) if row else None

        return self.txn(apply)

    def fork_agent_session(
            self, session_id: str, until: int | None = None
    ) -> dict[str, Any] | None:
        """Clone a session AND its messages into a fresh id — one txn so
        a crash can't leave a half-copied chat. The copy keeps the same
        title (the tab strip distinguishes by position, not name) and
        model; every message row is re-inserted under the new session
        preserving role/content/tool_calls/meta order. `until` caps the
        copy at that message id — a mid-chat fork branches instead of
        duplicating."""
        import uuid

        src = self.get_agent_session(session_id)
        if src is None:
            return None
        sid = uuid.uuid4().hex

        def clone(conn):
            conn.execute(
                """INSERT INTO agent_sessions (id, title, model, forked_from)
                   VALUES (?, ?, ?, ?)""",
                (sid, src.get("title"), src.get("model"), session_id),
            )
            if until is None:
                conn.execute(
                    """INSERT INTO agent_messages
                           (session_id, role, content, tool_calls, meta)
                       SELECT ?, role, content, tool_calls, meta
                       FROM agent_messages WHERE session_id = ?
                       ORDER BY id""",
                    (sid, session_id),
                )
            else:
                conn.execute(
                    """INSERT INTO agent_messages
                           (session_id, role, content, tool_calls, meta)
                       SELECT ?, role, content, tool_calls, meta
                       FROM agent_messages
                       WHERE session_id = ? AND id <= ? ORDER BY id""",
                    (sid, session_id, until),
                )

        self.txn(clone)
        return self.get_agent_session(sid)

    def delete_agent_session(self, session_id: str) -> bool:
        def del_(conn):
            conn.execute(
                "DELETE FROM agent_messages WHERE session_id = ?", (session_id,)
            )
            cur = conn.execute(
                "DELETE FROM agent_sessions WHERE id = ?", (session_id,)
            )
            return cur.rowcount > 0

        return self.txn(del_)

    def append_agent_message(
        self,
        session_id: str,
        role: str,
        content: str,
        tool_calls: list[dict[str, Any]] | None = None,
        meta: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        self.write(
            """INSERT INTO agent_messages (session_id, role, content, tool_calls, meta)
               VALUES (?, ?, ?, ?, ?)""",
            (
                session_id,
                role,
                content,
                json.dumps(tool_calls) if tool_calls else None,
                json.dumps(meta) if meta else None,
            ),
        )
        row = self.read_one(
            "SELECT * FROM agent_messages WHERE id = last_insert_rowid()"
        )
        return _decode_message(dict(row))

    def patch_agent_message_meta(
            self, message_id: int, patch: dict[str, Any]) -> None:
        """Merge keys into a message row's meta — the loop stamps
        started_at on queued steers without rewriting the row."""
        row = self.read_one(
            "SELECT meta FROM agent_messages WHERE id = ?", (message_id,))
        if row is None:
            return
        meta = json.loads(row["meta"]) if row["meta"] else {}
        meta.update(patch)
        self.write("UPDATE agent_messages SET meta = ? WHERE id = ?",
                   (json.dumps(meta), message_id))

    def list_agent_messages(self, session_id: str) -> list[dict[str, Any]]:
        rows = self.read(
            "SELECT * FROM agent_messages WHERE session_id = ? ORDER BY id",
            (session_id,),
        )
        return [_decode_message(dict(r)) for r in rows]

    def delete_agent_message(self, session_id: str,
                             message_id: int) -> bool:
        """Drop one row — the queue-cancel path deletes a user message
        the model hasn't seen yet so it is never answered."""
        def del_(conn):
            cur = conn.execute(
                "DELETE FROM agent_messages WHERE session_id = ? AND id = ?",
                (session_id, message_id),
            )
            return cur.rowcount > 0
        return self.txn(del_)

    # -- workspace folders ----------------------------------------------------

    def list_workspace_folders(self) -> list[dict[str, Any]]:
        rows = self.read("SELECT * FROM workspace_folders ORDER BY added_at")
        return [dict(r) for r in rows]

    def add_workspace_folder(self, folder_id: str, path: str, name: str | None = None) -> dict[str, Any]:
        self.write(
            """INSERT INTO workspace_folders (id, path, name, last_opened_at)
               VALUES (?, ?, ?, datetime('now'))
               ON CONFLICT (path) DO UPDATE SET last_opened_at = datetime('now')""",
            (folder_id, path, name),
        )
        row = self.read_one("SELECT * FROM workspace_folders WHERE path = ?", (path,))
        return dict(row)

    def remove_workspace_folder(self, folder_id: str) -> bool:
        def del_(conn):
            cur = conn.execute(
                "DELETE FROM workspace_folders WHERE id = ?", (folder_id,)
            )
            return cur.rowcount > 0

        return self.txn(del_)

    # -- notifications -----------------------------------------------------

    def _decode_notification(self, row: sqlite3.Row | None) -> dict[str, Any] | None:
        if row is None:
            return None
        d = dict(row)
        if d.get("data"):
            try:
                d["data"] = json.loads(d["data"])
            except (TypeError, ValueError):
                pass
        return d

    def add_notification(
        self,
        kind: str,
        title: str,
        *,
        nid: str | None = None,
        body: str | None = None,
        status: str = "info",
        progress: float | None = None,
        data: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Insert a notification. `nid` lets a producer pick a stable id
        ("run:<id>") so later updates land on the same row instead of
        stacking one per state change. A row already in a terminal
        status (done/failed/cancelled/completed) is frozen — a stale
        producer can't regress a finished card back to 'running'.
        Upsert (not REPLACE) also keeps created_at/read_at across the
        status ticks."""
        nid = nid or f"ntf_{new_id()[:12]}"
        self.write(
            """INSERT INTO notifications
                 (id, kind, title, body, status, progress, data)
               VALUES (?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(id) DO UPDATE SET
                 kind=excluded.kind, title=excluded.title,
                 body=excluded.body, status=excluded.status,
                 progress=excluded.progress, data=excluded.data,
                 updated_at=datetime('now')
               WHERE notifications.status NOT IN
                     ('done','failed','cancelled','completed')""",
            (nid, kind, title, body, status, progress,
             json.dumps(data) if data is not None else None),
        )
        return self._decode_notification(  # type: ignore[return-value]
            self.read_one("SELECT * FROM notifications WHERE id=?", (nid,)))

    def update_notification(self, nid: str, **fields: Any) -> dict[str, Any] | None:
        """Patch title/body/status/progress/data/read_at; absent kwargs
        are left alone, None clears the column. Bumps updated_at."""
        allowed = ("title", "body", "status", "progress", "data", "read_at")
        sets, params = ["updated_at=datetime('now')"], []
        for k in allowed:
            if k not in fields:
                continue
            v = fields[k]
            if k == "status":
                # terminal is absorbing — freeze the column but still
                # apply the rest of the patch (read_at etc.)
                sets.append(
                    "status=CASE WHEN status IN"
                    " ('done','failed','cancelled','completed')"
                    " THEN status ELSE ? END")
            else:
                sets.append(f"{k}=?")
            params.append(json.dumps(v) if k == "data" and v is not None else v)
        if len(sets) == 1:
            return self.get_notification(nid)
        params.append(nid)
        self.write(
            f"UPDATE notifications SET {', '.join(sets)} WHERE id=?",
            tuple(params),
        )
        return self.get_notification(nid)

    def get_notification(self, nid: str) -> dict[str, Any] | None:
        return self._decode_notification(
            self.read_one("SELECT * FROM notifications WHERE id=?", (nid,)))

    def list_notifications(self, limit: int = 200) -> list[dict[str, Any]]:
        return [self._decode_notification(r)  # type: ignore[misc]
                for r in self.read(
                    "SELECT * FROM notifications "
                    "ORDER BY created_at DESC, id DESC LIMIT ?", (limit,))]

    def unread_count(self) -> int:
        row = self.read_one(
            "SELECT COUNT(*) AS n FROM notifications WHERE read_at IS NULL")
        return int(row["n"]) if row else 0

    def mark_notification_read(self, nid: str) -> bool:
        def upd(conn) -> bool:
            cur = conn.execute(
                "UPDATE notifications SET read_at=datetime('now') "
                "WHERE id=? AND read_at IS NULL", (nid,))
            return cur.rowcount > 0
        return bool(self.txn(upd))

    def mark_all_notifications_read(self) -> int:
        def upd(conn) -> int:
            cur = conn.execute(
                "UPDATE notifications SET read_at=datetime('now') "
                "WHERE read_at IS NULL")
            return cur.rowcount
        return int(self.txn(upd))

    def delete_notification(self, nid: str) -> bool:
        def del_(conn) -> bool:
            cur = conn.execute("DELETE FROM notifications WHERE id=?", (nid,))
            return cur.rowcount > 0
        return bool(self.txn(del_))

    def clear_notifications(self) -> int:
        def del_(conn) -> int:
            cur = conn.execute("DELETE FROM notifications")
            return cur.rowcount
        return int(self.txn(del_))

    def _migrate(self) -> None:
        with self._write_lock:
            self._conn().executescript(SCHEMA)
            msg_cols = {
                r["name"]
                for r in self._conn().execute("PRAGMA table_info(agent_messages)")
            }
            for col in ("tool_calls", "meta"):
                if col not in msg_cols:
                    self._conn().execute(
                        f"ALTER TABLE agent_messages ADD COLUMN {col} TEXT"
                    )
            sess_cols = {
                r["name"]
                for r in self._conn().execute("PRAGMA table_info(agent_sessions)")
            }
            for col, ddl in (
                ("title", "TEXT"),
                ("model", "TEXT"),
                ("archived", "INTEGER NOT NULL DEFAULT 0"),
                ("forked_from", "TEXT"),
                ("routine_id", "TEXT"),
            ):
                if col not in sess_cols:
                    self._conn().execute(
                        f"ALTER TABLE agent_sessions ADD COLUMN {col} {ddl}"
                    )
            # backfill the link for routine tabs that already exist —
            # their session id is the routine's chat_session_id
            self._conn().execute(
                "UPDATE agent_sessions SET routine_id = ("
                " SELECT id FROM agent_routines"
                " WHERE agent_routines.chat_session_id"
                " = agent_sessions.id)"
                " WHERE routine_id IS NULL")
            routine_cols = {
                r["name"]
                for r in self._conn().execute(
                    "PRAGMA table_info(agent_routines)")
            }
            if "chat_session_id" not in routine_cols:
                self._conn().execute(
                    "ALTER TABLE agent_routines"
                    " ADD COLUMN chat_session_id TEXT"
                )
            if "avatar_seed" not in routine_cols:
                self._conn().execute(
                    "ALTER TABLE agent_routines"
                    " ADD COLUMN avatar_seed TEXT NOT NULL DEFAULT ''"
                )
                # existing agents keep the avatar they already show —
                # the name was the seed before the column existed
                self._conn().execute(
                    "UPDATE agent_routines SET avatar_seed=name"
                    " WHERE avatar_seed=''"
                )
            if "personality" not in routine_cols:
                self._conn().execute(
                    "ALTER TABLE agent_routines"
                    " ADD COLUMN personality TEXT NOT NULL DEFAULT ''"
                )
            if "builtin" not in routine_cols:
                self._conn().execute(
                    "ALTER TABLE agent_routines"
                    " ADD COLUMN builtin INTEGER NOT NULL DEFAULT 0"
                )
            if "fresh_chat" not in routine_cols:
                self._conn().execute(
                    "ALTER TABLE agent_routines"
                    " ADD COLUMN fresh_chat INTEGER NOT NULL DEFAULT 0"
                )
            prof_cols = {
                r["name"]
                for r in self._conn().execute("PRAGMA table_info(profile)")
            }
            for col in ("avatar_url", "email", "name_auto"):
                if col not in prof_cols:
                    self._conn().execute(
                        f"ALTER TABLE profile ADD COLUMN {col} TEXT"
                    )
            # name_auto only exists on rows written after the column landed.
            # Treat pre-existing display names as auto-derived so the
            # canonical Labs name can refresh them once; a user edit after
            # that diverges from the marker and is never clobbered.
            self._conn().execute(
                "UPDATE profile SET name_auto = display_name"
                " WHERE name_auto IS NULL AND display_name IS NOT NULL"
            )
            # full autonomy became the default bot posture after hitl/
            # auto rows already existed in the wild. Flip them exactly
            # once per database, here at open time — before any API
            # path can create a post-upgrade row, so a deliberate hitl/
            # auto pick is never mistaken for a legacy relic. The
            # marker makes it once-ever across process restarts.
            migrated = self._conn().execute(
                "SELECT value FROM settings"
                " WHERE scope='user' AND key='agent.routines_full_migrated'"
            ).fetchone()
            if not migrated:
                self._conn().execute(
                    "UPDATE agent_routines SET mode='full'"
                    " WHERE mode IN ('hitl','auto')")
                self._conn().execute(
                    "INSERT INTO settings (scope, key, value, updated_at)"
                    " VALUES ('user', 'agent.routines_full_migrated',"
                    "         'true', datetime('now'))"
                    " ON CONFLICT (scope, key) DO NOTHING")
            self._conn().commit()


def _decode_message(row: dict[str, Any]) -> dict[str, Any]:
    for col in ("tool_calls", "meta"):
        raw = row.get(col)
        row[col] = json.loads(raw) if raw else None
    return row
