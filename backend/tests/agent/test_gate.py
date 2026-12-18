# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Permission gate — the mode ladder over op classes, grants, and the
catalog's per-operation classes for db_query."""

from app.agent.gate import call_class, decide, grant


class TestClasses:
    def test_read_mutate_destructive(self):
        assert call_class("file_op", {"action": "read"}) == "read"
        assert call_class("file_op", {"action": "write"}) == "mutate"
        assert call_class("file_op", {"action": "delete"}) == "destructive"
        assert call_class("terminal_op", {"action": "kill"}) == "destructive"
        assert call_class("canvas_apply", {}) == "mutate"
        assert call_class("canvas_read", {}) == "read"

    def test_db_query_uses_catalog_class(self):
        assert call_class("db_query",
                          {"db": "state", "operation": "set"}) == "mutate"
        assert call_class("db_query",
                          {"db": "nodes", "operation": "search"}) == "read"
        assert call_class("db_query",
                          {"db": "bogus", "operation": "x"}) == "unknown"


class TestModes:
    def test_apprentice_asks_everything(self):
        flags = {"permission_mode": "apprentice"}
        assert decide(flags, "file_op", {"action": "read"}).decision == "ask"
        assert decide(flags, "file_op", {"action": "ls"}).decision == "ask"

    def test_scribe_denies_mutations_allows_reads(self):
        flags = {"permission_mode": "scribe"}
        assert decide(flags, "file_op", {"action": "read"}).decision == "allow"
        assert decide(flags, "file_op", {"action": "write"}).decision == "deny"
        assert decide(flags, "canvas_apply", {"ops": []}).decision == "deny"
        assert decide(flags, "runbook_op", {"action": "status"}).decision == "allow"
        assert decide(flags, "runbook_op", {"action": "cast"}).decision == "deny"

    def test_adept_free_reads_asks_mutations(self):
        flags = {"permission_mode": "adept"}
        assert decide(flags, "file_op", {"action": "read"}).decision == "allow"
        assert decide(flags, "file_op", {"action": "write"}).decision == "ask"
        assert decide(flags, "terminal_op", {"action": "list"}).decision == "allow"
        assert decide(flags, "runbook_op", {"action": "cast"}).decision == "ask"

    def test_archmage_allows_all(self):
        flags = {"permission_mode": "archmage"}
        assert decide(flags, "file_op", {"action": "delete"}).decision == "allow"
        assert decide(flags, "terminal_op", {"action": "kill"}).decision == "allow"

    def test_archmage_never_asks_the_human(self):
        """ask_user under archmage would hang the turn on input no one
        is watching — deny with a steer so the model self-decides."""
        r = decide({"permission_mode": "archmage"}, "ask_user",
                   {"question": "which file?"})
        assert r.decision == "deny"
        assert "autonomous" in r.reason

    def test_ask_user_flows_in_supervised_modes(self):
        """read-class under adept/scribe = the question reaches the
        UI and the turn waits; apprentice wraps it in a permission
        ask like every other call."""
        q = {"question": "which file?"}
        assert decide({"permission_mode": "adept"},
                      "ask_user", q).decision == "allow"
        assert decide({"permission_mode": "scribe"},
                      "ask_user", q).decision == "allow"
        assert decide({"permission_mode": "apprentice"},
                      "ask_user", q).decision == "ask"

    def test_unknown_class_asks(self):
        """invariant 6 — undeclared = ASK, never allow, never deny."""
        assert decide({"permission_mode": "adept"},
                      "db_query", {"db": "nope"}).decision == "ask"
        assert decide({"permission_mode": "scribe"},
                      "db_query", {"db": "nope"}).decision == "deny"
        assert decide({"permission_mode": "archmage"},
                      "db_query", {"db": "nope"}).decision == "allow"

    def test_string_payload_does_not_crash(self):
        """models sometimes send payload as a bare string — patterns
        degrade to the top-level args, never AttributeError."""
        r = decide({"permission_mode": "adept"}, "notebook_op",
                   {"action": "append", "path": "w.nbk",
                    "payload": "a story"})
        assert r.decision == "ask"
        assert r.patterns == ["w.nbk"]


