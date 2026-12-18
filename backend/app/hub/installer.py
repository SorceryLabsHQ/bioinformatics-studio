# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Pack installation — the one pipeline every install path shares.

Three callers, one implementation:

  • `POST /api/hub/packages/{owner}/{name}/install` (UI browse)
  • `POST /api/hub/local/packages/{name}/install` (UI drafts)
  • `db_query(db="hub", op="install")` (agent)

The pipeline is the canonical one from extension_hub/PLAN.md: fetch the
pack's nodes → `validate_pack` → provision the declared environment
(or run a shipped install.sh as a tracked pkg job) → `CustomNodeStore`.
Node validation can't drift between the registry, the editor and the
agent because there is only one validator and one landing path.

Agent installs are asynchronous: `INSTALLS.start()` schedules the
coroutine on the app loop and returns a handle the agent polls
(`install_status` / `wait_install`) — provisioning can take minutes, and
a tool call that blocks that long would stall the turn.
"""

from __future__ import annotations

import asyncio
import threading
import time
import uuid
from types import SimpleNamespace
from typing import Any, Callable

from fastapi import HTTPException

from ..orchestrator.nodepacks import (
    CustomNodeStore,
    LocalPackageStore,
    validate_pack,
)
from .client import HubClient
from .envprov import provision_pack

Progress = Callable[[str], None] | None

# how much of a pkg job's output `install_status` returns
LOG_TAIL = 40


class _StateReq:
    """`provision_*` take a Request for `request.app.state` — the agent
    has the state object itself, not a request."""

    def __init__(self, state: Any) -> None:
        self.app = SimpleNamespace(state=state)


def user_lite(user_id: str, home_dir: str | None = None,
              os_username: str | None = None) -> Any:
    """The fields PackageService/envs need — the agent's ToolContext
    carries the same per-OS-user facts the request's CurrentUser does."""
    return SimpleNamespace(id=user_id, home_dir=home_dir,
                           os_username=os_username)


def _log(progress: Progress, line: str) -> None:
    if progress is not None:
        progress(line)


def entries_from_report(report: dict, prov: dict | None,
                        pack_id: str) -> list[dict[str, Any]]:
    """Validated node specs → CustomNodeStore entries. The single place
    pack nodes become palette nodes (cloud, local draft, agent)."""
    entries: list[dict[str, Any]] = []
    for n in report["nodes"]:
        if not n["ok"]:
            continue
        node = n["node"]
        env = dict(node.get("env") or {})
        if prov and prov.get("python") and n["language"] == "python":
            env.setdefault("python", prov["python"])
        entries.append({
            "node_id": n["node_id"],
            "ref": f"custom:{n['node_id']}",
            "runtime_ref": node["ref"],
            "title": n["title"],
            "function_name": n["function_name"],
            "language": n["language"],
            "description": node.get("description", ""),
            "kind": node["kind"],
            "params": node["params"],
            "env": env,
            "in": node["in"],
            "out": node["out"],
            "pack": pack_id,
            "tags": node.get("tags") or [],
        })
    return entries


# -- read side -----------------------------------------------------------------


def installed_packs(state: Any, user_id: str) -> list[dict[str, Any]]:
    """Installed packs with their health: node_count vs the node_ids the
    install record expected, and orphans (record present, nodes gone —
    the user deleted them out-of-band)."""
    store_for = state.user_ctx.store_for(user_id)
    nodes = CustomNodeStore(store_for).list()
    by_pack: dict[str, list] = {}
    for e in nodes:
        if e.get("pack"):
            by_pack.setdefault(e["pack"], []).append(e)
    records = store_for.get_setting("hub.installed") or {}
    packs: list[dict[str, Any]] = []
    seen: set[str] = set()
    for pack_id, entries in by_pack.items():
        rec = records.get(pack_id) or {}
        present = {e["node_id"] for e in entries}
        expected = rec.get("node_ids") or []
        packs.append({
            "id": pack_id,
            "version": rec.get("version"),
            "installed_at": rec.get("installed_at"),
            "node_count": len(entries),
            "expected": len(expected) or len(entries),
            "missing": sum(1 for n in expected if n not in present),
            "nodes": [{"node_id": e["node_id"], "title": e.get("title"),
                       "language": e.get("language")} for e in entries],
        })
        seen.add(pack_id)
    # a record with zero surviving nodes means the user deleted the
    # pack's nodes out-of-band — surface it as an orphan instead of
    # silently dropping it, so the UI can warn and offer a force-remove
    for pack_id, rec in records.items():
        if pack_id in seen:
            continue
        expected = rec.get("node_ids") or []
        packs.append({
            "id": pack_id,
            "version": rec.get("version"),
            "installed_at": rec.get("installed_at"),
            "node_count": 0,
            "expected": len(expected),
            "missing": len(expected),
            "orphaned": True,
            "nodes": [],
        })
    return packs


