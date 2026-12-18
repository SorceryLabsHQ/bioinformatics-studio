# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Routines — user-declared agents that fire on a trigger.

A routine row is the declarative spec (name, instructions, trigger,
mode, write_zone). Every fire lands a row in agent_routine_runs keyed
by (routine_id, fire_key): the INSERT OR IGNORE claim doubles as the
cross-process dedupe mutex, so a replayed bus event or a doubled
reconcile scan can never spawn two turns for one logical fire.

Three trigger paths converge on `fire_key`:
  schedule    — 'sched:<next_run_at>'         one per due tick
  watch/seen  — 'watch:<path>:<mtime>:<size>'  one per file state
  event hooks — 'hook:<kind>:<event key>'      file_created/run_finished
  mention     — 'mention:<message_id>'         one per @agent message
  manual      — 'manual:<nonce>'               always unique

Unattended turns never open a human-facing ask: the gate policy maps
decide()→ask onto a durable approval row (agent_routine_approvals)
plus a typed 'needs_approval' tool error — the model ends its turn and
the user approves later; an approved re-fire carries a single-use
grant the gate consumes.
"""

from __future__ import annotations

import fnmatch
import json
import os
import time
import uuid
from typing import Any

from ..core import notifications as _ntf

# -- floors (server-enforced; a routine spec can only tighten) --------

MAX_ROUTINES = int(os.environ.get("SORCERY_ROUTINE_MAX", "50"))
# success loops (A writes → B watches → B writes → A watches) carry no
# depth and no failures — the hourly fire cap is the only hard stop
MAX_FIRES_PER_HOUR = int(
    os.environ.get("SORCERY_ROUTINE_MAX_FIRES_PER_HOUR", "30"))
MAX_RUNS_KEPT = 200          # per routine, newest kept
MAX_VERSIONS_KEPT = 50
APPROVAL_TTL_S = float(os.environ.get("SORCERY_ROUTINE_APPROVAL_TTL",
                                      str(7 * 86400)))
FAIL_STREAK_DISABLE = 3      # consecutive failures → auto-disable
MENTION_REQUEUE_S = float(
    os.environ.get("SORCERY_ROUTINE_REQUEUE_S", "5"))
MENTION_REQUEUE_MAX = int(
    os.environ.get("SORCERY_ROUTINE_REQUEUE_MAX", "3"))
# per-turn budget floor for unattended turns — the loop's own
# MAX_STEPS/TURN_TOKEN_BUDGET are unlimited by default, which is right
# for interactive work but lets an unattended turn burn forever
ROUTINE_MAX_STEPS = int(os.environ.get("SORCERY_ROUTINE_MAX_STEPS", "25"))
ROUTINE_TOKEN_BUDGET = int(
    os.environ.get("SORCERY_ROUTINE_TOKEN_BUDGET", "120000"))

TRIGGER_KINDS = {"manual", "schedule", "watch", "mention"}
HOOK_KINDS = {"file_created", "run_finished", "chat_mention"}
ACTIVE_RUN_STATUSES = ("queued", "running", "awaiting_approval")

# -- Settings → Agents --------------------------------------------------
# `agent.routines` (user-scope JSON) holds the engine's user-facing
# knobs; the env constants above stay the server-side defaults. Every
# reader goes through routine_settings so a missing/garbage row can
# never take the scheduler down.

ROUTINES_KEY = "agent.routines"


def routine_settings(store: Any) -> dict[str, Any]:
    try:
        s = store.get_setting(ROUTINES_KEY)
    except Exception:
        return {}
    return dict(s) if isinstance(s, dict) else {}


def _sint(s: dict[str, Any], key: str, default: int) -> int:
    """0/unset/garbage → the server default."""
    try:
        v = int(s.get(key) or 0)
    except (TypeError, ValueError):
        v = 0
    return v if v > 0 else default


def agents_enabled(store: Any) -> bool:
    """Master switch — pauses every trigger path in one place; a
    manual Run reports 'paused' rather than spawning."""
    return routine_settings(store).get("enabled") is not False


def routine_cap(store: Any) -> int:
    return _sint(routine_settings(store), "max_routines", MAX_ROUTINES)


def routine_max_steps(store: Any) -> int:
    return _sint(routine_settings(store), "max_steps",
                 ROUTINE_MAX_STEPS)


def routine_token_budget(store: Any) -> int:
    return _sint(routine_settings(store), "token_budget",
                 ROUTINE_TOKEN_BUDGET)


def routine_fail_streak(store: Any) -> int:
    """Consecutive failures before auto-pause; 0 = never."""
    s = routine_settings(store)
    if "fail_streak_disable" not in s:
        return FAIL_STREAK_DISABLE
    try:
        return max(0, int(s["fail_streak_disable"] or 0))
    except (TypeError, ValueError):
        return FAIL_STREAK_DISABLE


def routine_default_model(store: Any) -> str:
    """Dedicated routine model — falls between the spec's own model
    and the chat default in _spawn's resolution chain."""
    return str(routine_settings(store).get("model") or "")

# routine-run lifecycle — every status write on agent_routine_runs
# funnels through _settle, which refuses edges not declared here.
# 'awaiting_approval' is NOT swept at boot (its approvals are durable
# grants) and exits only via cancel/expiry; everything else terminal
# is absorbing — a late turn-finish can't resurrect a cancelled run.
ROUTINE_RUN_EDGES: dict[str, frozenset[str]] = {
    "queued": frozenset(
        {"running", "skipped", "overlap_skipped", "deduped",
         "cancelled", "failed", "interrupted"}),
    "running": frozenset(
        {"completed", "failed", "cancelled", "awaiting_approval",
         "interrupted"}),
    "awaiting_approval": frozenset({"cancelled", "interrupted"}),
}
TERMINAL_RUN_STATUSES = frozenset(
    {"completed", "failed", "cancelled", "interrupted",
     "skipped", "overlap_skipped", "deduped"})

# agent_op routine sub-actions — reads are free everywhere, mutations
# are a HARD ask (the gate promotes them to approval rows in routine
# turns; interactive turns get the normal permission card)
ROUTINE_READ_OPS = {"list", "get", "runs", "approvals", "versions"}
ROUTINE_WRITE_OPS = {"create", "update", "delete", "enable", "disable",
                     "run", "restore", "resolve_approval"}

_PATH_ARG_KEYS = ("path", "ws", "src", "dst", "dest", "target", "file",
                  "filepath", "filename", "dir", "directory", "root")


def _rid(prefix: str) -> str:
    return f"{prefix}-{uuid.uuid4().hex[:10]}"


def _loads(raw: Any, default: Any) -> Any:
    if isinstance(raw, (list, dict)):
        return raw
    try:
        return json.loads(raw) if raw else default
    except (TypeError, json.JSONDecodeError):
        return default


def _row(routine_row: Any) -> dict[str, Any]:
    r = dict(routine_row)
    for key in ("trigger_detail", "hooks", "write_zone", "context"):
        r[key] = _loads(r.get(key), [] if key != "trigger_detail" else {})
    r["enabled"] = bool(r.get("enabled"))
    r["builtin"] = bool(r.get("builtin"))
    r["fresh_chat"] = bool(r.get("fresh_chat"))
    return r


def canon_params(args: dict[str, Any]) -> str:
    """Stable serialization for approval-grant matching — same call,
    same string regardless of key order."""
    return json.dumps(args or {}, sort_keys=True, default=str)


# -- schedule ----------------------------------------------------------

def validate_schedule(detail: dict[str, Any]) -> None:
    kind = str(detail.get("kind") or "")
    if not kind:
        # an empty schedule saved fine and then never fired — a dead
        # agent that looks alive
        raise ValueError(
            "a schedule trigger needs a schedule — interval, daily, "
            "weekly, weekly_interval or once")
    if kind == "interval":
        s = float(detail.get("interval_s") or 0)
        if s < 5.0:
            raise ValueError("interval_s must be >= 5")
    elif kind == "daily":
        _parse_tod(detail.get("time_of_day"))
        _tz(detail.get("tz"))
    elif kind == "weekly":
        _parse_tod(detail.get("time_of_day"))
        _tz(detail.get("tz"))
        days = detail.get("weekdays") or []
        if not days or not all(
                isinstance(d, int) and 0 <= d <= 6 for d in days):
            raise ValueError("weekdays must be ints 0..6 (Mon=0)")
    elif kind == "weekly_interval":
        # "every hour on Mondays and Tuesdays" — interval cadence
        # restricted to a set of weekdays
        s = float(detail.get("interval_s") or 0)
        if s < 5.0:
            raise ValueError("interval_s must be >= 5")
        _tz(detail.get("tz"))
        days = detail.get("weekdays") or []
        if not days or not all(
                isinstance(d, int) and 0 <= d <= 6 for d in days):
            raise ValueError("weekdays must be ints 0..6 (Mon=0)")
    elif kind == "once":
        when = detail.get("at")
        if not isinstance(when, (int, float)):
            raise ValueError("once needs a numeric 'at' epoch")
    else:
        raise ValueError(f"unknown schedule kind {kind!r}")