class TestGrants:
    def test_always_grant_short_circuits_adept(self, store):
        flags = {"permission_mode": "adept"}
        r = decide(flags, "file_op", {"action": "write", "path": "a.csv"})
        assert r.decision == "ask"
        # grant the pattern an 'always' would set
        grant(flags, store, r.permission, "a.csv")
        merged = {**flags, **store.get_setting("agent.flags")}
        r2 = decide(merged, "file_op", {"action": "write", "path": "a.csv"})
        assert r2.decision == "allow"
        # a different file still asks — the grant is scoped
        r3 = decide(merged, "file_op", {"action": "write", "path": "b.csv"})
        assert r3.decision == "ask"

    def test_wildcard_grant(self, store):
        flags = {"permission_mode": "adept"}
        grant(flags, store, "file_op:write", "data/**")
        merged = {**flags, **store.get_setting("agent.flags")}
        assert decide(merged, "file_op",
                      {"action": "write", "path": "data/x.csv"}).decision == "allow"

    def test_ask_carries_scope(self):
        r = decide({"permission_mode": "adept"}, "file_op",
                   {"action": "write", "path": "out.csv"})
        assert r.decision == "ask"
        assert "out.csv" in r.patterns
        assert r.permission == "file_op:write"

    def test_db_query_always_grant_is_operation_scoped(self, store):
        flags = {"permission_mode": "adept"}
        benign = {"db": "memory", "operation": "remember",
                  "params": {"content": "x"}}
        r = decide(flags, "db_query", benign)
        assert r.decision == "ask"
        assert r.permission == "db_query:memory.remember"
        for pat in r.patterns or ["*"]:
            grant(flags, store, r.permission, pat)
        merged = {**flags, **store.get_setting("agent.flags")}
        # the same catalog operation is covered ...
        assert decide(merged, "db_query", benign).decision == "allow"
        # ... but the old db_query:* collapse must not unlock writes in
        # another database or operation
        for other in (
                {"db": "state", "operation": "set",
                 "params": {"key": "ui.x", "value": 1}},
                {"db": "hub", "operation": "install",
                 "params": {"pack": "evil/pack"}}):
            assert decide(merged, "db_query", other).decision == "ask"

    def test_terminal_always_grant_is_command_scoped(self):
        r = decide({"permission_mode": "adept"}, "terminal_op",
                   {"action": "run", "payload": {"cmd": "ls -la"}})
        assert "ls -la" in (r.patterns or [])
        assert r.permission == "terminal_op:run"


class TestAskRegistry:
    """Asks are scoped to the user whose turn opened them — another
    user can't see, answer, or veto them (the registry itself is
    process-global since turns run in one loop)."""

    def _open(self, owner):
        import asyncio
        from app.agent.gate import AskRegistry
        from app.agent.tools.base import Pending
        reg = AskRegistry()
        p = Pending(kind="question", request_id=f"q-{owner}",
                    future=None, display={}, owner=owner)
        p.future = asyncio.new_event_loop().create_future()
        reg.open(p)
        return reg, p

    def test_pending_filters_by_owner(self):
        reg, _ = self._open("u1")
        reg2, _ = self._open("u2")
        reg._pending.update(reg2._pending)
        assert [a["id"] for a in reg.pending(owner="u1")] == ["q-u1"]
        assert [a["id"] for a in reg.pending(owner="u2")] == ["q-u2"]
        assert len(reg.pending()) == 2          # unscoped sees all

    def test_other_user_cannot_resolve(self):
        reg, p = self._open("u1")
        assert reg.resolve("q-u1", {"approved": True}, owner="u2") is False
        assert not p.future.done()               # not even resolved
        assert "q-u1" in reg._pending
        assert reg.resolve("q-u1", {"approved": True}, owner="u1") is True

    def test_other_user_cannot_reject(self):
        reg, p = self._open("u1")
        assert reg.reject("q-u1", "no", owner="u2") is False
        assert not p.future.done()
        assert reg.reject("q-u1", "no", owner="u1") is True