def verify_pack(state: Any, user_id: str, pack_id: str) -> dict[str, Any]:
    """Is every node this pack promised actually in the local palette?
    Compares the install record's node_ids with the CustomNodeStore —
    the check the agent runs after an install before wiring nodes."""
    store_for = state.user_ctx.store_for(user_id)
    entries = [e for e in CustomNodeStore(store_for).list()
               if e.get("pack") == pack_id]
    present = {e["node_id"] for e in entries}
    rec = (store_for.get_setting("hub.installed") or {}).get(pack_id) or {}
    expected = list(rec.get("node_ids") or [])
    missing = [n for n in expected if n not in present]
    extra = sorted(present - set(expected)) if expected else []
    return {
        "pack": pack_id,
        "tracked": bool(rec),
        "version": rec.get("version"),
        "installed": len(entries),
        "expected": len(expected) or len(entries),
        "missing": missing,
        "extra": extra,
        "ok": bool(entries) and not missing,
    }


# -- write side ----------------------------------------------------------------


def uninstall_pack(state: Any, user_id: str, pack_id: str) -> dict[str, Any]:
    """Drop a pack's nodes. The record's node_ids alone miss entries the
    user re-added or that predate the record, so the pack tag is swept
    too."""
    hub = HubClient(state, user_id)
    records = hub.installed()
    rec = records.pop(pack_id, None)
    store = CustomNodeStore(hub.store())
    removed = 0
    if rec:
        for nid in rec.get("node_ids", []):
            if store.delete(nid):
                removed += 1
    for e in store.list():
        if e.get("pack") == pack_id and store.delete(e["node_id"]):
            removed += 1
    if rec is not None:
        hub.set_installed(records)
    if removed:
        # same mirror as hub.install — a palette that only reloads on
        # mount keeps offering nodes their pack no longer owns
        bus = getattr(state, "bus", None)
        if bus is not None:
            try:
                bus.publish("hub.uninstall",
                            {"pack": pack_id, "removed": removed},
                            owner=user_id)
            except Exception:
                pass
    return {"pack": pack_id, "removed": removed}


async def _read_install_script(hub: HubClient,
                               pack_id: str) -> str:
    """The pack's shipped installer, if any — `install.sh` at the repo
    root or under `files/` (the corpus convention)."""
    for path in ("install.sh", "files/install.sh"):
        try:
            f = await hub.get_install(f"/v1/packages/{pack_id}/file",
                                      params={"path": path})
        except HTTPException:
            continue
        text = str((f or {}).get("content") or "")
        if text:
            return text
    return ""