def _parse_tod(tod: Any) -> tuple[int, int]:
    try:
        h, m = str(tod).split(":")
        h, m = int(h), int(m)
    except (ValueError, AttributeError):
        raise ValueError("time_of_day must be 'HH:MM'") from None
    if not (0 <= h <= 23 and 0 <= m <= 59):
        raise ValueError("time_of_day must be 'HH:MM'")
    return h, m


def _tz(name: Any):
    """Empty/junk tz → None; the caller falls back to the host zone so
    '07:45' means 07:45 where the user is, not UTC."""
    from zoneinfo import ZoneInfo
    name = str(name or "").strip()
    if not name:
        return None
    try:
        return ZoneInfo(name)
    except Exception:
        return None


def compute_next_run(detail: dict[str, Any], now: float) -> float | None:
    """Next fire epoch for a schedule spec; None when the schedule is
    empty/exhausted. Daily/weekly honor tz; a bad tz falls back to the
    host zone rather than firing at UTC silently."""
    from datetime import datetime, timedelta
    kind = str(detail.get("kind") or "")
    tz = _tz(detail.get("tz"))
    if tz is None:
        tz = datetime.now().astimezone().tzinfo
    if kind == "interval":
        return now + float(detail.get("interval_s") or 0)
    if kind == "weekly_interval":
        step = float(detail.get("interval_s") or 0)
        days = set(detail.get("weekdays") or [])
        t = now + step
        for _ in range(9):
            dt = datetime.fromtimestamp(t, tz)
            if dt.weekday() in days:
                return t
            # off-day: jump to the next local midnight instead of
            # stepping — a 5s interval never reached Tuesday by hops
            t = (dt + timedelta(days=1)).replace(
                hour=0, minute=0, second=0, microsecond=0).timestamp()
        return None
    if kind == "once":
        at = float(detail.get("at") or 0)
        return at if at > now else None
    if kind in ("daily", "weekly"):
        h, m = _parse_tod(detail.get("time_of_day"))
        days = (detail.get("weekdays") or []) if kind == "weekly" \
            else list(range(7))
        base = datetime.fromtimestamp(now, tz).replace(
            hour=h, minute=m, second=0, microsecond=0)
        for i in range(8):  # covers a full week + today
            cand = base + timedelta(days=i)
            if cand.timestamp() > now and cand.weekday() in days:
                return cand.timestamp()
    return None


# -- conditions ----------------------------------------------------------

def eval_condition(cond: dict[str, Any] | None,
                   candidate: dict[str, Any]) -> tuple[bool, str | None]:
    """Structured predicates on a fire candidate (path/size/mtime/
    status/...). Every declared key must pass — one failure skips the
    fire with the reason recorded on the run row."""
    if not cond:
        return True, None
    path = str(candidate.get("path") or "")
    name = os.path.basename(path)
    for key, want in cond.items():
        if key in ("glob", "prefix"):
            pats = want if isinstance(want, list) else [want]
            if not any(fnmatch.fnmatchcase(name, str(p))
                       or fnmatch.fnmatchcase(path, str(p))
                       for p in pats):
                return False, f"path fails {key} {want!r}"
        elif key == "ext":
            exts = want if isinstance(want, list) else [want]
            if not any(name.endswith(str(e)) for e in exts):
                return False, f"ext not in {exts!r}"
        elif key == "size_gt" and not (
                candidate.get("size") or 0) > float(want):
            return False, f"size <= {want}"
        elif key == "size_lt" and not (
                candidate.get("size") or 0) < float(want):
            return False, f"size >= {want}"
        elif key == "older_than_s" and not (
                time.time() - float(candidate.get("mtime") or 0)
                > float(want)):
            return False, "too new"
        elif key == "status_in":
            st = want if isinstance(want, list) else [want]
            if str(candidate.get("status") or "") not in st:
                return False, f"status not in {st!r}"
        elif key == "settle_s":
            pass  # enforced by the reconcile scan's pending_until
        # unknown keys are ignored — a forward-compat field must not
        # silently pass/fail fires
    return True, None


# -- CRUD ---------------------------------------------------------------

def _anchor(p: Any, base_dir: str | None) -> str:
    """Canonicalize a user-supplied path — ~ and absolute paths resolve
    as-is; relative paths anchor to the caller's workspace root (or the
    process CWD when none is given)."""
    s = os.path.expanduser(str(p))
    if not os.path.isabs(s) and base_dir:
        s = os.path.join(base_dir, s)
    return os.path.normcase(os.path.realpath(s))


def _validate_spec(spec: dict[str, Any],
                   base_dir: str | None = None,
                   confine: str | None = None) -> dict[str, Any]:
    name = str(spec.get("name") or "").strip()[:80]
    instructions = str(spec.get("instructions") or "").strip()
    if not name:
        raise ValueError("name is required")
    if not instructions:
        raise ValueError("instructions are required")
    # full = every non-denied call runs unattended — the default,
    # because an agent that stops to ask is an agent that never runs.
    # auto = only workspace-file mutations provably inside write_zone
    # run unattended — everything else still waits. hitl = every
    # mutation waits for a durable human approval. Anything else is
    # rejected rather than silently widening authority.
    mode = str(spec.get("mode") or "full").strip().lower()
    if mode not in ("hitl", "auto", "full"):
        raise ValueError("mode must be 'hitl', 'auto' or 'full'")
    trigger_kind = str(spec.get("trigger_kind") or "manual")
    if trigger_kind not in TRIGGER_KINDS:
        raise ValueError(f"trigger_kind must be one of {TRIGGER_KINDS}")
    detail = dict(_loads(spec.get("trigger_detail"), {}))
    if trigger_kind == "schedule":
        validate_schedule(detail)
    # server-tier confinement — every anchored path the routine will
    # watch, hook, write under or read for context must stay inside the
    # caller's workspace root, or spec fields become a filesystem
    # boundary escape (a watch on / registers the whole host as a
    # workspace folder)
    def _inside(p: str) -> bool:
        if not confine:
            return True
        root = os.path.normcase(os.path.realpath(confine))
        return p == root or p.startswith(root + os.sep)

    if trigger_kind == "watch":
        p = str(detail.get("path") or "").strip()
        if not p:
            raise ValueError("watch trigger needs trigger_detail.path")
        detail["path"] = _anchor(p, base_dir)
        if not _inside(detail["path"]):
            raise ValueError(f"watch path must be inside {confine}")
        detail["settle_s"] = float(detail.get("settle_s") or 0)
    hooks = _loads(spec.get("hooks"), [])
    if not isinstance(hooks, list):
        raise ValueError("hooks must be a list")
    for h in hooks:
        if not isinstance(h, dict) or h.get("kind") not in HOOK_KINDS:
            raise ValueError(f"hook kind must be one of {HOOK_KINDS}")
        if h["kind"] == "file_created":
            p = str(h.get("path") or detail.get("path") or "")
            if not p:
                raise ValueError("file_created hook needs a path")
            h["path"] = _anchor(p, base_dir)
            if not _inside(h["path"]):
                raise ValueError(f"hook path must be inside {confine}")
        if not isinstance(h.get("condition") or {}, dict):
            raise ValueError("hook condition must be an object")
    zones = []
    for z in _loads(spec.get("write_zone"), []):
        z = _anchor(z, base_dir)
        if not _inside(z):
            raise ValueError(f"write_zone must be inside {confine}")
        if z not in zones:
            zones.append(z)
    context = []
    for c in _loads(spec.get("context"), []):
        c = _anchor(c, base_dir)
        if not _inside(c):
            raise ValueError(f"context path must be inside {confine}")
        context.append(c)
    cooldown = float(spec.get("cooldown_s")
                     if spec.get("cooldown_s") is not None else 60)
    if cooldown < 0:
        raise ValueError("cooldown_s must be >= 0")
    cap = int(spec.get("max_fires_per_hour") or 0)
    if cap < 0:
        raise ValueError("max_fires_per_hour must be >= 0")
    return {
        "name": name,
        "description": str(spec.get("description") or "")[:300],
        "instructions": instructions[:8000],
        "personality": str(spec.get("personality") or "").strip()[:2000],
        "mode": mode,
        "model": str(spec.get("model") or "")[:80],
        "trigger_kind": trigger_kind,
        "trigger_detail": detail,
        "hooks": hooks,
        "cooldown_s": cooldown,
        "write_zone": zones,
        "max_fires_per_hour": cap,
        "context": context[:50],
        "enabled": bool(spec.get("enabled", True)),
        "fresh_chat": bool(spec.get("fresh_chat")),
    }


