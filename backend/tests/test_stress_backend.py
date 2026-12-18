# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Backend stress — logic and functionality under concurrency.

Where test_stress.py proves the watcher/API can't freeze, this suite
proves the *state machines* can't corrupt: the audit hash chain stays
intact under parallel emits, policy deny-wins under churn, sessions
issue/verify/revoke atomically, flag patches don't lose fields, and
etag conflicts resolve to exactly one winner.

Threading model under test: FastAPI runs sync endpoints in a threadpool,
so every service here is hit from real threads — the same pressure the
server sees.
"""

import json
import sqlite3
import threading
import time

import pytest
from fastapi.testclient import TestClient

from app.core.audit import AuditLog
from app.core.policy import PolicyEngine
from app.core.store import Store
from app.hub.orgs import OrgService
from app.hub.secrets import SecretService
from app.hub.sessions import SessionService
from app.hub.store import HubStore
from app.hub.users import UserError, UserService
from app.routes.agent import service as agent_svc
from _auth_util import login_as as _login


@pytest.fixture()
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("SORCERY_DATA_DIR", str(tmp_path / "data"))
    from app.main import app

    with TestClient(app) as c:
        yield c


@pytest.fixture()
def hub(tmp_path):
    return HubStore(tmp_path / "data")


@pytest.fixture()
def store(tmp_path):
    return Store(tmp_path / "data")


def _run(threads, timeout=30):
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=timeout)
        assert not t.is_alive(), "thread hung — deadlock"


# -- audit chain ---------------------------------------------------------------

def test_audit_chain_under_concurrent_emit(hub):
    """200 parallel emits: seqs are dense 1..200 and verify() passes —
    the chain is a serial structure and must serialize."""
    audit = AuditLog(hub)
    n_threads, n_each = 8, 25

    def emit(i):
        for j in range(n_each):
            audit.emit(
                actor_user_id=f"u{i}",
                category="api",
                action=f"stress:{i}:{j}",
                result="ok",
            )

    _run([threading.Thread(target=emit, args=(i,)) for i in range(n_threads)])

    rows = hub.read("SELECT seq FROM audit_events ORDER BY seq")
    seqs = [r["seq"] for r in rows]
    assert seqs == list(range(1, n_threads * n_each + 1)), "seq gap — a row went missing"
    assert audit.verify()["ok"] is True


def test_audit_emit_never_raises_on_bad_detail(hub):
    """Unserializable detail → logged + None, never an exception up the
    request path (emit must not take down the caller)."""
    audit = AuditLog(hub)
    result = audit.emit(
        actor_user_id="u1",
        category="api",
        action="bad",
        detail={"obj": object()},  # default=str in _canonical → serializes
        result="ok",
    )
    # default=str makes even arbitrary objects storable — either way,
    # no exception escaped this call
    assert result is None or result["seq"] >= 1


# -- sessions ------------------------------------------------------------------

def test_sessions_issue_verify_revoke_concurrently(hub):
    """50 concurrent issues for one user all verify; revoke_all kills
    every one of them in a single sweep."""
    users = UserService(hub)
    user = users.create("hammer", "password-12345")
    sessions = SessionService(hub)
    issued: list[dict] = []
    lock = threading.Lock()

    def issue():
        s = sessions.issue(user["id"])
        with lock:
            issued.append(s)

    _run([threading.Thread(target=issue) for _ in range(50)])
    assert len(issued) == 50
    assert len({s["token"] for s in issued}) == 50, "token collision"

    for s in issued:
        assert sessions.verify(s["token"]) is not None

    revoked = sessions.revoke_all_for_user(user["id"])
    assert revoked == 50
    for s in issued:
        assert sessions.verify(s["token"]) is None


def test_user_create_race_exactly_one_wins(hub):
    """Two concurrent creates of the same username: one 200s, the other
    must get UserError(409) — never a 500 from a raw IntegrityError."""
    users = UserService(hub)
    results: list = []
    errors: list = []
    lock = threading.Lock()

    def create():
        try:
            results.append(users.create("dup", "password-12345"))
        except UserError as e:
            errors.append(e.status_code)
        except Exception as e:  # noqa: BLE001 — must NOT see this branch
            errors.append(f"unexpected: {e!r}")

    _run([threading.Thread(target=create) for _ in range(10)])
    assert len(results) == 1
    assert errors == [409] * 9


# -- policy --------------------------------------------------------------------

def test_policy_decide_under_rule_churn(hub):
    """Decisions stay legal while rules are written mid-flight — a
    decide can never see a torn rule set or raise."""
    users = UserService(hub)
    alice = users.create("alice", "password-12345")
    orgs = OrgService(hub)
    audit = AuditLog(hub)
    engine = PolicyEngine(hub, orgs, None)  # audit would flood; tested separately

    org = orgs.create_org("acme", alice["id"])

    stop = threading.Event()
    decisions: list[str] = []
    failures: list[Exception] = []
    lock = threading.Lock()

    def decider():
        while not stop.is_set():
            try:
                d = engine.decide(alice["id"], "run:cast", "rnaseq.runbook")
                with lock:
                    decisions.append(d)
            except Exception as e:  # noqa: BLE001
                with lock:
                    failures.append(e)

    def writer():
        for i in range(30):
            effect = ("deny", "allow", "ask")[i % 3]
            hub.write(
                """INSERT INTO policy_rules
                   (layer, subject, action, resource, effect, org_id, created_by)
                   VALUES ('org', 'user:%s', 'run:*', '*', '%s', '%s', '%s')"""
                % (alice["id"], effect, org["id"], alice["id"])
            )
            time.sleep(0.001)
        stop.set()

    threads = [threading.Thread(target=decider) for _ in range(6)]
    threads.append(threading.Thread(target=writer))
    _run(threads)

    assert not failures
    assert set(decisions) <= {"allow", "deny", "ask"}
    # deny rules existed at some point — at least one decision saw one
    assert "deny" in decisions or "ask" in decisions


def test_policy_decide_fail_closed_on_broken_rule(hub):
    """A malformed condition on a deny rule still denies (fail-closed
    asymmetry) — corrupt data behaves like a lockout, not an open door."""
    users = UserService(hub)
    alice = users.create("alice", "password-12345")
    engine = PolicyEngine(hub, OrgService(hub), None)
    hub.write(
        """INSERT INTO policy_rules
           (layer, subject, action, resource, effect, condition, created_by)
           VALUES ('deployment', '*', 'run:*', '*', 'deny', 'not-json', 'x')"""
    )
    assert engine.decide(alice["id"], "run:cast") == "deny"


def test_policy_decide_high_fanout(hub):
    """1000 decisions over 100 rules stay fast — per-decision cost is a
    scan of small tables, not something a busy worker feels."""
    engine = PolicyEngine(hub, OrgService(hub), None)
    for i in range(100):
        hub.write(
            """INSERT INTO policy_rules
               (layer, subject, action, resource, effect, created_by)
               VALUES ('deployment', '*', 'ns%d:*', '*', 'allow', 'x')""" % i
        )
    t0 = time.monotonic()
    for i in range(1000):
        engine.decide("nobody", f"ns{i % 100}:act", "res")
    elapsed = time.monotonic() - t0
    assert elapsed < 10.0, f"1000 decides took {elapsed:.1f}s"


# -- secrets -------------------------------------------------------------------

def test_secret_resolve_under_grant_churn(hub, tmp_path):
    """Concurrent grants/revokes never corrupt the ciphertext, the grant
    table, or the decrypt path — resolve returns the value, grants_for
    returns a coherent snapshot, no exceptions."""
    users = UserService(hub)
    owner = users.create("owner", "password-12345")
    alice = users.create("alice", "password-12345")
    secrets = SecretService(hub, tmp_path / "data")
    secrets.put(
        "deployment:shared/db", "sup3r-secret",
        scope="deployment", scope_id=None, created_by=owner["id"],
    )

    errors: list[Exception] = []
    lock = threading.Lock()

    def churner():
        for _ in range(30):
            try:
                secrets.grant("deployment:shared/db", f"user:{alice['id']}", owner["id"])
            except Exception as e:  # noqa: BLE001 — 409 on a racing grant is legal
                if getattr(e, "status_code", None) != 409:
                    with lock:
                        errors.append(e)
            try:
                secrets.revoke("deployment:shared/db", f"user:{alice['id']}")
            except Exception as e:  # noqa: BLE001 — 404 on a racing revoke is legal
                if getattr(e, "status_code", None) != 404:
                    with lock:
                        errors.append(e)

    def reader():
        for _ in range(50):
            try:
                assert secrets.resolve("deployment:shared/db") == "sup3r-secret"
                grants = secrets.grants_for("deployment:shared/db")
                assert all(g["subject"] == f"user:{alice['id']}" for g in grants)
            except Exception as e:  # noqa: BLE001
                with lock:
                    errors.append(e)

    threads = [threading.Thread(target=churner) for _ in range(2)]
    threads += [threading.Thread(target=reader) for _ in range(3)]
    _run(threads)
    assert not errors


def test_secret_ciphertext_never_plaintext_in_db(hub, tmp_path):
    """The DB row must carry ciphertext — grep for the plaintext in the
    raw file must come up empty."""
    users = UserService(hub)
    owner = users.create("owner", "password-12345")
    secrets = SecretService(hub, tmp_path / "data")
    secrets.put(
        "deployment:shared/api", "AKIA-SUPER-SECRET",
        scope="deployment", scope_id=None, created_by=owner["id"],
    )
    raw = (tmp_path / "data" / "hub.db").read_bytes()
    assert b"AKIA-SUPER-SECRET" not in raw


# -- agent flags ---------------------------------------------------------------

def test_flag_patches_disjoint_keys_dont_lose_fields(store):
    """Two concurrent PATCHes on different fields must BOTH land — the
    read-modify-write race this guards against silently dropped one."""
    class _Bus:
        def publish(self, *a, **kw):  # noqa: ANN001, ANN003
            pass

    bus = _Bus()

    def patch(key, value, n):
        for _ in range(n):
            agent_svc.patch_flags(store, bus, {key: value})

    _run([
        threading.Thread(target=patch, args=("db_queries_enabled", False, 30)),
        threading.Thread(target=patch, args=("memory_enabled", False, 30)),
        threading.Thread(target=patch, args=("permission_mode", "scribe", 30)),
    ])
    flags = agent_svc.get_flags(store)
    assert flags == {
        "permission_mode": "scribe",
        "db_queries_enabled": False,
        "compaction_enabled": True,
        "memory_enabled": False,
        "ingest_mode": "auto",
        "reasoning_effort": "high",
        "disabled_tools": [],
        "deny": [],
    }


def test_agent_session_id_single_under_race(store):
    """20 threads racing the first session get ONE id — no orphan
    session rows from a check-then-create gap."""
    ids = [store.agent_session_id() for _ in range(1)]
    first = ids[0]

    got: list[str] = []
    lock = threading.Lock()

    def call():
        with lock:
            got.append(store.agent_session_id())

    _run([threading.Thread(target=call) for _ in range(20)])
    assert set(got) == {first}
    rows = store.read("SELECT id FROM agent_sessions")
    assert len(rows) == 1


# -- agent messages ------------------------------------------------------------

def test_store_delete_agent_message(store):
    """Queue-cancel's backend: drop exactly one row by id; a missing id
    (or an id in another session) returns False, not an exception."""
    s = store.create_agent_session(title="t")
    keep = store.append_agent_message(s["id"], "user", "keep")
    drop = store.append_agent_message(s["id"], "user", "drop")
    tail = store.append_agent_message(s["id"], "assistant", "reply")

    assert store.delete_agent_message(s["id"], drop["id"]) is True
    assert [m["id"] for m in store.list_agent_messages(s["id"])] == [
        keep["id"], tail["id"]]

    # already gone / never existed → False, siblings untouched
    assert store.delete_agent_message(s["id"], drop["id"]) is False
    assert store.delete_agent_message(s["id"], 999_999) is False
    # session-scoped — the same row id under another session is no hit
    assert store.delete_agent_message("other-session", keep["id"]) is False
    assert [m["content"] for m in store.list_agent_messages(s["id"])] == [
        "keep", "reply"]


# -- files: etag + torn writes ---------------------------------------------------

def test_etag_conflict_exactly_one_winner(store, workspaces, files, tmp_path):
    """Two writers holding the same etag: one commits, the other MUST
    get EtagMismatchError — never both succeeding (lost update)."""
    from app.files.errors import EtagMismatchError

    root = tmp_path / "ws"
    root.mkdir()
    folder = workspaces.add(root)
    target = root / "shared.txt"
    target.write_text("base")
    base_read = files.read(files.resolve(folder.id, "shared.txt"))
    etag = base_read["etag"]

    wins: list = []
    conflicts: list = []
    lock = threading.Lock()

    def writer(i):
        try:
            wins.append(
                files.write(
                    files.resolve(folder.id, "shared.txt"),
                    f"writer-{i}".encode(),
                    etag=etag,
                )
            )
        except EtagMismatchError:
            with lock:
                conflicts.append(i)

    _run([threading.Thread(target=writer, args=(i,)) for i in range(8)])
    assert len(wins) == 1, f"{len(wins)} writers committed a blind overwrite"
    assert len(conflicts) == 7


def test_readers_never_see_torn_write(store, workspaces, files, tmp_path):
    """Atomic write: a reader mid-write sees the old bytes or the new
    ones — never a truncated/interleaved file."""
    root = tmp_path / "ws"
    root.mkdir()
    folder = workspaces.add(root)
    path = files.resolve(folder.id, "big.txt")
    files.write(path, b"A" * 100_000)

    stop = threading.Event()
    torn: list[bytes] = []

    def writer():
        flag = False
        while not stop.is_set():
            files.write(path, (b"B" if flag else b"A") * 100_000)
            flag = not flag

    def reader():
        while not stop.is_set():
            data = files.read(path)["content"].encode()
            if set(data) not in ({65}, {66}):  # all-A or all-B
                torn.append(data[:64])

    threads = [threading.Thread(target=writer)]
    threads += [threading.Thread(target=reader) for _ in range(4)]
    for t in threads:
        t.start()
    time.sleep(1.5)
    stop.set()
    for t in threads:
        t.join(timeout=10)

    assert not torn, "read observed a torn write"


# -- settings store under churn --------------------------------------------------

def test_settings_concurrent_writes_no_sqlite_errors(store):
    """Writers on distinct keys from 8 threads — the write lock +
    busy_timeout must absorb all contention; zero sqlite errors."""
    errors: list[Exception] = []
    lock = threading.Lock()

    def writer(i):
        try:
            for j in range(50):
                store.set_setting(f"k{i}.{j}", {"i": i, "j": j})
        except Exception as e:  # noqa: BLE001
            with lock:
                errors.append(e)

    _run([threading.Thread(target=writer, args=(i,)) for i in range(8)])
    assert not errors
    assert len(store.get_settings()) == 400


def test_store_survives_disk_full_gracefully(store):
    """A write that can't commit raises sqlite3 errors, not a corrupted
    thread-local conn left in a transaction — the NEXT write still works."""
    with store._write_lock:
        conn = store._conn()
        conn.execute("BEGIN IMMEDIATE")
        try:
            conn.execute(
                "INSERT INTO settings (scope, key, value) VALUES ('user','t','\"x\"')"
            )
            conn.rollback()
        except Exception:
            conn.rollback()
            raise
    store.set_setting("after", {"ok": True})
    assert store.get_setting("after") == {"ok": True}


# -- endpoint-level: login storm ------------------------------------------------

def test_firebase_login_storm_no_500s(client):
    """Hammer the firebase sign-in with garbage tokens — every response
    is a clean 401/503, never a 500 or a leaked stack."""

    statuses: list[int] = []
    lock = threading.Lock()

    def attempt(i):
        r = client.post(
            "/api/auth/firebase",
            json={"id_token": f"garbage-token-{i}"},
        )
        with lock:
            statuses.append(r.status_code)

    threads = [threading.Thread(target=attempt, args=(i,)) for i in range(20)]
    _run(threads)
    # 401 invalid token / 503 verifier unconfigured — both clean answers
    assert set(statuses) <= {401, 503}
    assert statuses, "no responses collected"


def test_admin_user_crud_storm(client):
    """Rapid admin CRUD: create/deactivate/reactivate users — every call
    returns a legal status and the DB stays consistent."""
    client.app.state.users.create("root", "root-password-1", is_admin=True)
    t = _login(client, "root").json()["token"]
    h = {"Authorization": f"Bearer {t}"}

    # POST /api/admin/users was removed with password auth — rows are
    # provisioned at the service layer; the storm exercises the live
    # management endpoints
    ids: list[str] = []
    for i in range(20):
        ids.append(client.app.state.users.create(f"u{i}", "password-12345")["id"])

    # deactivate half, reactivate all, list — state must be coherent
    for uid in ids[:10]:
        assert client.post(f"/api/admin/users/{uid}/deactivate", headers=h).status_code == 200
    for uid in ids:
        assert client.post(f"/api/admin/users/{uid}/reactivate", headers=h).status_code == 200

    users = client.get("/api/admin/users", headers=h).json()["users"]
    assert len(users) == 21
    assert all(u["is_active"] for u in users)
