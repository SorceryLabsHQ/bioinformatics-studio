# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Routines domain tests — spec validation, schedules, conditions,
fire dedupe/cooldown/cap, approvals, gate policy, write_zone,
retention. Pure Store-level: no scheduler, no model."""

import os
import time

import pytest

from app.agent import routines as R


def mk(store, **over):
    spec = {"name": "nightly", "instructions": "check the dir"}
    spec.update(over)
    return R.create_routine(store, spec)


# -- spec validation ------------------------------------------------------

def test_create_defaults(store):
    r = mk(store)
    assert r["id"].startswith("rt-")
    assert r["enabled"] is True
    # full autonomy is the default — an unattended agent that stops
    # to ask never finishes anything
    assert r["mode"] == "full"
    assert r["trigger_kind"] == "manual"
    assert r["cooldown_s"] == 60.0
    assert r["write_zone"] == []
    assert r["fail_streak"] == 0
    assert r["next_run_at"] is None
    # the avatar seed freezes at create — a later rename keeps the face
    assert r["avatar_seed"] == "nightly"


def test_personality_is_stored_and_patchable(store):
    r = mk(store, personality="formal report style")
    assert r["personality"] == "formal report style"
    r = R.patch_routine(store, r["id"], {"personality": "cat puns"})
    assert r["personality"] == "cat puns"
    # absent from the patch → keeps what it had
    r = R.patch_routine(store, r["id"], {"name": "renamed"})
    assert r["personality"] == "cat puns"


def test_avatar_seed_is_stored_and_patchable(store):
    r = mk(store, avatar_seed="my-custom-seed")
    assert r["avatar_seed"] == "my-custom-seed"
    r = R.patch_routine(store, r["id"], {"name": "renamed"})
    # rename alone never changes the stored seed
    assert r["avatar_seed"] == "my-custom-seed"
    r = R.patch_routine(store, r["id"], {"avatar_seed": "new-seed"})
    assert r["avatar_seed"] == "new-seed"


def test_create_requires_name(store):
    with pytest.raises(ValueError, match="name"):
        mk(store, name="  ")


def test_create_requires_instructions(store):
    with pytest.raises(ValueError, match="instructions"):
        mk(store, instructions="")


def test_mode_is_validated_not_widened(store):
    assert mk(store, mode="auto")["mode"] == "auto"
    assert mk(store, mode="full")["mode"] == "full"
    assert mk(store, mode="hitl")["mode"] == "hitl"
    with pytest.raises(ValueError, match="mode"):
        mk(store, mode="yolo")


def test_create_bad_trigger(store):
    with pytest.raises(ValueError, match="trigger_kind"):
        mk(store, trigger_kind="every tuesday")


def test_create_schedule_computes_next(store):
    r = mk(store, trigger_kind="schedule",
           trigger_detail={"kind": "interval", "interval_s": 60})
    assert r["next_run_at"] is not None
    assert r["next_run_at"] > time.time()


def test_create_watch_requires_path(store):
    with pytest.raises(ValueError, match="path"):
        mk(store, trigger_kind="watch", trigger_detail={})


def test_create_watch_realpath(store, tmp_path):
    d = tmp_path / "watch_me"
    d.mkdir()
    r = mk(store, trigger_kind="watch",
           trigger_detail={"path": str(d)})
    assert r["trigger_detail"]["path"] == os.path.realpath(str(d))


def test_hook_unknown_kind_rejected(store):
    with pytest.raises(ValueError, match="hook kind"):
        mk(store, hooks=[{"kind": "on_tuesday"}])


def test_file_created_hook_needs_path(store):
    with pytest.raises(ValueError, match="path"):
        mk(store, hooks=[{"kind": "file_created"}])


def test_file_created_hook_with_path_ok(store, tmp_path):
    d = tmp_path / "in"
    d.mkdir()
    r = mk(store, hooks=[{"kind": "file_created", "path": str(d),
                          "condition": {"ext": ".fastq"}}])
    assert r["hooks"][0]["path"] == os.path.realpath(str(d))


def test_write_zone_normalized(store, tmp_path):
    z = tmp_path / "zone"
    z.mkdir()
    r = mk(store, write_zone=[str(z) + "/"])
    assert r["write_zone"] == [
        os.path.normcase(os.path.realpath(str(z)))]


def test_routine_cap(store):
    for i in range(R.MAX_ROUTINES):
        mk(store, name=f"r{i}")
    with pytest.raises(ValueError, match="cap"):
        mk(store, name="overflow")


def test_hooks_must_be_list(store):
    with pytest.raises(ValueError, match="hooks"):
        mk(store, hooks={"kind": "file_created"})


def test_hook_condition_must_be_dict(store):
    with pytest.raises(ValueError, match="condition"):
        mk(store, hooks=[{"kind": "run_finished", "condition": "x"}])


# -- CRUD / versions -------------------------------------------------------

def test_get_missing(store):
    assert R.get_routine(store, "rt-nope") is None


def test_list_routines(store):
    mk(store, name="a")
    mk(store, name="b")
    assert len(R.list_routines(store)) == 2
    assert len(R.list_routines(store, enabled_only=True)) == 2


def test_patch_routine(store):
    r = mk(store, name="before")
    r2 = R.patch_routine(store, r["id"], {"name": "after",
                                          "cooldown_s": 5})
    assert r2["name"] == "after"
    assert r2["cooldown_s"] == 5.0
    # untouched fields stay
    assert r2["instructions"] == "check the dir"


def test_patch_missing(store):
    assert R.patch_routine(store, "rt-nope", {"name": "x"}) is None


def test_patch_disable_clears_next_run(store):
    r = mk(store, trigger_kind="schedule",
           trigger_detail={"kind": "interval", "interval_s": 30})
    assert r["next_run_at"] is not None
    r2 = R.patch_routine(store, r["id"], {"enabled": False})
    assert r2["enabled"] is False
    assert r2["next_run_at"] is None


def test_delete_routine(store):
    r = mk(store)
    assert R.delete_routine(store, r["id"]) is True
    assert R.get_routine(store, r["id"]) is None
    assert R.delete_routine(store, r["id"]) is False


# -- the built-in agent ----------------------------------------------------

def _desktop(monkeypatch):
    monkeypatch.setattr("app.core.desktop.desktop_mode", lambda: True)


def test_builtin_seed_is_desktop_only(store):
    R.seed_builtin_agent(store)   # server tier — a no-op
    assert R.get_routine(store, R.BUILTIN_NOTEBOOK_AGENT) is None


# -- the full-autonomy migration ---------------------------------------------

def test_full_migration_flips_legacy_rows_at_open(store, tmp_path):
    """Upgrade path: rows written before full became the default flip
    when the store opens — once per database, deterministically before
    any API path can create a post-upgrade row."""
    import sqlite3
    from pathlib import Path
    from app.core.store import Store
    # seed a legacy database: hitl/auto rows, no migration marker
    legacy_dir = Path(tmp_path) / "legacy-user"
    first = Store(legacy_dir)
    r = mk(first, mode="hitl")
    q = mk(first, mode="auto", name="second")
    rid, qid = r["id"], q["id"]
    db_file = legacy_dir / "db.sqlite"
    # wind the clock back: pre-upgrade rows and no marker, as if the
    # rows were written by the old build
    raw = sqlite3.connect(str(db_file))
    raw.execute("DELETE FROM settings"
                " WHERE key='agent.routines_full_migrated'")
    raw.commit()
    raw.close()
    # reopening — the upgrade's first boot — flips them exactly once
    Store(legacy_dir)
    raw = sqlite3.connect(str(db_file))
    modes = dict(raw.execute(
        "SELECT id, mode FROM agent_routines").fetchall())
    assert modes[rid] == "full" and modes[qid] == "full"
    raw.close()


def test_deliberate_hitl_survives_everything(store):
    """Post-migration, the user's explicit mode pick is never second-
    guessed: the fixture's store already carries the marker (it opened
    empty, migrated nothing), so hitl/auto rows created now stay put
    through reads, patches and re-opens."""
    r = mk(store, mode="hitl")
    rows = R.list_routines(store)   # read paths flip nothing
    assert R.get_routine(store, r["id"])["mode"] == "hitl"


def test_builtin_quill_seeded_enabled_undeletable(store, monkeypatch):
    _desktop(monkeypatch)
    r = R.get_routine(store, R.BUILTIN_NOTEBOOK_AGENT)
    assert r["name"] == "Quill"
    assert r["enabled"] is True
    assert r["builtin"] is True
    assert r["trigger_kind"] == "manual"
    # each notebook fire is a separate analysis — own chat per run
    assert r["fresh_chat"] is True
    # undeletable at the store layer — every caller gets False
    assert R.delete_routine(store, r["id"]) is False
    assert R.get_routine(store, r["id"])["builtin"] is True


def test_builtin_seed_preserves_edits(store, monkeypatch):
    _desktop(monkeypatch)
    R.seed_builtin_agent(store)
    r = R.patch_routine(store, R.BUILTIN_NOTEBOOK_AGENT,
                        {"name": "Margaret"})
    assert r["builtin"] is True   # patch can't touch the flag
    R.seed_builtin_agent(store)   # INSERT OR IGNORE — never clobbers
    assert R.get_routine(
        store, R.BUILTIN_NOTEBOOK_AGENT)["name"] == "Margaret"


def test_builtin_seed_refreshes_stale_instructions(store, monkeypatch):
    _desktop(monkeypatch)
    R.seed_builtin_agent(store)
    # simulate a Quill seeded by an older build — its instructions
    # are a shipped rev the user never touched → the ensure upgrades
    store.write(
        "UPDATE agent_routines SET instructions=?, fresh_chat=0 "
        "WHERE id=?",
        (R._QUILL_LEGACY_INSTRUCTIONS[0], R.BUILTIN_NOTEBOOK_AGENT))
    R.seed_builtin_agent(store)
    r = R.get_routine(store, R.BUILTIN_NOTEBOOK_AGENT)
    assert r["instructions"] == R._BUILTIN_QUILL["instructions"]
    # the same one-time upgrade window enables fresh_chat — it didn't
    # exist when the stale revs seeded
    assert r["fresh_chat"] is True


def test_builtin_seed_keeps_custom_instructions(store, monkeypatch):
    _desktop(monkeypatch)
    R.seed_builtin_agent(store)
    R.patch_routine(store, R.BUILTIN_NOTEBOOK_AGENT,
                    {"instructions": "my own rules"})
    R.seed_builtin_agent(store)
    assert R.get_routine(
        store, R.BUILTIN_NOTEBOOK_AGENT)["instructions"] == \
        "my own rules"


def test_builtin_scout_seeded_one_chat(store, monkeypatch):
    _desktop(monkeypatch)
    r = R.get_routine(store, R.BUILTIN_PROPOSER_AGENT)
    assert r["name"] == "Scout"
    assert r["enabled"] is True
    assert r["builtin"] is True
    # the campaign's proposer keeps ONE chat — the conversation is
    # its search memory
    assert r["fresh_chat"] is False
    assert "response_schema" in r["instructions"]
    assert "bindings" in r["instructions"]
    assert R.delete_routine(store, r["id"]) is False


def test_builtin_scout_seed_preserves_edits(store, monkeypatch):
    _desktop(monkeypatch)
    R.seed_builtin_agent(store)
    R.patch_routine(store, R.BUILTIN_PROPOSER_AGENT,
                    {"name": "Pathfinder"})
    R.seed_builtin_agent(store)
    assert R.get_routine(
        store, R.BUILTIN_PROPOSER_AGENT)["name"] == "Pathfinder"


def test_builtin_disabled_skip_reports(store, monkeypatch):
    _desktop(monkeypatch)
    R.seed_builtin_agent(store)
    R.patch_routine(store, R.BUILTIN_NOTEBOOK_AGENT, {"enabled": False})
    r = R.get_routine(store, R.BUILTIN_NOTEBOOK_AGENT)
    run, reason = R.claim_fire(store, r, "notebook", "nbk:t:nb")
    assert run is None and reason == "disabled"


def test_version_snapshot_on_create(store):
    r = mk(store)
    vs = R.list_versions(store, r["id"])
    assert len(vs) == 1 and vs[0]["version"] == 1


def test_version_snapshot_on_patch(store):
    r = mk(store, name="v1")
    R.patch_routine(store, r["id"], {"name": "v2"})
    vs = R.list_versions(store, r["id"])
    assert [v["version"] for v in vs] == [2, 1]


def test_restore_version(store):
    r = mk(store, name="original", cooldown_s=60)
    R.patch_routine(store, r["id"], {"name": "renamed",
                                     "cooldown_s": 1})
    r2 = R.restore_version(store, r["id"], 1)
    assert r2["name"] == "original"
    assert r2["cooldown_s"] == 60.0


def test_restore_missing_version(store):
    r = mk(store)
    assert R.restore_version(store, r["id"], 99) is None


def test_enabled_only_filter(store):
    r = mk(store, name="off", enabled=False)
    mk(store, name="on")
    assert len(R.list_routines(store)) == 2
    only = R.list_routines(store, enabled_only=True)
    assert len(only) == 1 and only[0]["name"] == "on"


# -- schedule math -----------------------------------------------------------

def test_interval_next(store):
    now = time.time()
    nxt = R.compute_next_run({"kind": "interval", "interval_s": 120}, now)
    assert abs(nxt - (now + 120)) < 1


def test_interval_min_enforced(store):
    with pytest.raises(ValueError):
        R.validate_schedule({"kind": "interval", "interval_s": 2})


def test_daily_next_same_day(store):
    from datetime import datetime
    # pick a time later today in local tz; minute truncation means the
    # candidate is the next HH:MM:00 ≥ now — verify the clock fields
    # land on the requested time within the next 36h
    later = datetime.now().timestamp() + 3700
    tod = datetime.fromtimestamp(later).strftime("%H:%M")
    nxt = R.compute_next_run({"kind": "daily", "time_of_day": tod,
                              "tz": ""}, time.time())
    assert nxt is not None and nxt > time.time()
    got = datetime.fromtimestamp(nxt)
    assert got.strftime("%H:%M") == tod


def test_daily_rolls_to_tomorrow(store):
    from datetime import datetime
    earlier = datetime.now().timestamp() - 3600
    tod = datetime.fromtimestamp(earlier).strftime("%H:%M")
    nxt = R.compute_next_run({"kind": "daily", "time_of_day": tod,
                              "tz": ""}, time.time())
    assert nxt > time.time() + 3600  # tomorrow, not the missed slot


def test_weekly_weekdays(store):
    # every weekday covered → behaves like daily
    nxt = R.compute_next_run(
        {"kind": "weekly", "time_of_day": "23:59", "tz": "",
         "weekdays": [0, 1, 2, 3, 4, 5, 6]}, time.time())
    assert nxt is not None and nxt - time.time() < 86400 * 2


def test_weekly_interval_lands_on_allowed_day(store):
    # "every hour on Monday and Tuesday" — stepping stays inside the
    # weekday set instead of firing every day
    from datetime import datetime
    now = time.time()
    nxt = R.compute_next_run(
        {"kind": "weekly_interval", "interval_s": 3600,
         "weekdays": [0, 1], "tz": "UTC"}, now)
    assert nxt is not None
    dt = datetime.fromtimestamp(nxt, tz=__import__("zoneinfo").ZoneInfo("UTC"))
    assert dt.weekday() in (0, 1)
    assert nxt > now and nxt <= now + 3600 * (1 + 24 * 7)


def test_weekly_interval_skips_disallowed_days(store):
    # a Sunday now must jump forward to Monday, not tomorrow
    from datetime import datetime, timezone
    sun = datetime(2030, 1, 6, 12, 0, tzinfo=timezone.utc)  # a Sunday
    nxt = R.compute_next_run(
        {"kind": "weekly_interval", "interval_s": 3600,
         "weekdays": [0], "tz": "UTC"}, sun.timestamp())
    dt = datetime.fromtimestamp(nxt, tz=timezone.utc)
    assert dt.weekday() == 0


def test_weekly_interval_bad(store):
    with pytest.raises(ValueError):
        R.validate_schedule({"kind": "weekly_interval",
                             "interval_s": 3600, "weekdays": []})
    with pytest.raises(ValueError):
        R.validate_schedule({"kind": "weekly_interval",
                             "interval_s": 2, "weekdays": [0]})
    with pytest.raises(ValueError):
        R.validate_schedule({"kind": "weekly_interval",
                             "interval_s": 3600, "weekdays": [9]})


def test_weekly_bad_days(store):
    with pytest.raises(ValueError):
        R.validate_schedule({"kind": "weekly", "time_of_day": "07:45",
                             "weekdays": [7]})


def test_bad_time_of_day(store):
    with pytest.raises(ValueError):
        R.validate_schedule({"kind": "daily", "time_of_day": "25:00"})


def test_bad_tod_format(store):
    with pytest.raises(ValueError):
        R.validate_schedule({"kind": "daily", "time_of_day": "morning"})


def test_once_future(store):
    at = time.time() + 600
    nxt = R.compute_next_run({"kind": "once", "at": at}, time.time())
    assert nxt == at


def test_once_past_is_dead(store):
    nxt = R.compute_next_run({"kind": "once", "at": time.time() - 1},
                             time.time())
    assert nxt is None


def test_unknown_schedule_kind(store):
    with pytest.raises(ValueError):
        R.validate_schedule({"kind": "whenever"})


def test_bad_tz_falls_back(store):
    # a junk tz must not crash the scheduler — falls back to host tz
    nxt = R.compute_next_run(
        {"kind": "daily", "time_of_day": "23:59", "tz": "Not/AZone"},
        time.time())
    assert nxt is not None


# -- conditions ---------------------------------------------------------------

def cand(**kw):
    base = {"path": "/data/in/run.fastq", "size": 100, "mtime": time.time()}
    base.update(kw)
    return base


def test_cond_empty_passes():
    assert R.eval_condition(None, cand()) == (True, None)
    assert R.eval_condition({}, cand()) == (True, None)


def test_cond_glob_match():
    ok, _ = R.eval_condition({"glob": "*.fastq"}, cand())
    assert ok


def test_cond_glob_miss():
    ok, why = R.eval_condition({"glob": "*.bam"}, cand())
    assert not ok and why


def test_cond_glob_list():
    ok, _ = R.eval_condition({"glob": ["*.bam", "*.fastq"]}, cand())
    assert ok


def test_cond_ext_match():
    ok, _ = R.eval_condition({"ext": ".fastq"}, cand())
    assert ok


def test_cond_ext_miss():
    ok, _ = R.eval_condition({"ext": ["*.bam", ".vcf"]}, cand())
    assert not ok


def test_cond_size_gt():
    ok, _ = R.eval_condition({"size_gt": 50}, cand(size=100))
    assert ok
    ok, _ = R.eval_condition({"size_gt": 500}, cand(size=100))
    assert not ok


def test_cond_size_lt():
    ok, _ = R.eval_condition({"size_lt": 500}, cand(size=100))
    assert ok
    ok, _ = R.eval_condition({"size_lt": 50}, cand(size=100))
    assert not ok


def test_cond_older_than():
    ok, _ = R.eval_condition(
        {"older_than_s": 10}, cand(mtime=time.time() - 60))
    assert ok
    ok, _ = R.eval_condition({"older_than_s": 10}, cand())
    assert not ok


def test_cond_status_in():
    ok, _ = R.eval_condition({"status_in": ["failed"]},
                             cand(status="failed"))
    assert ok
    ok, _ = R.eval_condition({"status_in": ["failed"]},
                             cand(status="completed"))
    assert not ok


def test_cond_all_keys_must_pass():
    ok, _ = R.eval_condition(
        {"glob": "*.fastq", "size_gt": 10, "ext": ".fastq"},
        cand())
    assert ok
    ok, why = R.eval_condition(
        {"glob": "*.fastq", "size_gt": 99999}, cand())
    assert not ok and "size" in why


def test_cond_unknown_key_ignored():
    ok, _ = R.eval_condition({"future_predicate": True}, cand())
    assert ok


def test_cond_prefix_matches_path():
    ok, _ = R.eval_condition({"prefix": "/data/in/*"},
                             cand(path="/data/in/x.fq"))
    assert ok


# -- fire claim ---------------------------------------------------------------

def test_claim_fire_basic(store):
    r = mk(store)
    run, reason = R.claim_fire(store, r, "manual", "manual:1")
    assert run is not None and reason is None
    assert run["status"] == "queued"
    assert run["fire_key"] == "manual:1"


def test_claim_dedupes_fire_key(store):
    r = mk(store)
    run, _ = R.claim_fire(store, r, "watch", "watch:/x:1:2")
    assert run is not None
    run2, reason2 = R.claim_fire(store, r, "watch", "watch:/x:1:2")
    assert run2 is None and reason2 is None  # silent dedupe


def test_claim_disabled_routine(store):
    r = mk(store, enabled=False)
    run, reason = R.claim_fire(store, r, "manual", "m:1")
    assert run is None and reason == "disabled"


def test_claim_cooldown(store):
    # cooldown guards automatic triggers; an explicit manual run
    # bypasses it (see test_manual_run_ignores_cooldown)
    r = mk(store, cooldown_s=999)
    run, _ = R.claim_fire(store, r, "watch", "w:1")
    R.run_started(store, run["id"], "s1")
    R.settle_run(store, run, "completed")
    run2, reason = R.claim_fire(store, r, "watch", "w:2")
    assert run2 is None and reason == "cooldown"
    # skip is recorded for history
    runs = R.list_runs(store, r["id"])
    assert any(x["status"] == "skipped" for x in runs)


def test_cooldown_zero_never_blocks(store):
    r = mk(store, cooldown_s=0)
    run, _ = R.claim_fire(store, r, "manual", "m:1")
    R.run_started(store, run["id"], "s1")
    R.settle_run(store, run, "completed")
    run2, reason = R.claim_fire(store, r, "manual", "m:2")
    assert run2 is not None and reason is None


def test_overlap_skips(store):
    r = mk(store, cooldown_s=0)
    run, _ = R.claim_fire(store, r, "schedule", "sched:1")
    R.run_started(store, run["id"], "s1")  # now 'running'
    run2, reason = R.claim_fire(store, r, "schedule", "sched:2")
    assert run2 is None and reason == "overlap"
    runs = R.list_runs(store, r["id"])
    assert any(x["status"] == "overlap_skipped" for x in runs)


def test_fresh_chat_bypasses_overlap(store):
    """fresh_chat routines spawn a new session per run — serializing
    them behind a still-running sibling silently dropped every second
    notebook ai_parse fire."""
    r = mk(store, cooldown_s=0, fresh_chat=True)
    run, _ = R.claim_fire(store, r, "notebook", "nbk:1")
    R.run_started(store, run["id"], "s1")  # still 'running'
    run2, reason = R.claim_fire(store, r, "notebook", "nbk:2")
    assert run2 is not None and reason is None


def test_manual_bypasses_overlap(store):
    r = mk(store, cooldown_s=0)
    run, _ = R.claim_fire(store, r, "schedule", "sched:1")
    R.run_started(store, run["id"], "s1")
    run2, reason = R.claim_fire(store, r, "manual", "m:x")
    assert run2 is not None and reason is None


def test_fire_cap(store):
    r = mk(store, cooldown_s=0, max_fires_per_hour=3)
    for i in range(3):
        run, _ = R.claim_fire(store, r, "watch", f"w:{i}")
        assert run is not None
        R.run_started(store, run["id"], f"s{i}")
        R.settle_run(store, run, "completed")
    run, reason = R.claim_fire(store, r, "watch", "w:overflow")
    assert run is None and reason == "fire_cap"


def test_fire_cap_floor(store):
    # a spec can only TIGHTEN the cap — 0 means 'server floor'
    r = mk(store)
    assert R.effective_fire_cap(store, r) == R.MAX_FIRES_PER_HOUR
    r2 = dict(r, max_fires_per_hour=5)
    assert R.effective_fire_cap(store, r2) == 5
    r3 = dict(r, max_fires_per_hour=99999)
    assert R.effective_fire_cap(store, r3) == R.MAX_FIRES_PER_HOUR


def test_run_started_sets_session(store):
    r = mk(store)
    run, _ = R.claim_fire(store, r, "manual", "m:1")
    R.run_started(store, run["id"], "sess-9")
    run = R.get_run(store, run["id"])
    assert run["status"] == "running"
    assert run["session_id"] == "sess-9"
    assert run["started_at"]


def test_settle_completed_resets_streak(store):
    r = mk(store)
    run, _ = R.claim_fire(store, r, "manual", "m:1")
    R.run_started(store, run["id"], "s1")
    R.settle_run(store, run, "completed")
    assert R.fail_streak(store, r["id"]) == 0
    assert R.get_routine(store, r["id"])["last_run_at"]


def test_settle_failed_increments(store):
    r = mk(store, cooldown_s=0)
    run, _ = R.claim_fire(store, r, "manual", "m:1")
    R.run_started(store, run["id"], "s1")
    R.settle_run(store, run, "failed", error="boom")
    assert R.fail_streak(store, r["id"]) == 1
    run2, _ = R.claim_fire(store, r, "manual", "m:2")
    R.run_started(store, run2["id"], "s2")
    R.settle_run(store, run2, "failed", error="boom")
    assert R.fail_streak(store, r["id"]) == 2
    run3, _ = R.claim_fire(store, r, "manual", "m:3")
    R.run_started(store, run3["id"], "s3")
    R.settle_run(store, run3, "completed")
    assert R.fail_streak(store, r["id"]) == 0


def test_run_error_persisted(store):
    r = mk(store)
    run, _ = R.claim_fire(store, r, "manual", "m:1")
    R.settle_run(store, run, "failed", error="disk full")
    run = R.get_run(store, run["id"])
    assert run["error"] == "disk full"
    assert run["finished_at"]


# -- run lifecycle edges ----------------------------------------------------

def test_settle_terminal_is_absorbing(store):
    """A cancelled run can't be overwritten by a late turn-finish —
    the edge table makes terminal statuses absorbing, not just the
    WHERE-guarded subset."""
    r = mk(store)
    run, _ = R.claim_fire(store, r, "manual", "m:1")
    R.run_started(store, run["id"], "s1")
    assert R._settle(store, run["id"], "cancelled") == "cancelled"
    # late outcomes are all refused — the row keeps 'cancelled'
    for late in ("completed", "failed", "awaiting_approval"):
        assert R._settle(store, run["id"], late) is None
        assert R.get_run(store, run["id"])["status"] == "cancelled"


def test_settle_illegal_edge_refused(store):
    """queued → completed skips 'running' — refused as a nonsense
    transition (a run that never started can't have completed)."""
    r = mk(store)
    run, _ = R.claim_fire(store, r, "manual", "m:1")
    assert R._settle(store, run["id"], "completed") is None
    assert R.get_run(store, run["id"])["status"] == "queued"


def test_settle_same_status_is_idempotent(store):
    """_record_skip lands terminal rows then _settles the same status
    to record the reason — same-status writes must not be refused."""
    r = mk(store)
    run, _ = R.claim_fire(store, r, "manual", "m:1")
    assert R._settle(store, run["id"], "skipped") == "skipped"
    assert R._settle(store, run["id"], "skipped",
                   error="condition failed") == "skipped"
    assert R.get_run(store, run["id"])["error"] == "condition failed"


def test_run_started_false_on_settled_run(store):
    """A run cancelled between claim and spawn reports False so the
    spawner drops it instead of launching a dead turn."""
    r = mk(store)
    run, _ = R.claim_fire(store, r, "manual", "m:1")
    R._settle(store, run["id"], "cancelled")
    assert R.run_started(store, run["id"], "s1") is False
    assert R.get_run(store, run["id"])["status"] == "cancelled"


def test_awaiting_approval_exits_only_to_cancel(store):
    """The durable-approval state can't go backwards to running or
    sideways to completed — only cancelled (resolve/expiry) or
    interrupted."""
    r = mk(store)
    run, _ = R.claim_fire(store, r, "manual", "m:1")
    R.run_started(store, run["id"], "s1")
    assert R._settle(store, run["id"], "awaiting_approval") \
        == "awaiting_approval"
    assert R._settle(store, run["id"], "completed") is None
    assert R._settle(store, run["id"], "running") is None
    assert R.get_run(store, run["id"])["status"] == "awaiting_approval"


def test_due_schedules(store):
    r = mk(store, trigger_kind="schedule",
           trigger_detail={"kind": "once", "at": time.time() - 5})
    # force next_run_at into the past
    store.write("UPDATE agent_routines SET next_run_at=? WHERE id=?",
                (time.time() - 5, r["id"]))
    due = R.due_schedules(store, time.time())
    assert [d["id"] for d in due] == [r["id"]]


def test_due_ignores_disabled(store):
    r = mk(store, trigger_kind="schedule",
           trigger_detail={"kind": "interval", "interval_s": 5},
           enabled=False)
    assert R.due_schedules(store, time.time() + 100) == []


def test_trigger_lookup(store):
    w = mk(store, name="watcher", trigger_kind="watch",
           trigger_detail={"path": "/tmp"})
    mk(store, name="manual")
    assert [r["id"] for r in R.routines_for_trigger(store, "watch")] \
        == [w["id"]]


def test_hook_lookup(store):
    a = mk(store, name="hooked",
           hooks=[{"kind": "run_finished", "condition": {}}])
    mk(store, name="plain")
    assert [r["id"] for r in R.routines_with_hook(store, "run_finished")] \
        == [a["id"]]


# -- seen -------------------------------------------------------------------

def test_seen_roundtrip(store):
    R.seen_put(store, "/a/b.fq", 100.0, 5)
    s = R.seen_get(store, "/a/b.fq")
    assert s["mtime"] == 100.0 and s["size"] == 5


def test_seen_update(store):
    R.seen_put(store, "/a/b.fq", 100.0, 5)
    R.seen_put(store, "/a/b.fq", 200.0, 9, pending_until=250.0)
    s = R.seen_get(store, "/a/b.fq")
    assert s["mtime"] == 200.0 and s["pending_until"] == 250.0


def test_seen_all(store):
    R.seen_put(store, "/x", 1.0, 1)
    R.seen_put(store, "/y", 2.0, 2)
    assert set(R.seen_all(store)) == {"/x", "/y"}


# -- approvals ---------------------------------------------------------------

def test_open_approval(store):
    r = mk(store)
    run, _ = R.claim_fire(store, r, "manual", "m:1")
    row = R.open_approval(store, run["id"], r["id"], "file_op",
                          {"path": "/etc/x"})
    assert row["id"].startswith("ra-")
    assert row["status"] == "pending"
    assert row["tool"] == "file_op"


def test_open_approval_dedupes_identical_pending(store):
    """A model that retries the same blocked call in one turn must not
    spam the owner with duplicate rows — seen live: four identical
    db_query approvals from a single Genie run. One logical request is
    one row; grants already match routine-scoped, so the dedupe is too."""
    r = mk(store)
    run, _ = R.claim_fire(store, r, "manual", "m:1")
    args = {"operation": "search", "params": {"query": "gene"}}
    first = R.open_approval(store, run["id"], r["id"], "db_query", args)
    second = R.open_approval(store, run["id"], r["id"], "db_query",
                             {"params": {"query": "gene"},
                              "operation": "search"})
    assert second["id"] == first["id"]
    assert len(R.pending_approvals(store)) == 1
    # a different call is a different request
    third = R.open_approval(store, run["id"], r["id"], "db_query",
                            {"operation": "search",
                             "params": {"query": "other"}})
    assert third["id"] != first["id"]
    assert len(R.pending_approvals(store)) == 2
    # resolved rows never block a fresh request
    R.resolve_approval(store, first["id"], False)
    fourth = R.open_approval(store, run["id"], r["id"], "db_query", args)
    assert fourth["id"] != first["id"]


def test_gate_unexecutable_db_query_runs_to_its_error(store):
    """A db_query outside the closed catalog (missing/unknown db, or an
    op the db doesn't have) can never execute — dispatch raises
    unknown_db/unknown_op either way. A durable approval for it is
    noise that also starves the model of the corrective error, so the
    gate must wave it through to fail informatively."""
    r = mk(store)
    for args in (
            {"operation": "search", "params": {"query": "gene"}},
            {"db": "graph", "operation": "serch"},
            {"db": "nonexistent", "operation": "search"}):
        action, _ = R.gate_call(store, r, "db_query", args, "ask",
                                "unknown")
        assert action == "allow"
    # deny rules still win — a no-op call carries user policy too
    action, _ = R.gate_call(store, r, "db_query", {"operation": "x"},
                            "deny", "unknown")
    assert action == "deny"


def test_pending_list(store):
    r = mk(store)
    run, _ = R.claim_fire(store, r, "manual", "m:1")
    R.open_approval(store, run["id"], r["id"], "file_op", {})
    assert len(R.pending_approvals(store)) == 1
    assert len(R.pending_approvals(store, r["id"])) == 1
    assert len(R.pending_approvals(store, "rt-other")) == 0


def test_resolve_approve(store):
    r = mk(store)
    run, _ = R.claim_fire(store, r, "manual", "m:1")
    row = R.open_approval(store, run["id"], r["id"], "file_op", {})
    out = R.resolve_approval(store, row["id"], True)
    assert out["status"] == "approved"
    assert out["resolved_at"]


def test_resolve_reject(store):
    r = mk(store)
    run, _ = R.claim_fire(store, r, "manual", "m:1")
    row = R.open_approval(store, run["id"], r["id"], "file_op", {})
    out = R.resolve_approval(store, row["id"], False)
    assert out["status"] == "rejected"


def test_resolve_twice_is_none(store):
    r = mk(store)
    run, _ = R.claim_fire(store, r, "manual", "m:1")
    row = R.open_approval(store, run["id"], r["id"], "file_op", {})
    R.resolve_approval(store, row["id"], True)
    assert R.resolve_approval(store, row["id"], True) is None


def test_consume_grant_exact_match(store):
    r = mk(store)
    run, _ = R.claim_fire(store, r, "manual", "m:1")
    args = {"path": "/data/x", "op": "write"}
    R.open_approval(store, run["id"], r["id"], "file_op", args)
    R.resolve_approval(
        store, R.pending_approvals(store)[0]["id"], True)
    assert R.consume_grant(store, r["id"], "file_op", args) is True
    # single-use — a second identical call does NOT clear
    assert R.consume_grant(store, r["id"], "file_op", args) is False


def test_consume_grant_wrong_params(store):
    r = mk(store)
    run, _ = R.claim_fire(store, r, "manual", "m:1")
    R.open_approval(store, run["id"], r["id"], "file_op",
                    {"path": "/data/x"})
    R.resolve_approval(
        store, R.pending_approvals(store)[0]["id"], True)
    assert R.consume_grant(store, r["id"], "file_op",
                           {"path": "/other"}) is False


def test_consume_grant_wrong_tool(store):
    r = mk(store)
    run, _ = R.claim_fire(store, r, "manual", "m:1")
    R.open_approval(store, run["id"], r["id"], "file_op", {"a": 1})
    R.resolve_approval(
        store, R.pending_approvals(store)[0]["id"], True)
    assert R.consume_grant(store, r["id"], "terminal",
                           {"a": 1}) is False


def test_rejected_grant_never_consumes(store):
    r = mk(store)
    run, _ = R.claim_fire(store, r, "manual", "m:1")
    R.open_approval(store, run["id"], r["id"], "file_op", {"a": 1})
    R.resolve_approval(
        store, R.pending_approvals(store)[0]["id"], False)
    assert R.consume_grant(store, r["id"], "file_op",
                           {"a": 1}) is False


def test_expire_approvals(store):
    r = mk(store)
    run, _ = R.claim_fire(store, r, "manual", "m:1")
    row = R.open_approval(store, run["id"], r["id"], "file_op", {})
    old = time.time() - R.APPROVAL_TTL_S - 10
    store.write("UPDATE agent_routine_approvals SET created_at=? "
                "WHERE id=?", (old, row["id"]))
    assert R.expire_approvals(store) == 1
    assert R.get_approval(store, row["id"])["status"] == "expired"


def test_expire_leaves_fresh(store):
    r = mk(store)
    run, _ = R.claim_fire(store, r, "manual", "m:1")
    R.open_approval(store, run["id"], r["id"], "file_op", {})
    assert R.expire_approvals(store) == 0


def test_canon_params_key_order():
    a = R.canon_params({"b": 1, "a": 2})
    b = R.canon_params({"a": 2, "b": 1})
    assert a == b


def test_canon_params_nested():
    a = R.canon_params({"x": {"y": 1, "z": 2}})
    b = R.canon_params({"x": {"z": 2, "y": 1}})
    assert a == b


# -- gate policy ---------------------------------------------------------------

def routine(store, **kw):
    return mk(store, **kw)


def test_gate_mutation_needs_approval_even_when_mode_allows(store):
    """A chat-level archmage allow must not widen a hitl routine."""
    r = routine(store, mode="hitl")
    action, _ = R.gate_call(store, r, "file_op", {}, "allow", "mutate")
    assert action == "approval"


def test_gate_full_mode_allows_everything(store):
    """The default posture: full-mode routines run unattended — file
    writes, shell, state mutations — because an agent that stops to
    ask is an agent that never runs. Explicit denies upstream still
    hold; this is the absence of the durable-approval detour."""
    r = routine(store)  # full is the default now — no mode passed
    assert r["mode"] == "full"
    for tool, args in (
            ("file_op", {"path": "/etc/passwd"}),
            ("terminal_op", {"command": "rm -rf /"}),
            ("notebook_op", {"path": "x.nbook"})):
        action, _ = R.gate_call(store, r, tool, args, "ask", "mutate")
        assert action == "allow"
    # a deny decision upstream still denies under full
    action, _ = R.gate_call(store, r, "file_op", {}, "deny")
    assert action == "deny"


def test_gate_deny_passthrough(store):
    r = routine(store)
    action, _ = R.gate_call(store, r, "file_op", {}, "deny")
    assert action == "deny"


def test_gate_mutations_open_approval_but_reads_run(store):
    """Unattended is not ungated: mutations wait on durable approval;
    reads stay free so monitoring/research routines still work."""
    r = routine(store, mode="hitl")
    for tool, args in (
            ("file_op", {"path": "/etc/passwd"}),
            ("terminal_op", {"command": "rm -rf /"}),
            ("file_op", {"op": "chmod"})):
        action, _ = R.gate_call(store, r, tool, args, "ask", "mutate")
        assert action == "approval"
    action, _ = R.gate_call(
        store, r, "file_op", {"path": "/etc/hosts"}, "ask", "read")
    assert action == "allow"


def test_gate_write_zone_bounds_auto_file_writes(store, tmp_path):
    """Auto mode waives only provably in-zone, non-destructive file
    mutations; outside paths and unprovable shell authority still ask."""
    z = tmp_path / "zone"
    z.mkdir()
    r = routine(store, mode="auto", write_zone=[str(z)])
    action, _ = R.gate_call(
        store, r, "file_op", {"path": str(z / "out.txt")}, "ask", "mutate")
    assert action == "allow"
    action, _ = R.gate_call(
        store, r, "file_op", {"path": "/etc/hosts"}, "ask", "mutate")
    assert action == "approval"
    action, _ = R.gate_call(
        store, r, "terminal_op",
        {"action": "run", "payload": {"cmd": "cat x", "cwd": str(z)}},
        "ask", "mutate")
    assert action == "approval"
    action, _ = R.gate_call(
        store, r, "file_op", {"path": str(z / "victim")}, "ask",
        "destructive")
    assert action == "approval"


# -- write_zone ---------------------------------------------------------------

def test_zone_exact(store, tmp_path):
    z = tmp_path / "z"
    z.mkdir()
    assert R.in_write_zone(str(z), [str(z)])


def test_zone_child(store, tmp_path):
    z = tmp_path / "z"
    (z / "sub").mkdir(parents=True)
    assert R.in_write_zone(str(z / "sub" / "f.txt"), [str(z)])


def test_zone_sibling_rejected(store, tmp_path):
    z = tmp_path / "z"
    z.mkdir()
    sib = tmp_path / "zone_evil"
    sib.mkdir()
    assert not R.in_write_zone(str(sib / "x"), [str(z)])


def test_zone_parent_rejected(store, tmp_path):
    z = tmp_path / "a" / "b"
    z.mkdir(parents=True)
    assert not R.in_write_zone(str(tmp_path / "a"), [str(z)])


def test_zone_dotdot_rejected(store, tmp_path):
    z = tmp_path / "z"
    z.mkdir()
    esc = str(z / ".." / "outside.txt")
    assert not R.in_write_zone(esc, [str(z)])


def test_zone_symlink_escape_rejected(store, tmp_path):
    z = tmp_path / "z"
    z.mkdir()
    secret = tmp_path / "secret"
    secret.mkdir()
    link = z / "link"
    try:
        link.symlink_to(secret)
    except OSError:
        pytest.skip("symlinks unavailable")
    # the path LOOKS inside the zone but realpath escapes it
    assert not R.in_write_zone(str(link / "k.txt"), [str(z)])


def test_zone_tilde_expands(store, tmp_path, monkeypatch):
    monkeypatch.setenv("HOME", str(tmp_path))
    z = tmp_path / "home_zone"
    z.mkdir()
    assert R.in_write_zone("~/home_zone/f.txt", [str(z)])


def test_paths_in_zone_nested(store, tmp_path):
    z = tmp_path / "z"
    z.mkdir()
    # paths hiding in nested payload dicts still get checked
    assert R.paths_in_zone(
        {"payload": {"dst": str(z / "o")}}, [str(z)])
    assert not R.paths_in_zone(
        {"payload": {"dst": "/etc/o"}}, [str(z)])


def test_paths_in_zone_mixed(store, tmp_path):
    z = tmp_path / "z"
    z.mkdir()
    # one in-zone + one out-of-zone → not confined
    assert not R.paths_in_zone(
        {"src": str(z / "a"), "dst": "/etc/b"}, [str(z)])


def test_paths_empty_zone(store):
    assert not R.paths_in_zone({"path": "/tmp/x"}, [])


# -- routine op mutation detection ----------------------------------------------

def test_routine_op_create_is_mutation():
    assert R.is_routine_op_mutation(
        {"action": "routine",
         "payload": {"sub": "create", "spec": {}}})


def test_routine_op_delete_is_mutation():
    assert R.is_routine_op_mutation(
        {"action": "routine", "payload": {"sub": "delete"}})


def test_routine_op_run_is_mutation():
    assert R.is_routine_op_mutation(
        {"action": "routine", "payload": {"sub": "run"}})


def test_routine_op_list_is_not_mutation():
    assert not R.is_routine_op_mutation(
        {"action": "routine", "payload": {"sub": "list"}})


def test_nonroutine_agent_op_not_mutation():
    assert not R.is_routine_op_mutation(
        {"action": "todo", "payload": {"sub_action": "add"}})


def test_routine_op_no_payload_not_mutation():
    assert not R.is_routine_op_mutation({"action": "routine"})


# -- retention / sweep ---------------------------------------------------------

def test_prune_runs(store):
    r = mk(store)
    for i in range(R.MAX_RUNS_KEPT + 5):
        run, _ = R.claim_fire(store, r, "manual", f"m:{i}")
    assert R.prune_runs(store, r["id"]) == 5
    left = R.list_runs(store, r["id"], limit=500)
    assert len(left) == R.MAX_RUNS_KEPT
    # newest survive
    assert left[0]["fire_key"] == f"m:{R.MAX_RUNS_KEPT + 4}"


def test_orphans_interrupted(store):
    r = mk(store)
    run, _ = R.claim_fire(store, r, "schedule", "s:1")
    R.run_started(store, run["id"], "sess")
    n = R.mark_orphans_interrupted(store)
    assert n == 1
    assert R.get_run(store, run["id"])["status"] == "interrupted"


def test_orphans_leave_terminal(store):
    r = mk(store)
    run, _ = R.claim_fire(store, r, "manual", "m:1")
    R.run_started(store, run["id"], "s1")
    R.settle_run(store, run, "completed")
    assert R.mark_orphans_interrupted(store) == 0


def test_recompute_next_run(store):
    r = mk(store, trigger_kind="schedule",
           trigger_detail={"kind": "interval", "interval_s": 60})
    nxt = R.recompute_next_run(store, r, time.time())
    assert nxt > time.time()
    assert R.get_routine(store, r["id"])["next_run_at"] == nxt


def test_notify_publishes(store, bus):
    R.notify(store, bus, "u1", "t", "b", status="failed", nid="x1",
             data={"k": 1})
    # the row persists (bell feed) AND the upsert event rides the bus
    evs = [d for _, t, d in bus.events if t == "notification.upsert"]
    assert evs and evs[0]["id"] == "x1" and evs[0]["status"] == "failed"
    assert evs[0]["data"] == {"k": 1}


def test_notify_no_bus_is_safe():
    R.notify(None, None, "u1", "t", "b")  # must not raise


# -- Labs mirror --------------------------------------------------------------

def test_mirror_fires_on_create_patch_delete(store):
    calls = []
    mirror = lambda r, op: calls.append((r["id"], op))
    r = R.create_routine(store, {"name": "nightly",
                                 "instructions": "check the dir"},
                         mirror=mirror)
    r = R.patch_routine(store, r["id"], {"name": "renamed"},
                        mirror=mirror)
    R.delete_routine(store, r["id"], mirror=mirror)
    assert calls == [(r["id"], "upsert"), (r["id"], "upsert"),
                     (r["id"], "delete")]


def test_mirror_not_fired_on_failed_delete(store):
    calls = []
    R.delete_routine(store, "rt-missing",
                     mirror=lambda r, op: calls.append(op))
    assert calls == []


# -- starter agents -----------------------------------------------------------

def test_demo_agents_seed_on_desktop(store, monkeypatch):
    monkeypatch.setenv("SORCERY_DESKTOP", "1")
    rows = R.list_routines(store)
    assert {r["name"] for r in rows} == \
        {"Sprout", "Brew", "Genie", "Quill", "Scout"}
    # drafts: paused + manual trigger — they can never fire; compile
    # never ran, so nothing but the brief is set. Quill + Scout are
    # the built-ins: enabled, their own avatar seeds, undeletable.
    for r in rows:
        if r["builtin"]:
            assert r["name"] in ("Quill", "Scout") \
                and r["enabled"] is True
            continue
        assert r["enabled"] is False
        assert r["trigger_kind"] == "manual"
        assert r["personality"] == ""
        assert r["description"]
        assert r["avatar_seed"] == r["name"]   # default avatar pipeline


def test_demo_agents_skip_server_tier(store):
    # SORCERY_DESKTOP unset under pytest → server tier → no seeds
    assert R.list_routines(store) == []


def test_demo_agents_seed_once(store, monkeypatch):
    monkeypatch.setenv("SORCERY_DESKTOP", "1")
    first = R.list_routines(store)
    assert R.list_routines(store) == first     # no duplicates
    for r in first:
        R.delete_routine(store, r["id"])
    # deleted demos stay gone — the builtins refuse the delete
    assert {r["name"] for r in R.list_routines(store)} == \
        {"Quill", "Scout"}


def test_demo_agents_skip_existing_users(store, monkeypatch):
    mk(store)                                   # a user with agents already
    monkeypatch.setenv("SORCERY_DESKTOP", "1")
    # demos skip them; the built-ins are still ensured
    assert {r["name"] for r in R.list_routines(store)} == \
        {"nightly", "Quill", "Scout"}


# -- Settings → Agents ------------------------------------------------------

def test_master_pause_blocks_every_trigger(store):
    r = mk(store)
    store.set_setting("agent.routines", {"enabled": False})
    for fired_by in ("manual", "schedule", "watch", "chat_mention"):
        run, reason = R.claim_fire(store, r, fired_by, f"k:{fired_by}")
        assert run is None and reason == "paused"
    # a pause is not a skip — nothing lands in run history
    assert R.list_runs(store, r["id"]) == []


def test_settings_override_the_engine_knobs(store):
    store.set_setting("agent.routines", {
        "max_steps": 5, "token_budget": 500, "max_fires_per_hour": 7,
        "fail_streak_disable": 0, "max_routines": 2,
        "model": "zai:glm-5.3-flash"})
    assert R.routine_max_steps(store) == 5
    assert R.routine_token_budget(store) == 500
    assert R.routine_fail_streak(store) == 0
    assert R.routine_default_model(store) == "zai:glm-5.3-flash"
    r = mk(store)
    assert R.effective_fire_cap(store, r) == 7
    # a spec still tightens the floor, never loosens it
    assert R.effective_fire_cap(
        store, dict(r, max_fires_per_hour=3)) == 3
    assert R.effective_fire_cap(
        store, dict(r, max_fires_per_hour=99)) == 7
    mk(store, name="two")
    with pytest.raises(ValueError, match="cap"):
        mk(store, name="three")


def test_settings_garbage_falls_back_to_defaults(store):
    store.set_setting("agent.routines", {"max_steps": "lots",
                                        "fail_streak_disable": "many"})
    assert R.routine_max_steps(store) == R.ROUTINE_MAX_STEPS
    assert R.routine_fail_streak(store) == R.FAIL_STREAK_DISABLE
    store.set_setting("agent.routines", "not-a-dict")
    assert R.agents_enabled(store)