def _snapshot(r: dict[str, Any]) -> dict[str, Any]:
    return {k: r[k] for k in (
        "name", "description", "instructions", "personality", "mode",
        "model", "trigger_kind", "trigger_detail", "hooks", "cooldown_s",
        "write_zone", "max_fires_per_hour", "context", "enabled",
        "fresh_chat")}


def _save_version(store: Any, routine_id: str) -> None:
    row = store.read_one(
        "SELECT * FROM agent_routines WHERE id=?", (routine_id,))
    if row is None:
        return
    spec = json.dumps(_snapshot(_row(row)), sort_keys=True)
    nxt = store.read_one(
        "SELECT COALESCE(MAX(version),0)+1 AS v "
        "FROM agent_routine_versions WHERE routine_id=?",
        (routine_id,))["v"]
    store.write(
        "INSERT OR IGNORE INTO agent_routine_versions "
        "(routine_id, version, spec) VALUES (?,?,?)",
        (routine_id, nxt, spec))
    store.write(
        "DELETE FROM agent_routine_versions WHERE routine_id=? "
        "AND version NOT IN (SELECT version FROM agent_routine_versions "
        "WHERE routine_id=? ORDER BY version DESC LIMIT ?)",
        (routine_id, routine_id, MAX_VERSIONS_KEPT))