async def install_pack(
    state: Any,
    user: Any,
    pack_id: str,
    version: str | None = None,
    progress: Progress = None,
    on_job: Callable[[str], None] | None = None,
    nodes_only: bool = False,
) -> dict[str, Any]:
    """Install a published pack. Returns the same shape the HTTP route
    always returned, plus `nodes` (the ids that landed). `on_job` fires
    per provisioning job id as it's submitted — callers tracking live
    state (INSTALLS) use it so status readers see job output while the
    install is still running."""
    hub = HubClient(state, user.id)
    _log(progress, f"fetch {pack_id}" + (f"@{version}" if version else ""))
    # Install GETs use INSTALL_TIMEOUT — nodes?full=1 is the hot path
    # that used to ReadTimeout under hub publish load.
    detail = await hub.get_install(f"/v1/packages/{pack_id}") or {}
    _log(progress, "fetch nodes")
    nodes = ((await hub.get_install(
        f"/v1/packages/{pack_id}/nodes",
        params={"full": "1"},
    )) or {}).get("nodes") or []
    if not nodes:
        raise HTTPException(422, "pack has no nodes")

    _log(progress, f"validate {len(nodes)} node(s)")
    report = validate_pack({"pack": pack_id, "nodes": nodes})
    healthy = [n for n in report["nodes"] if n["ok"]]
    skipped = [n["node_id"] for n in report["nodes"] if not n["ok"]]
    _log(progress, f"validated: {len(healthy)} ok, {len(skipped)} skipped")

    # provisioning BEFORE nodes land — declared `environment` is the
    # contract; a shipped install.sh runs as a tracked job when no env
    # is declared. A pack whose env can't be built shouldn't half-install
    install_sh = await _read_install_script(hub, pack_id)
    env_decl = detail.get("environment")
    if nodes_only:
        # opt-out: land the validated nodes with their declared env only —
        # no conda env build, no install.sh run. For packs whose
        # provisioning is broken/unwanted on this host.
        _log(progress, "nodes only — environment setup skipped")
        prov = None
    else:
        _log(progress, "provision environment" if env_decl
             else ("provision install.sh" if install_sh
                   else "no environment"))
        prov = await provision_pack(_StateReq(state), user, pack_id,
                                    environment=env_decl,
                                    install_sh=install_sh,
                                    on_job=on_job)
    _log(progress, "land nodes")
    entries = entries_from_report(report, prov, pack_id)
    store = CustomNodeStore(hub.store())
    store.put_many(entries)

    version = version or detail.get("latest_version")
    records = hub.installed()
    records[pack_id] = {
        "version": version,
        "installed_at": time.time(),
        "node_ids": [e["node_id"] for e in entries],
        "nodes_only": bool(nodes_only),
    }
    hub.set_installed(records)

    # every install path lands here — UI, agent (INSTALLS wraps this and
    # publishes its own richer event), another window/device. One ws
    # event lets every connected palette refresh, same as
    # uninstall_pack's hub.uninstall below
    bus = getattr(state, "bus", None)
    if bus is not None:
        try:
            bus.publish("hub.install", {
                "pack": pack_id,
                "version": version,
                "status": "done",
                "installed": len(entries),
                "skipped": skipped,
                "environment": prov,
                "nodes_only": bool(nodes_only),
                "nodes": [e["node_id"] for e in entries],
            }, owner=getattr(user, "id", None))
        except Exception:
            pass

    # telemetry — fire-and-forget; an unreachable counter must not fail
    # a completed install
    try:
        await hub.call("POST", f"/v1/packages/{pack_id}/download")
    except HTTPException:
        pass
    _log(progress, f"done — {len(entries)} node(s) installed")
    return {
        "pack": pack_id, "version": version,
        "installed": len(entries),
        "skipped": skipped,
        "nodes_only": bool(nodes_only),
        "environment": prov,
        "report": report,
        "nodes": [e["node_id"] for e in entries],
    }


async def install_local_pack(state: Any, user: Any,
                             name: str) -> dict[str, Any]:
    """Install a local draft — identical pipeline, no sign-in, pack id
    `local:<name>` so these entries stay distinguishable."""
    store_for = state.user_ctx.store_for(user.id)
    draft = LocalPackageStore(store_for).detail(name)
    if draft is None:
        raise HTTPException(404, "local package not found")
    nodes = draft["nodes"]
    if not nodes:
        raise HTTPException(422, "pack has no nodes")
    pack_id = f"local:{name}"
    report = validate_pack({"pack": pack_id, "nodes": nodes})
    prov = await provision_pack(_StateReq(state), user, pack_id,
                                environment=draft.get("environment"),
                                install_sh=draft.get("install_sh") or "")
    entries = entries_from_report(report, prov, pack_id)
    CustomNodeStore(store_for).put_many(entries)
    # same palette-refresh mirror as install_pack — local installs go
    # through the same UI wait path, but other windows only learn via ws
    bus = getattr(state, "bus", None)
    if bus is not None:
        try:
            bus.publish("hub.install", {
                "pack": pack_id,
                "version": None,
                "status": "done",
                "installed": len(entries),
                "skipped": [n["node_id"] for n in report["nodes"]
                            if not n["ok"]],
                "environment": prov,
                "nodes": [e["node_id"] for e in entries],
            }, owner=getattr(user, "id", None))
        except Exception:
            pass
    return {
        "pack": pack_id, "version": None,
        "installed": len(entries),
        "skipped": [n["node_id"] for n in report["nodes"] if not n["ok"]],
        "environment": prov,
        "report": report,
        "nodes": [e["node_id"] for e in entries],
    }