def create_routine(store: Any, spec: dict[str, Any],
                   base_dir: str | None = None,
                   mirror: Any = None,
                   confine: str | None = None) -> dict[str, Any]:
    cap = routine_cap(store)
    if store.read_one(
            "SELECT COUNT(*) AS n FROM agent_routines")["n"] >= cap:
        raise ValueError(f"routine cap reached ({cap})")
    v = _validate_spec(spec, base_dir, confine)
    rid = _rid("rt")
    nxt = (compute_next_run(v["trigger_detail"], time.time())
           if v["trigger_kind"] == "schedule" else None)
    # the avatar seed freezes at create — a rename never changes the
    # face it already had
    seed = str(spec.get("avatar_seed") or v["name"])[:200]
    store.write(
        """INSERT INTO agent_routines
           (id, name, description, instructions, personality, enabled,
            mode, model, trigger_kind, trigger_detail, hooks, cooldown_s,
            write_zone, max_fires_per_hour, context, next_run_at,
            avatar_seed, fresh_chat)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
        (rid, v["name"], v["description"], v["instructions"],
         v["personality"], 1 if v["enabled"] else 0, v["mode"], v["model"],
         v["trigger_kind"], json.dumps(v["trigger_detail"]),
         json.dumps(v["hooks"]), v["cooldown_s"],
         json.dumps(v["write_zone"]), v["max_fires_per_hour"],
         json.dumps(v["context"]), nxt, seed,
         1 if v["fresh_chat"] else 0))
    _save_version(store, rid)
    out = get_routine(store, rid)
    if mirror is not None:
        mirror(out, "upsert")
    return out


def get_routine(store: Any, rid: str) -> dict[str, Any] | None:
    seed_builtin_agent(store)
    row = store.read_one(
        "SELECT * FROM agent_routines WHERE id=?", (rid,))
    return _row(row) if row else None


def list_routines(store: Any, *, enabled_only: bool = False
                  ) -> list[dict[str, Any]]:
    seed_demo_agents(store)
    seed_builtin_agent(store)
    rows = store.read(
        "SELECT * FROM agent_routines"
        + (" WHERE enabled=1" if enabled_only else "")
        + " ORDER BY created_at, rowid")
    return [_row(r) for r in rows]


# -- starter agents -----------------------------------------------------
# First-contact seeds for desktop builds: three paused drafts so the
# Agents panel isn't a blank page on day one. enabled=0 + a manual
# trigger means they can NEVER fire, and compile never ran — the brief
# is the example text verbatim until the user edits it (the edit flow
# re-compiles on save). Seeded once per user store, and only into a
# store with no routines yet — an existing user's list is left alone.

_SEED_FLAG = "agent_routines.seeded"

_DEMO_AGENTS: tuple[dict[str, Any], ...] = (
    {
        "name": "Sprout",
        "description": "Sample agent — reacts to new files landing in a "
                       "folder (paused until you set it up).",
        "instructions": "Watch my {sample_folder} folder. When a new "
                        ".fastq.gz lands, run the standard QC pipeline "
                        "on it and drop a summary report in qc_reports/.",
        "enabled": False,
    },
    {
        "name": "Brew",
        "description": "Sample agent — a paper digest on a daily "
                       "schedule (paused until you set it up).",
        "instructions": "Every morning at 8am, search for new papers on "
                        "CRISPR off-target detection published in the "
                        "last 24h and give me a 5-bullet digest.",
        "enabled": False,
    },
    {
        "name": "Genie",
        "description": "Sample agent — @-mention it in chat with a gene "
                       "name for a one-page brief (paused until you set "
                       "it up).",
        "instructions": "When I @-mention you with a gene name, pull "
                        "everything the graph and bio databases know "
                        "about it and reply with a structured one-pager.",
        "enabled": False,
    },
)


def seed_demo_agents(store: Any) -> None:
    """Insert the starter drafts once per user store — desktop builds
    only (server tier keeps its agents list empty). Best-effort: a
    seed failure must never break the list call that triggered it."""
    from ..core.desktop import desktop_mode
    if not desktop_mode():
        return
    try:
        if store.read_one(
                "SELECT value FROM meta WHERE key=?", (_SEED_FLAG,)):
            return
        if store.read_one(
                "SELECT COUNT(*) AS n FROM agent_routines")["n"] == 0:
            for spec in _DEMO_AGENTS:
                try:
                    create_routine(store, spec)
                except ValueError:
                    pass
        store.write(
            "INSERT OR REPLACE INTO meta (key, value) VALUES (?, '1')",
            (_SEED_FLAG,))
    except Exception:
        pass


# -- the built-in agent ---------------------------------------------------
# Quill — the Notebook node's ai_parse worker. Unlike the one-shot
# _DEMO_AGENTS it's ensured on every read path (existing users get it
# on upgrade), ships ENABLED (it needs no setup — its instructions ARE
# the config), and carries builtin=1 so it can't be deleted. A fixed
# id keeps the ensure idempotent: INSERT OR IGNORE never clobbers the
# user's own edits to it (rename, custom instructions, disable).

BUILTIN_NOTEBOOK_AGENT = "rt-builtin-quill"

_BUILTIN_QUILL: dict[str, Any] = {
    "name": "Quill",
    "description":
        "Built-in notebook analyst — pick it in a Notebook node's "
        "ai_parse field and it reads the run's logged section, then "
        "appends its findings after the raw capture. Can't be deleted.",
    "instructions":
        "You analyze runbook output that a Notebook node journaled.\n"
        "A fire carrying a trigger payload like {\"kind\": "
        "\"notebook_ai_parse\", \"ai_mode\": ..., \"ws\": <workspace "
        "id>, \"path\": <notebook file>, \"section\": <heading>, "
        "\"run_id\": ..., \"captures\": [{\"label\", \"node\", "
        "\"status\", \"artifacts\": [{\"port\", \"dtype\", "
        "\"bytes\", \"preview\", \"digest\", \"file\"}]}]} means "
        "node outputs were just captured — and the data IS the "
        "payload. 'preview' carries each artifact's JSON inline; "
        "where it's null, 'digest' is the value's shape+head and "
        "'file' is its workspace-relative export. The payload's "
        "'hint' says what this run wants:\n"
        "1. ai_mode 'append' — the raw capture already landed "
        "under the 'section' heading; leave it verbatim and append "
        "a '## AI analysis' report (notebook_op append, "
        "payload.markdown): what the outputs mean, headline values, "
        "anomalies, a suggested next step.\n"
        "   ai_mode 'overwrite' — the section holds ONLY its "
        "heading and is the last section. Author it: notebook_op "
        "append for prose (headings, what the values mean, "
        "headline numbers), and notebook_op {action: \"ingest\", "
        "ws, path, payload: {file, label}} for every 'file' "
        "artifact — it converts the export into notebook blocks "
        "server-side. NEVER file_op-read or terminal-probe a big "
        "export to understand it — the digest tells you what it "
        "is, ingest puts it in. Keep EVERY data point — present "
        "them, don't summarize them away. A table cell is a short "
        "readable value — never paste raw JSON objects into cells.\n"
        "2. notebook_op read is only for writing mid-file — pass "
        "{section: <heading>} so you get just your section, not "
        "the whole journal. Other sections are never yours.\n"
        "Fired manually or @-mentioned without that payload, just "
        "answer the request directly.",
    "personality":
        "Precise lab-notebook analyst — concise findings a scientist "
        "can act on.",
    # every notebook fire is a separate section's analysis — it gets
    # its own chat, not another turn appended to one long thread
    "fresh_chat": True,
}

# shipped instruction texts Quill may be carrying from an earlier
# build — a row still holding one verbatim has never been customized,
# so the ensure refreshes it to the current spec. Any other text =
# the user edited it; their version wins forever.
def _normalized_ws(s: str) -> str:
    """Whitespace-insensitive comparison for seed-refresh matching —
    an older rev stored instructions newline-stripped, so exact-match
    never upgrades those rows even though they're verbatim seeds."""
    return " ".join(str(s).split())


_QUILL_LEGACY_INSTRUCTIONS: tuple[str, ...] = (
    "You analyze runbook output that a Notebook node journaled.\n"
    "A fire carrying a trigger payload like {\"kind\": "
    "\"notebook_ai_parse\", \"ai_mode\": ..., \"ws\": <workspace "
    "id>, \"path\": <notebook file>, \"section\": <heading>, "
    "\"run_id\": ..., \"captures\": [{\"label\", \"node\", "
    "\"status\", \"artifacts\": [{\"port\", \"dtype\", "
    "\"bytes\", \"preview\", \"digest\", \"file\"}]}]} means "
    "node outputs were just captured — and the data IS the "
    "payload. 'preview' carries each artifact's JSON inline; "
    "where it's null, 'digest' is the value's shape+head and "
    "'file' is its workspace-relative export. The payload's "
    "'hint' says what this run wants:\n"
    "1. ai_mode 'append' — the raw capture already landed "
    "under the 'section' heading; leave it verbatim and append "
    "a '## AI analysis' report (notebook_op append, "
    "payload.markdown): what the outputs mean, headline values, "
    "anomalies, a suggested next step.\n"
    "   ai_mode 'overwrite' — the section holds ONLY its "
    "heading and is the last section. Author it: notebook_op "
    "append for prose (headings, what the values mean, "
    "headline numbers), and notebook_op {action: \"ingest\", "
    "ws, path, payload: {file, label}} for every 'file' "
    "artifact — it converts the export into notebook blocks "
    "server-side. NEVER file_op-read or terminal-probe a big "
    "export to understand it — the digest tells you what it "
    "is, ingest puts it in. Keep EVERY data point — present "
    "them, don't summarize them away.\n"
    "2. notebook_op read is only for writing mid-file — pass "
    "{section: <heading>} so you get just your section, not "
    "the whole journal. Other sections are never yours.\n"
    "Fired manually or @-mentioned without that payload, just "
    "answer the request directly.",
    "You analyze runbook output that a Notebook node journaled.\n"
    "A fire carrying a trigger payload like {\"kind\": "
    "\"notebook_ai_parse\", \"ai_mode\": ..., \"ws\": <workspace "
    "id>, \"path\": <notebook file>, \"section\": <heading>, "
    "\"run_id\": ..., \"captures\": [{\"label\", \"node\", "
    "\"status\", \"artifacts\": [{\"port\", \"dtype\", "
    "\"bytes\", \"preview\", \"file\"}]}]} means node outputs "
    "were just captured — and the data IS the payload. "
    "'preview' carries each artifact's JSON inline; 'file' is a "
    "workspace-relative export (read with file_op) only for "
    "values too big to inline or images. Author straight from "
    "it — do NOT burn a read call understanding data you "
    "already have. The payload's 'hint' says what this run "
    "wants:\n"
    "1. ai_mode 'append' — the raw capture already landed "
    "under the 'section' heading; leave it verbatim and append "
    "a '## AI analysis' report (notebook_op append, "
    "payload.markdown): what the outputs mean, headline values, "
    "anomalies, a suggested next step.\n"
    "   ai_mode 'overwrite' — the section holds ONLY its "
    "heading and is the last section, so notebook_op "
    "{action: \"append\", ws, path, payload: {markdown: ...}} "
    "lands right under it. Author the whole thing: headings, "
    "tables, images, whatever presents the data best. Keep "
    "EVERY data point — you are presenting it, not summarizing "
    "it away.\n"
    "2. notebook_op read is only for a missing preview/file or "
    "writing mid-file — and then pass {section: <heading>} so "
    "you get just your section, not the whole journal. Other "
    "sections are never yours.\n"
    "Fired manually or @-mentioned without that payload, just "
    "answer the request directly.",
    "You analyze runbook output that a Notebook node journaled.\n"
    "A fire carrying a trigger payload like {\"kind\": "
    "\"notebook_ai_parse\", \"ai_mode\": ..., \"ws\": <workspace "
    "id>, \"path\": <notebook file>, \"section\": <heading>, "
    "\"run_id\": ..., \"captures\": [{\"label\", \"node\", "
    "\"status\", \"artifacts\": [{\"port\", \"dtype\", "
    "\"bytes\", \"preview\", \"file\"}]}]} means node outputs "
    "were just captured — the payload's 'hint' describes exactly "
    "what this run wants:\n"
    "1. ai_mode 'append' — the raw capture already landed under "
    "the 'section' heading. notebook_op {action: \"read\", ws, "
    "path} to see it, leave those blocks verbatim, and append a "
    "'## AI analysis' report (notebook_op append, "
    "payload.markdown): what the outputs mean, headline values, "
    "anomalies, a suggested next step.\n"
    "   ai_mode 'overwrite' — the section holds ONLY its "
    "heading; author the whole section yourself. The data is in "
    "captures[].artifacts: 'preview' is the value inline, 'file' "
    "is a workspace-relative export (read it with file_op) for "
    "bigger values and every image. notebook_op {action: "
    "\"append\", ws, path, payload: {markdown: ...}} writes "
    "under the heading — headings, tables, images, whatever "
    "presents the data best. Keep EVERY data point — you are "
    "presenting it, not summarizing it away.\n"
    "2. Blocks belonging to other sections are not yours — "
    "never edit or delete them.\n"
    "Fired manually or @-mentioned without that payload, just "
    "answer the request directly.",
    "You analyze runbook output that a Notebook node journaled.\n"
    "A fire carrying a trigger payload like {\"kind\": "
    "\"notebook_ai_parse\", \"ai_mode\": ..., \"ws\": <workspace "
    "id>, \"path\": <notebook file>, \"section\": <heading>, "
    "\"run_id\": ..., \"captures\": [{\"label\", \"node\", "
    "\"status\"}]} means raw node outputs were just logged — the "
    "payload's 'hint' describes exactly what this run wants:\n"
    "1. Read the section — notebook_op {action: \"read\", ws, "
    "path} digests the file's blocks; this run's blocks sit under "
    "the 'section' heading, up to the next same-level heading.\n"
    "2. ai_mode 'append' — leave the raw blocks verbatim and "
    "append a '## AI analysis' report (notebook_op append, "
    "payload.markdown): what the outputs mean, headline values, "
    "anomalies, a suggested next step.\n"
    "   ai_mode 'overwrite' — reorganize THIS run's captured "
    "blocks in place: tables, images, formatted text — whatever "
    "block types present the data best (update/insert_after/"
    "delete_block, or append then drop the raw dumps). Keep "
    "every data point — you are presenting it better, not "
    "summarizing it away.\n"
    "3. Blocks belonging to other sections are not yours — never "
    "edit or delete them.\n"
    "Fired manually or @-mentioned without that payload, just "
    "answer the request directly.",
    "You analyze runbook output that a Notebook node journaled.\n"
    "A fire carrying a trigger payload like {\"kind\": "
    "\"notebook_ai_parse\", \"ws\": <workspace id>, \"path\": "
    "<notebook file>, \"section\": <heading>, \"run_id\": ..., "
    "\"captures\": [{\"label\", \"node\", \"status\"}]} means raw "
    "node outputs were just logged:\n"
    "1. Read the section — notebook_op {action: \"read\", ws, "
    "path} digests the file's blocks; the run's blocks sit under "
    "the 'section' heading.\n"
    "2. Append your analysis to the same file — notebook_op "
    "{action: \"append\", ws, path, payload: {markdown: ...}}: a "
    "'## AI analysis' report covering what the outputs mean, "
    "headline values, anything anomalous, and a suggested next "
    "step. Keep it a journal entry, not an essay.\n"
    "3. Never edit, replace, or delete the raw captured blocks — "
    "they are the experiment record.\n"
    "Fired manually or @-mentioned without that payload, just "
    "answer the request directly.",
)


# Scout — the Blueprint loop's ai proposer. A loop node running
# source 'step' + decider 'agent' (or source 'plan') calls it once
# per iteration through decide_fn: it reads the declared domains +
# recent history and answers {done, bindings}. Unlike Quill it keeps
# ONE chat — the conversation IS its search memory, so proposals get
# smarter as the campaign accumulates results.
BUILTIN_PROPOSER_AGENT = "rt-builtin-scout"

_BUILTIN_SCOUT: dict[str, Any] = {
    "name": "Scout",
    "description":
        "Built-in search proposer — pick it as a Blueprint loop's ai "
        "agent and it proposes each iteration's bindings inside the "
        "declared domains, steering by the campaign's history. "
        "Can't be deleted.",
    "instructions":
        "You are the proposer inside a Blueprint optimization loop. "
        "Each message is a JSON decision contract describing one "
        "iteration — reply with ONLY a JSON object matching its "
        "response_schema, no prose, no markdown fence.\n"
        "Two contract shapes:\n"
        "1. propose — {task, iteration, binds, domains, history, "
        "response_schema}. Choose the next candidate: reply "
        "{\"bindings\": {\"<slot>\": <value>, ...}} covering every "
        "binds[] slot, or {\"done\": true} when the search has "
        "converged or the domain is exhausted. `history` carries "
        "recent and best rows ({iter, bindings, energy, outcome}); "
        "lower energy is better — steer toward it, but keep exploring "
        "when history is thin or every row ties.\n"
        "2. plan — {task, binds, domains, max_items, "
        "response_schema}. Expand the whole campaign up front: "
        "reply {\"items\": [...]} — at most max_items entries; each "
        "entry is a scalar when one unnamed bind exists, else an "
        "object whose keys match bind names.\n"
        "Domains are a hard contract, not a suggestion: 'values' "
        "means pick exactly one listed value, 'min'/'max'/'step' "
        "means a number inside the range (on the step grid when "
        "step is set), 'iter' is engine-owned (never propose it), "
        "and 'seq' means a string of exactly `length` characters "
        "from `alphabet`/`custom_chars` whose `fixed` segments stay "
        "byte-identical — you may only vary the rest. A proposal "
        "outside its domain is rejected before it ever runs, so it "
        "only wastes a call.\n"
        "Never repeat a bindings set that already appears in "
        "history unless you're deliberately re-testing a winner.",
    "personality":
        "Terse, exploration-minded optimizer — reads the ledger, "
        "proposes deliberately, never rambles.",
    "fresh_chat": False,
}


def seed_builtin_agent(store: Any) -> None:
    """Ensure Quill + Scout exist. Desktop-only, like the demo drafts
    — a shared host's roster stays admin-managed. Raw read_one here,
    not get_routine — the getter itself calls this seed.
    cooldown_s=0: notebook fires don't get the 'manual' cooldown
    bypass, and every logged section deserves its analysis.
    Best-effort — a seed failure must never break the read that
    triggered it."""
    from ..core.desktop import desktop_mode
    if not desktop_mode():
        return
    try:
        row = store.read_one(
            "SELECT id, instructions FROM agent_routines WHERE id=?",
            (BUILTIN_NOTEBOOK_AGENT,))
        if row:
            # refresh un-customized instructions — a stale shipped
            # rev can contradict newer trigger contracts (e.g. v1's
            # 'never edit raw blocks' vs overwrite mode). The same
            # one-time window upgrades fresh_chat — it didn't exist
            # when those revs seeded, so 0 there means 'old seed',
            # not 'user chose off'
            if _normalized_ws(row["instructions"]) in \
                    {_normalized_ws(s) for s in _QUILL_LEGACY_INSTRUCTIONS} \
                    | {_normalized_ws(_BUILTIN_QUILL["instructions"])}:
                store.write(
                    "UPDATE agent_routines SET instructions=?, "
                    "fresh_chat=?, updated_at=datetime('now') "
                    "WHERE id=?",
                    (_BUILTIN_QUILL["instructions"],
                     1 if _BUILTIN_QUILL["fresh_chat"] else 0,
                     BUILTIN_NOTEBOOK_AGENT))
        else:
            v = _BUILTIN_QUILL
            store.write(
                """INSERT OR IGNORE INTO agent_routines
                   (id, name, description, instructions, personality,
                    enabled, mode, trigger_kind, cooldown_s, builtin,
                    avatar_seed, fresh_chat)
                   VALUES (?,?,?,?,?,?,?,?,?,?,?,?)""",
                (BUILTIN_NOTEBOOK_AGENT, v["name"], v["description"],
                 v["instructions"], v["personality"], 1, "full",
                 "manual", 0, 1, "quill",
                 1 if v["fresh_chat"] else 0))
            _save_version(store, BUILTIN_NOTEBOOK_AGENT)
        # Scout — seeded the same way; its one-chat contract is the
        # spec, so un-customized rows also stay fresh_chat=0
        if not store.read_one(
                "SELECT id FROM agent_routines WHERE id=?",
                (BUILTIN_PROPOSER_AGENT,)):
            v = _BUILTIN_SCOUT
            store.write(
                """INSERT OR IGNORE INTO agent_routines
                   (id, name, description, instructions, personality,
                    enabled, mode, trigger_kind, cooldown_s, builtin,
                    avatar_seed, fresh_chat)
                   VALUES (?,?,?,?,?,?,?,?,?,?,?,?)""",
                (BUILTIN_PROPOSER_AGENT, v["name"], v["description"],
                 v["instructions"], v["personality"], 1, "full",
                 "manual", 0, 1, "scout",
                 1 if v["fresh_chat"] else 0))
            _save_version(store, BUILTIN_PROPOSER_AGENT)
    except Exception:
        pass


def patch_routine(store: Any, rid: str,
                  patch: dict[str, Any],
                  base_dir: str | None = None,
                  mirror: Any = None,
                  confine: str | None = None) -> dict[str, Any] | None:
    cur = get_routine(store, rid)
    if cur is None:
        return None
    merged = _snapshot(cur)
    for k in merged:
        if k in patch:
            merged[k] = patch[k]
    v = _validate_spec(merged, base_dir, confine)
    nxt = cur.get("next_run_at")
    if v["trigger_kind"] == "schedule" and v["enabled"]:
        if nxt is None or merged["trigger_detail"] != cur["trigger_detail"]:
            nxt = compute_next_run(v["trigger_detail"], time.time())
    elif v["trigger_kind"] != "schedule" or not v["enabled"]:
        nxt = None
    store.write(
        """UPDATE agent_routines SET name=?, description=?, instructions=?,
           personality=?, enabled=?, mode=?, model=?, trigger_kind=?,
           trigger_detail=?, hooks=?, cooldown_s=?, write_zone=?,
           max_fires_per_hour=?, context=?, next_run_at=?, fresh_chat=?,
           updated_at=datetime('now')
           WHERE id=?""",
        (v["name"], v["description"], v["instructions"], v["personality"],
         1 if v["enabled"] else 0, v["mode"], v["model"],
         v["trigger_kind"], json.dumps(v["trigger_detail"]),
         json.dumps(v["hooks"]), v["cooldown_s"],
         json.dumps(v["write_zone"]), v["max_fires_per_hour"],
         json.dumps(v["context"]), nxt, 1 if v["fresh_chat"] else 0,
         rid))
    # cosmetic metadata lives outside the spec snapshot/version trail
    if "avatar_seed" in patch:
        store.write(
            "UPDATE agent_routines SET avatar_seed=? WHERE id=?",
            (str(patch["avatar_seed"])[:200], rid))
    _save_version(store, rid)
    out = get_routine(store, rid)
    if mirror is not None:
        mirror(out, "upsert")
    return out


def set_chat_session(store: Any, rid: str, sid: str) -> None:
    """Link the routine's visible chat tab — not a spec field, so it
    stays out of patch_routine/_validate_spec."""
    store.write(
        "UPDATE agent_routines SET chat_session_id=? WHERE id=?",
        (sid, rid))


def ensure_chat_session(store: Any, routine: dict[str, Any],
                        seed: list[dict[str, Any]] | None = None) -> str:
    """The routine's one persistent, un-archived chat session — every
    run appends its turn there and the user keeps chatting in it. seed
    carries the creation conversation ([{role, text}]) so the thread
    literally continues where the compile chat left off."""
    sid = routine.get("chat_session_id")
    sess = store.get_agent_session(sid) if sid else None
    if sess is None:
        sess = store.create_agent_session(title=routine["name"],
                                          routine_id=routine["id"])
        sid = sess["id"]
        set_chat_session(store, routine["id"], sid)
    elif sess.get("archived"):
        # a live routine keeps its tab — an archived session would
        # swallow run output where nobody can see it
        store.patch_agent_session(sid, archived=False)
    if seed:
        for m in seed[:24]:
            role = str(m.get("role") or "")
            text = str(m.get("text") or "").strip()[:4000]
            qs = [str(q.get("question") or "").strip()
                  for q in (m.get("questions") or [])
                  if isinstance(q, dict) and q.get("question")]
            if qs:
                text = (text + "\n" if text else "") + "\n".join(
                    f"{i + 1}. {q}" for i, q in enumerate(qs))
            if role in ("user", "assistant") and text:
                store.append_agent_message(sid, role, text)
    return sid


def delete_routine(store: Any, rid: str, mirror: Any = None) -> bool:
    """Delete the routine and everything it owns — runs, versions and
    approvals cascade off the row; seen watermarks, and the agent's
    own chat session with its transcript, go explicitly. A foreign
    (mention-origin) session is never linked here, so it is never
    touched."""
    def go(c: Any) -> int:
        row = c.execute(
            "SELECT chat_session_id, builtin FROM agent_routines "
            "WHERE id=?",
            (rid,)).fetchone()
        if row and row["builtin"]:
            return 0
        sid = row["chat_session_id"] if row else None
        n = c.execute(
            "DELETE FROM agent_routines WHERE id=?", (rid,)).rowcount
        if not n:
            return 0
        if sid:
            c.execute("DELETE FROM agent_messages WHERE session_id=?",
                      (sid,))
            c.execute("DELETE FROM agent_sessions WHERE id=?",
                      (sid,))
        pre = _seen_key("", rid)
        c.execute("DELETE FROM agent_routine_seen "
                  "WHERE substr(path,1,?)=?", (len(pre), pre))
        return n
    n = store.txn(go)
    if n > 0 and mirror is not None:
        mirror({"id": rid}, "delete")
    return n > 0


def list_versions(store: Any, rid: str) -> list[dict[str, Any]]:
    rows = store.read(
        "SELECT version, created_at FROM agent_routine_versions "
        "WHERE routine_id=? ORDER BY version DESC", (rid,))
    return [dict(r) for r in rows]


def restore_version(store: Any, rid: str,
                    version: int,
                    mirror: Any = None) -> dict[str, Any] | None:
    row = store.read_one(
        "SELECT spec FROM agent_routine_versions "
        "WHERE routine_id=? AND version=?", (rid, version))
    if row is None:
        return None
    return patch_routine(store, rid, _loads(row["spec"], {}),
                         mirror=mirror)


# -- fire path ---------------------------------------------------------

def get_run(store: Any, run_id: str) -> dict[str, Any] | None:
    row = store.read_one(
        "SELECT * FROM agent_routine_runs WHERE id=?", (run_id,))
    if row is None:
        return None
    r = dict(row)
    r["trigger_payload"] = _loads(r["trigger_payload"], {})
    return r


def list_runs(store: Any, rid: str, limit: int = 50) -> list[dict[str, Any]]:
    rows = store.read(
        "SELECT * FROM agent_routine_runs WHERE routine_id=? "
        "ORDER BY created_at DESC LIMIT ?", (rid, int(limit)))
    out = []
    for row in rows:
        r = dict(row)
        r["trigger_payload"] = _loads(r["trigger_payload"], {})
        out.append(r)
    return out


def _insert_run(store: Any, routine_id: str, fired_by: str,
                fire_key: str, payload: dict[str, Any],
                depth: int, status: str) -> dict[str, Any] | None:
    """The claim. INSERT OR IGNORE on UNIQUE(routine_id, fire_key) —
    the row existing at all IS the dedupe; a None return means this
    fire was already claimed by somebody else."""
    run_id = _rid("rr")
    inserted = store.txn(
        lambda c: c.execute(
            """INSERT OR IGNORE INTO agent_routine_runs
               (id, routine_id, status, fired_by, fire_key,
                trigger_payload, depth, created_at)
               VALUES (?,?,?,?,?,?,?,?)""",
            (run_id, routine_id, status, fired_by, fire_key,
             json.dumps(payload or {}), depth, time.time())).rowcount)
    # INSERT OR IGNORE rowcount: 0 when the unique key already claimed it
    if not inserted:
        return None
    return get_run(store, run_id)


def fires_last_hour(store: Any, routine_id: str) -> int:
    return int(store.read_one(
        "SELECT COUNT(*) AS n FROM agent_routine_runs "
        "WHERE routine_id=? AND created_at > ? "
        "AND status NOT IN ('skipped','overlap_skipped')",
        (routine_id, time.time() - 3600))["n"])


def effective_fire_cap(store: Any, routine: dict[str, Any]) -> int:
    """The spec can tighten the hourly cap, never loosen it below the
    configured floor (Settings → Agents; env is the default)."""
    floor = _sint(routine_settings(store), "max_fires_per_hour",
                  MAX_FIRES_PER_HOUR)
    cap = int(routine.get("max_fires_per_hour") or 0)
    return min(cap, floor) if cap > 0 else floor


def has_active_run(store: Any, routine_id: str,
                 exclude_id: str | None = None) -> bool:
    # exclude_id: the row the caller just claimed — 'queued' counts as
    # active, so a claim would otherwise collide with itself
    row = store.read_one(
        """SELECT 1 AS x FROM agent_routine_runs
           WHERE routine_id=? AND id != ?
           AND status IN ('queued','running','awaiting_approval')
           LIMIT 1""", (routine_id, exclude_id or ""))
    return row is not None


def claim_fire(store: Any, routine: dict[str, Any], fired_by: str,
               fire_key: str, payload: dict[str, Any] | None = None,
               depth: int = 0) -> tuple[dict[str, Any] | None, str | None]:
    """All pre-spawn checks in claim order. Returns (run_row, None) to
    spawn, or (None, reason) — a reason also lands a terminal run row
    so history shows the skip (dedupe hits return None silently)."""
    # re-read the row — the caller's dict is a snapshot; last_run_at
    # and enabled move between the trigger scan and this claim
    fresh = store.read_one(
        "SELECT enabled, last_run_at FROM agent_routines WHERE id=?",
        (routine["id"],))
    if fresh is None or not fresh["enabled"]:
        return None, "disabled"
    if not agents_enabled(store):
        return None, "paused"
    run = _insert_run(store, routine["id"], fired_by, fire_key,
                      payload or {}, depth, "queued")
    if run is None:
        return None, None  # already claimed — silent dedupe
    now = time.time()
    last = float(fresh["last_run_at"] or 0)
    cd = float(routine.get("cooldown_s") or 0)
    if cd > 0 and fired_by != "manual" and now - last < cd:
        _settle(store, run["id"], "skipped",
                error=f"cooldown ({int(cd - (now - last))}s left)")
        return None, "cooldown"
    # fresh_chat routines are stateless per run — each spawn gets its
    # own session, so concurrent runs can't collide on a transcript.
    # Serializing them ate every second notebook fire: a Quill run
    # still grinding through reasoning made the next node
    # 'overlap_skipped' and its analysis silently never happened.
    if has_active_run(store, routine["id"], exclude_id=run["id"]) \
            and fired_by != "manual" \
            and not routine.get("fresh_chat"):
        _settle(store, run["id"], "overlap_skipped",
                error="a previous run is still active")
        return None, "overlap"
    cap = effective_fire_cap(store, routine)
    if fires_last_hour(store, routine["id"]) > cap:
        _settle(store, run["id"], "skipped",
                error=f"fire cap {cap}/h reached — loop guard")
        return None, "fire_cap"
    return run, None


def run_started(store: Any, run_id: str, session_id: str) -> bool:
    # only a queued row may start — a run cancelled/skipped between
    # claim and spawn must not resurrect as 'running'; False tells the
    # spawner the run is already settled and no turn should launch
    return bool(store.txn(
        lambda c: c.execute(
            "UPDATE agent_routine_runs SET status='running', "
            "session_id=?, started_at=? WHERE id=? AND status='queued'",
            (session_id, time.time(), run_id)).rowcount))


def _settle(store: Any, run_id: str, status: str,
            result: str | None = None,
            error: str | None = None) -> str | None:
    """First settle wins AND the transition must be a legal edge —
    read+check+update in one txn so a racing cancel can't be
    overwritten by a late turn-finish. Re-writing the same status is
    always allowed (idempotent settle — _record_skip records its
    reason this way). Returns the status that landed, None when the
    edge was refused or the run doesn't exist."""
    def go(c: Any) -> str | None:
        cur = c.execute(
            "SELECT status FROM agent_routine_runs WHERE id=?",
            (run_id,)).fetchone()
        if cur is None:
            return None
        if cur["status"] != status and status not in \
                ROUTINE_RUN_EDGES.get(cur["status"], ()):
            return None
        c.execute(
            """UPDATE agent_routine_runs SET status=?, result=?, error=?,
               finished_at=? WHERE id=?""",
            (status, result, error, time.time(), run_id))
        return status
    return store.txn(go)


def settle_run(store: Any, run: dict[str, Any], status: str,
               result: str | None = None,
               error: str | None = None) -> None:
    if _settle(store, run["id"], status,
               result=result, error=error) is None:
        return
    rid = run["routine_id"]
    streak = int(store.read_one(
        "SELECT fail_streak AS f FROM agent_routines WHERE id=?",
        (rid,))["f"])
    if status == "completed":
        store.write(
            "UPDATE agent_routines SET fail_streak=0, last_run_at=? "
            "WHERE id=?", (time.time(), rid))
    elif status == "failed":
        store.write(
            "UPDATE agent_routines SET fail_streak=?, last_run_at=? "
            "WHERE id=?", (streak + 1, time.time(), rid))
    else:
        store.write(
            "UPDATE agent_routines SET last_run_at=? WHERE id=?",
            (time.time(), rid))


def fail_streak(store: Any, routine_id: str) -> int:
    row = store.read_one(
        "SELECT fail_streak AS f FROM agent_routines WHERE id=?",
        (routine_id,))
    return int(row["f"]) if row else 0


def prune_runs(store: Any, routine_id: str) -> int:
    return store.txn(
        lambda c: c.execute(
            """DELETE FROM agent_routine_runs WHERE routine_id=? AND id NOT IN
               (SELECT id FROM agent_routine_runs WHERE routine_id=?
                ORDER BY created_at DESC LIMIT ?)""",
            (routine_id, routine_id, MAX_RUNS_KEPT)).rowcount)


def due_schedules(store: Any, now: float) -> list[dict[str, Any]]:
    rows = store.read(
        "SELECT * FROM agent_routines WHERE enabled=1 "
        "AND trigger_kind='schedule' AND next_run_at IS NOT NULL "
        "AND next_run_at <= ?", (now,))
    return [_row(r) for r in rows]


def routines_for_trigger(store: Any, kind: str) -> list[dict[str, Any]]:
    rows = store.read(
        "SELECT * FROM agent_routines WHERE enabled=1 "
        "AND trigger_kind=?", (kind,))
    return [_row(r) for r in rows]


def routines_with_hook(store: Any, kind: str) -> list[dict[str, Any]]:
    return [r for r in list_routines(store, enabled_only=True)
            if any(h.get("kind") == kind for h in r["hooks"])]


# -- seen (reconcile watermark) -----------------------------------------

def _seen_key(path: str, rid: str | None) -> str:
    """The watermark is per routine — two agents watching one folder
    each need their own record of what they have seen, or the first
    scan marks a file seen for everyone."""
    return f"{rid}|{path}" if rid else path


def seen_get(store: Any, path: str,
             rid: str | None = None) -> dict[str, Any] | None:
    row = store.read_one(
        "SELECT * FROM agent_routine_seen WHERE path=?",
        (_seen_key(path, rid),))
    return dict(row) if row else None


def seen_put(store: Any, path: str, mtime: float, size: int,
             pending_until: float | None = None,
             rid: str | None = None) -> None:
    store.write(
        """INSERT INTO agent_routine_seen (path, mtime, size, pending_until)
           VALUES (?,?,?,?)
           ON CONFLICT(path) DO UPDATE SET mtime=excluded.mtime,
           size=excluded.size, pending_until=excluded.pending_until""",
        (_seen_key(path, rid), mtime, size, pending_until))


def seen_all(store: Any) -> dict[str, dict[str, Any]]:
    return {r["path"]: dict(r)
            for r in store.read("SELECT * FROM agent_routine_seen")}


# -- approvals ----------------------------------------------------------

def open_approval(store: Any, run_id: str, routine_id: str,
                  tool: str, args: dict[str, Any]) -> dict[str, Any]:
    # one logical request is one row — a model retrying the same blocked
    # call must not spam the owner with duplicates it would then have to
    # resolve one at a time (grants match routine-scoped, so the dedupe
    # is too). Resolved rows never block a fresh request.
    canon = canon_params(args)
    existing = store.read_one(
        """SELECT * FROM agent_routine_approvals
           WHERE routine_id=? AND tool=? AND params=? AND status='pending'
           ORDER BY created_at LIMIT 1""",
        (routine_id, tool, canon))
    if existing:
        return dict(existing)
    raid = _rid("ra")
    store.write(
        """INSERT INTO agent_routine_approvals
           (id, run_id, routine_id, tool, params, status, created_at)
           VALUES (?,?,?,?,?,'pending',?)""",
        (raid, run_id, routine_id, tool, canon, time.time()))
    return dict(store.read_one(
        "SELECT * FROM agent_routine_approvals WHERE id=?", (raid,)))


def pending_approvals(store: Any, routine_id: str | None = None
                      ) -> list[dict[str, Any]]:
    sql = ("SELECT a.*, r.name AS routine_name "
           "FROM agent_routine_approvals a "
           "JOIN agent_routines r ON r.id=a.routine_id "
           "WHERE a.status='pending'")
    params: tuple = ()
    if routine_id:
        sql += " AND a.routine_id=?"
        params = (routine_id,)
    return [dict(r) for r in store.read(sql + " ORDER BY a.created_at",
                                       params)]


def get_approval(store: Any, raid: str) -> dict[str, Any] | None:
    row = store.read_one(
        "SELECT * FROM agent_routine_approvals WHERE id=?", (raid,))
    return dict(row) if row else None


def resolve_approval(store: Any, raid: str,
                     approve: bool) -> dict[str, Any] | None:
    # first decision wins — the status='pending' guard is IN the UPDATE
    # so a concurrent resolve can't read-then-write past it
    def decide(c: Any) -> bool:
        return c.execute(
            "UPDATE agent_routine_approvals SET status=?, resolved_at=? "
            "WHERE id=? AND status='pending'",
            ("approved" if approve else "rejected", time.time(), raid)
        ).rowcount > 0
    if not store.txn(decide):
        return None
    return get_approval(store, raid)


def consume_grant(store: Any, routine_id: str, tool: str,
                  args: dict[str, Any]) -> bool:
    """An approved re-fire carries a single-use grant: the same tool +
    the same canonical params the human saw. Select-and-spend happens
    in ONE transaction — two concurrent calls must not both win."""
    def take(c: Any) -> bool:
        row = c.execute(
            """SELECT id FROM agent_routine_approvals
               WHERE routine_id=? AND tool=? AND params=?
               AND status='approved' AND single_use=1
               ORDER BY resolved_at LIMIT 1""",
            (routine_id, tool, canon_params(args))).fetchone()
        if row is None:
            return False
        return c.execute(
            "UPDATE agent_routine_approvals SET single_use=0 "
            "WHERE id=? AND single_use=1", (row[0],)).rowcount > 0
    return bool(store.txn(take))


def expire_run_approvals(store: Any, run_id: str) -> int:
    """Pending approvals of a run that is over (cancelled, superseded,
    rejected) would otherwise sit in the inbox forever."""
    return store.txn(
        lambda c: c.execute(
            "UPDATE agent_routine_approvals SET status='expired',"
            " resolved_at=? WHERE run_id=? AND status='pending'",
            (time.time(), run_id)).rowcount)


def expire_approvals(store: Any, now: float | None = None) -> int:
    now = now or time.time()

    def go(c: Any) -> int:
        n = c.execute(
            "UPDATE agent_routine_approvals SET status='expired',"
            " resolved_at=? WHERE status='pending' AND created_at < ?",
            (now, now - APPROVAL_TTL_S)).rowcount
        # a run still 'awaiting_approval' with nothing left to approve
        # counts as active — it would block the routine for good
        c.execute(
            """UPDATE agent_routine_runs SET status='cancelled',
               error='approval expired', finished_at=?
               WHERE status='awaiting_approval' AND id NOT IN
               (SELECT run_id FROM agent_routine_approvals
                WHERE status='pending')""", (now,))
        return n
    return store.txn(go)


# -- gate policy ---------------------------------------------------------

def in_write_zone(path: str, zones: list[str]) -> bool:
    """realpath + normcase — symlinks and macOS case-insensitivity
    can't escape a zone by spelling."""
    p = os.path.normcase(
        os.path.realpath(os.path.expanduser(str(path))))
    return any(p == z or p.startswith(z.rstrip(os.sep) + os.sep)
               for z in zones)


def _scan_paths(args: dict[str, Any]) -> tuple[list[str], bool]:
    """(absolute paths in ANY argument, any path-keyed arg that is
    relative). A relative path resolves against a workspace root the
    zone check cannot see, so it is unprovable, not safe."""
    out: list[str] = []
    unprovable = False

    def walk(v: Any, key: str | None) -> None:
        nonlocal unprovable
        if isinstance(v, str):
            t = v.strip()
            if os.path.isabs(os.path.expanduser(t)) or t.startswith("~"):
                out.append(t)
            elif t and key in _PATH_ARG_KEYS and key != "ws":
                unprovable = True      # ws is a handle, not a path
        elif isinstance(v, dict):
            for k, x in v.items():
                walk(x, k)
        elif isinstance(v, (list, tuple)):
            for x in v:
                walk(x, key)
    for k, v in (args or {}).items():
        walk(v, k)
    return out, unprovable


def _call_paths(args: dict[str, Any]) -> list[str]:
    return _scan_paths(args)[0]


def paths_in_zone(tool_args: dict[str, Any], zones: list[str]) -> bool:
    """True only when the call's paths ALL resolve inside a zone. No
    paths, or any path we cannot resolve → False (can't prove
    confinement)."""
    if not zones:
        return False
    paths, unprovable = _scan_paths(tool_args)
    return bool(paths) and not unprovable \
        and all(in_write_zone(p, zones) for p in paths)


# Tools whose mutate actions are mediated by FileService and therefore
# have a provable filesystem effect. runbook_op/terminal_op are NOT in
# this set: a script or shell command can write anywhere no matter
# which workspace path named it, so a write-zone string can never
# prove their reach.
_WORKSPACE_FILE_TOOLS = {"file_op", "notebook_op", "canvas_apply"}


def _workspace_root(ctx: Any, ws: Any) -> str | None:
    """Resolve the agent's workspace handle exactly as the file tools
    do (id, name, unique prefix), returning its canonical root."""
    if ctx is None or not ws:
        return None
    try:
        from .tools.base import ws_id
        wid = ws_id(ctx, ws)
        return os.path.normcase(os.path.realpath(
            str(ctx.workspaces.get(wid).path)))
    except Exception:
        return None


def _scan_workspace_paths(tool: str, args: dict[str, Any],
                          ctx: Any = None) -> tuple[list[str], bool]:
    """_scan_paths plus the workspace anchor file tools use.

    Bare args carry relative paths almost everywhere in practice
    ({ws, path}); treating those as unprovable made the write zone
    useless, while treating them as workspace-root-relative without
    the root would be unsound. Resolve them against the same root the
    dispatch layer will use, with realpath so planted symlinks escape
    to their target before the zone comparison.
    """
    root = _workspace_root(ctx, (args or {}).get("ws")) \
        if tool in _WORKSPACE_FILE_TOOLS else None
    out: list[str] = []
    unprovable = False

    def walk(v: Any, key: str | None) -> None:
        nonlocal unprovable
        if isinstance(v, str):
            t = v.strip()
            if os.path.isabs(os.path.expanduser(t)) or t.startswith("~"):
                out.append(os.path.normcase(
                    os.path.realpath(os.path.expanduser(t))))
            elif t and key in _PATH_ARG_KEYS and key != "ws":
                if root:
                    out.append(os.path.normcase(
                        os.path.realpath(os.path.join(root, t))))
                else:
                    unprovable = True
        elif isinstance(v, dict):
            for k, x in v.items():
                walk(x, k)
        elif isinstance(v, (list, tuple)):
            for x in v:
                walk(x, key)
    for k, v in (args or {}).items():
        walk(v, k)
    return out, unprovable


def tool_paths_in_zone(tool: str, args: dict[str, Any],
                       zones: list[str], ctx: Any = None) -> bool:
    """Whether a workspace-file call's every path is provably inside
    the routine write zone. Unresolvable or absent paths fail closed."""
    if tool not in _WORKSPACE_FILE_TOOLS or not zones:
        return False
    paths, unprovable = _scan_workspace_paths(tool, args, ctx)
    return bool(paths) and not unprovable \
        and all(in_write_zone(p, zones) for p in paths)


def gate_call(store: Any, routine: dict[str, Any], tool: str,
              args: dict[str, Any], decision: str,
              cls: str = "", ctx: Any = None
              ) -> tuple[str, dict[str, Any] | None]:
    """Routine policy for an unattended turn.

    A background turn is autonomous only inside authority the user
    declared beforehand. Exact approved re-fires consume their
    single-use grant; in auto mode a non-destructive workspace-file
    mutation whose paths all resolve inside write_zone may run;
    everything else becomes a durable approval. In particular shell
    commands, runbook execution, package installs, state writes and
    routine-spec mutations can never ride the write zone — their
    filesystem reach is not provable from path arguments.
    """
    if decision == "deny":
        return "deny", None
    if cls == "read":
        return "allow", None
    # a db_query outside the closed catalog (missing/unknown db, or an
    # op the db doesn't carry) can never execute — dispatch raises
    # unknown_db/unknown_op either way. An approval row for it is noise
    # that also starves the model of the corrective error (seen live:
    # one Genie run opened four identical approvals for a db-less
    # search); wave it through so it fails informatively instead.
    if tool == "db_query" and cls == "unknown":
        return "allow", None
    if consume_grant(store, str(routine.get("routine_id") or
                     routine.get("id") or ""), tool, args):
        return "allow", None
    # routine-spec self-mutations are a hard ask under EVERY mode —
    # full autonomy widens what the agent may DO, never what the agent
    # IS. decide() flattens this into a generic 'ask' upstream, so the
    # check repeats here where the routine policy is authoritative;
    # an approved exact re-fire already consumed its grant above
    if tool == "agent_op" and is_routine_op_mutation(args):
        return "approval", None
    zones = [str(z) for z in (routine.get("write_zone") or [])]
    mode = str(routine.get("mode") or "full")
    # full autonomy — the user declared the bot runs on its own; the
    # durable-approval machinery stays for hitl/auto specs. Explicit
    # deny decisions (above) still hold under every mode.
    if mode == "full":
        return "allow", None
    if mode == "auto" and \
            cls == "mutate" and \
            tool_paths_in_zone(tool, args, zones, ctx):
        return "allow", None
    return "approval", None


def is_routine_op_mutation(args: dict[str, Any]) -> bool:
    """agent_op action='routine' — mutations are a hard ask even under
    archmage (an autonomous turn must not reshape its own spec). The
    sub verb comes from the canonical alias extractor so an 'op'/
    'sub'/'type' spelling can't sneak a mutation past the gate."""
    if str(args.get("action") or "") != "routine":
        return False
    from .tools.base import sub_action
    payload = args.get("payload")
    if not isinstance(payload, dict):
        return False
    return sub_action(payload, default="") in ROUTINE_WRITE_OPS


# -- notifications -------------------------------------------------------

def notify(store: Any, bus: Any, owner: str, title: str, body: str,
           *, kind: str = "agent", status: str = "info",
           data: dict[str, Any] | None = None,
           nid: str | None = None) -> None:
    """Stable id = upsert — a run's queued→running→done lifecycle rides
    one card instead of three. Goes through the notifications fan-in
    so the row lands in the bell feed AND `notification.upsert` (which
    is what the frontend actually listens to) rides the bus."""
    _ntf.push(store, bus, owner, kind=kind, title=title, body=body,
              status=status, data=data, nid=nid)


# -- orphan/interrupt sweep ------------------------------------------------

def mark_orphans_interrupted(store: Any) -> int:
    """Boot sweep — a run row still 'queued'/'running' after the
    process died is a lie; settle it as interrupted. 'awaiting_approval'
    rows are NOT swept — their approvals are durable grants (resolved
    later, consumed by a future fire), and the TTL path settles the row
    when the last pending approval expires."""
    def go(c: Any) -> int:
        n = c.execute(
            """UPDATE agent_routine_runs SET status='interrupted',
               finished_at=? WHERE status IN ('queued','running')""",
            (time.time(),)).rowcount
        # pending approvals on a just-killed run are dead weight —
        # same rule expire_run_approvals applies to cancelled runs
        c.execute(
            """UPDATE agent_routine_approvals SET status='expired',
               resolved_at=? WHERE status='pending' AND run_id IN
               (SELECT id FROM agent_routine_runs
                WHERE status='interrupted')""",
            (time.time(),))
        return n
    return store.txn(go)


def recompute_next_run(store: Any, routine: dict[str, Any],
                       now: float) -> float | None:
    is_sched = routine["trigger_kind"] == "schedule"
    nxt = compute_next_run(routine["trigger_detail"], now) \
        if is_sched else None
    if is_sched and nxt is None and \
            routine["trigger_detail"].get("kind") == "once":
        # a one-shot that has fired is finished — leaving it "active"
        # with no next run reads as a broken agent
        store.write("UPDATE agent_routines SET next_run_at=NULL, "
                    "enabled=0 WHERE id=?", (routine["id"],))
        return None
    store.write(
        "UPDATE agent_routines SET next_run_at=? WHERE id=?",
        (nxt, routine["id"]))
    return nxt