async def readme(state: Any, user_id: str, pack_id: str) -> str:
    """A pack's README — the pack's own usage guide (ports, env, quirks).
    Treat it as the skill for that pack's nodes."""
    data = await HubClient(state, user_id).get(
        f"/v1/packages/{pack_id}/readme") or {}
    return str(data.get("readme") or data.get("content") or "")


# -- background installs -------------------------------------------------------


class Installs:
    """In-flight agent installs. Provisioning is minutes-scale, so the
    tool returns a handle immediately and the agent polls — the same
    detached-run invariant `runbook_op` uses.

    Keyed by install id, scoped by owner: one user's status can never
    read another's. Terminal entries are pruned on insert (bounded)."""

    KEEP = 40

    def __init__(self) -> None:
        self._jobs: dict[str, dict[str, Any]] = {}
        self._futures: dict[str, Any] = {}
        self._lock = threading.Lock()

    def _prune(self) -> None:
        done = [k for k, v in list(self._jobs.items())
                if v["status"] != "running"]
        for k in done[:max(0, len(self._jobs) - self.KEEP)]:
            self._jobs.pop(k, None)
            self._futures.pop(k, None)

    def _running(self, pack_id: str, owner: str) -> dict[str, Any] | None:
        rows = [e for e in self._jobs.values()
                if e["status"] == "running" and e["pack"] == pack_id
                and e["owner"] == owner]
        return max(rows, key=lambda e: e["started_at"]) if rows else None

    def start(self, state: Any, user: Any, pack_id: str,
              version: str | None = None,
              nodes_only: bool = False) -> dict[str, Any]:
        """Schedule the install and return its handle. Runs on the app
        loop when one is bound (pkg jobs create tasks there); a plain
        thread otherwise, which only ever happens outside a server.

        One install per (owner, pack) at a time: a retry while one is
        in flight gets the live handle back — not a second install.sh /
        env build racing the first on the same env."""
        with self._lock:
            running = self._running(pack_id, user.id)
            if running is not None:
                return self.public(running)
            install_id = f"hubinst_{uuid.uuid4().hex[:10]}"
            entry: dict[str, Any] = {
                "install_id": install_id,
                "pack": pack_id,
                "version": version,
                "nodes_only": nodes_only,
                "owner": user.id,
                "status": "running",
                "phase": "fetch",
                "started_at": time.time(),
                "finished_at": None,
                "log": [],
                "installed": 0,
                "skipped": [],
                "environment": None,
                "nodes": [],
                "error": None,
                "jobs": [],
            }
            self._jobs[install_id] = entry

        bus = getattr(state, "bus", None)

        def _publish() -> None:
            # hub.install over /ws — the frontend mirrors agent installs
            # into the same rail indicator + log dialog a UI install gets
            if bus is None:
                return
            try:
                bus.publish("hub.install", self.public(entry),
                            owner=user.id)
            except Exception:
                pass

        def progress(line: str) -> None:
            # phase is the latest step — "what is it doing right now" for
            # a poller that has no time to read the whole log
            entry["log"].append(f"{time.strftime('%H:%M:%S')} {line}")
            entry["phase"] = line
            del entry["log"][:-200]
            _publish()

        _publish()   # "started" — the live phase lines follow

        def on_job(job_id: str) -> None:
            # provisioning submits pkg jobs while the install runs —
            # register them live so install_status's log tail stitches
            # job output DURING the install, not only after it settles
            if job_id not in entry["jobs"]:
                entry["jobs"].append(job_id)
            _publish()

        async def run() -> dict[str, Any]:
            try:
                out = await install_pack(state, user, pack_id, version,
                                         progress=progress, on_job=on_job,
                                         nodes_only=nodes_only)
            except HTTPException as e:
                # provisioning failures carry {message, job(s), log_tail} —
                # keep the ids so install_log_tail can stitch the job's
                # log for install_status calls that come after the failure
                detail = e.detail if isinstance(e.detail, dict) else {}
                err: dict[str, Any] = {
                    "code": str(e.status_code),
                    "message": str(detail.get("message") or e.detail)}
                if detail.get("log_tail"):
                    err["log_tail"] = [str(x) for x in detail["log_tail"]]
                for j in detail.get("jobs") or (
                        [detail["job"]] if detail.get("job") else []):
                    if j not in entry["jobs"]:
                        entry["jobs"].append(j)
                entry.update(status="failed", finished_at=time.time(),
                             error=err)
            except Exception as e:  # noqa: BLE001 — surfaced to the agent
                entry.update(status="failed", finished_at=time.time(),
                             error={"code": "op_failed",
                                    "message": f"{type(e).__name__}: {e}"})
            else:
                entry.update(status="done", finished_at=time.time(),
                             installed=out["installed"],
                             skipped=out["skipped"],
                             environment=out["environment"],
                             nodes=out["nodes"])
                jobs = (out.get("environment") or {}).get("jobs") or []
                for j in jobs:
                    if j not in entry["jobs"]:
                        entry["jobs"].append(j)
                # the record is written by install_pack — keep the
                # resolved version visible even when the caller omitted it
                entry["version"] = out["version"]
            _publish()
            return entry

        loop = getattr(getattr(state, "bus", None), "loop", None)
        if loop is not None and loop.is_running():
            self._futures[install_id] = asyncio.run_coroutine_threadsafe(
                run(), loop)
        else:  # no server loop (unit tests, CLI) — plain thread
            def _thread() -> None:
                try:
                    asyncio.run(run())
                except Exception:
                    pass

            t = threading.Thread(target=_thread, daemon=True,
                                 name=f"hub-install-{install_id}")
            t.start()
            self._futures[install_id] = t
        self._prune()
        return self.public(entry)

    @staticmethod
    def public(entry: dict[str, Any]) -> dict[str, Any]:
        return {k: v for k, v in entry.items() if k != "owner"}

    def get(self, install_id: str, owner: str | None = None
            ) -> dict[str, Any] | None:
        e = self._jobs.get(install_id)
        if e is None or (owner is not None and e["owner"] != owner):
            return None
        return e

    def for_pack(self, pack_id: str, owner: str | None = None
                 ) -> dict[str, Any] | None:
        """Newest install of a pack — lets the agent ask about "the
        install I started" without tracking an id."""
        rows = [e for e in self._jobs.values()
                if e["pack"] == pack_id
                and (owner is None or e["owner"] == owner)]
        return max(rows, key=lambda e: e["started_at"]) if rows else None

    def list(self, owner: str | None = None) -> list[dict[str, Any]]:
        rows = [e for e in self._jobs.values()
                if owner is None or e["owner"] == owner]
        return [self.public(e)
                for e in sorted(rows, key=lambda e: -e["started_at"])]

    def wait(self, install_id: str, timeout_s: float | None = 180.0,
             owner: str | None = None) -> dict[str, Any] | None:
        """Block until the install settles or the timeout expires — the
        caller (a tool thread) polls the result either way. None waits
        for the terminal state however long provisioning takes."""
        e = self.get(install_id, owner)
        if e is None:
            return None
        fut = self._futures.get(install_id)
        if fut is not None and e["status"] == "running":
            try:
                if isinstance(fut, threading.Thread):
                    fut.join(timeout_s)
                else:
                    fut.result(timeout_s)
            except Exception:
                pass
        return self.public(e)


INSTALLS = Installs()


def install_log_tail(state: Any, user_id: str,
                     entry: dict[str, Any]) -> list[str]:
    """Provisioning output (conda/pip/install.sh) lives in pkg jobs, not
    in the install handle — stitch the tails in so one status call
    answers 'what is it doing right now'."""
    lines = list(entry.get("log") or [])
    svc = getattr(state, "pkg_jobs", None)
    if svc is None:
        return lines
    for job_id in entry.get("jobs") or []:
        job = svc.get(str(job_id), user_id)
        if job is None:
            continue
        tail = list(getattr(job, "log", []) or [])[-LOG_TAIL:]
        lines.append(f"-- job {job_id} ({job.status}) --")
        lines.extend(str(x) for x in tail)
    return lines


__all__ = [
    "INSTALLS", "Installs", "entries_from_report", "install_local_pack",
    "install_log_tail", "install_pack", "installed_packs", "readme",
    "uninstall_pack", "user_lite", "verify_pack",
]
