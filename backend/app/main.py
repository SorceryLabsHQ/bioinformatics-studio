# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Sorcery Studios backend — worker entrypoint.

One process = one workspace = one user. In server deployments the
supervisor spawns one of these per user (per Linux UID); on desktop this
is the bundled sidecar. The architecture contract:

  - commit-before-broadcast: writes persist before events emit
  - runs outlive sessions: detached runs survive disconnects
  - every gated action passes policy.decide()
"""

import asyncio
import logging
import os
import signal
from contextlib import asynccontextmanager

from fastapi import Depends, FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware

from fastapi.responses import JSONResponse

from .routes import agent, collab, profile, settings, storage, terminal
from .core.boot import BOOT_NONCE
from .routes.agent import routines_router
from .routes.audit import audit_router
from .routes.auth import auth_router
from .routes.files import files_router, notebook_db_router, workspaces_router
from .routes.higlass import router as higlass_router
from .routes.spatial import router as spatial_router
from .routes.notifications import router as notifications_router
from .routes.rune import router as rune_router
from .routes.hub import router as hub_router
from .routes.integrations import router as integrations_router
from .routes.packages import packages_router
from .routes.policy import policy_router
from .routes.runs import runs_router
from .routes.orch import orch_router
from .routes.secrets import secrets_router
from .routes.spells import router as spells_router
from .routes.system import system_router
from .routes import remote as remote_routes
from . import deps
from .deps import verify_token
from .core.audit import AuditLog
from .core.bus import EventBus
from .core.config import Config
from .core.desktop import app_version, desktop_mode
from .core import capabilities, endpoints
from .core.policy import PolicyEngine
from .core.store import Store
from .files.errors import FileError
from .files.service import FileService
from .files.watcher import WatcherService
from .files.workspaces import WorkspaceManager
from .hub.orgs import OrgService
from .hub.runs import RunService
from .hub.userctx import UserContext
from .packages.jobs import PkgJobService
from .packages.service import PackageService
from .hub.secrets import SecretService
from .hub.sessions import SessionService
from .hub.store import HubStore
from .hub.users import UserService
from .routes.terminal.service import TerminalService


@asynccontextmanager
async def lifespan(app: FastAPI):
    app.state.config = Config()
    app.state.capabilities = capabilities.probe(app.state.config)
    app.state.store = Store(app.state.config.data_dir)
    app.state.bus = EventBus()
    app.state.bus.bind(asyncio.get_running_loop())
    app.state.workspaces = WorkspaceManager(app.state.store)
    app.state.watcher = WatcherService(app.state.bus)
    app.state.files = FileService(app.state.workspaces)

    # admin scope — hub.db: identity, sessions, orgs, policy, secrets,
    # audit. Physically separate from the per-user store (foundations §3).
    app.state.hub = HubStore(app.state.config.data_dir)
    app.state.audit = AuditLog(app.state.hub)
    app.state.users = UserService(app.state.hub)
    app.state.sessions = SessionService(app.state.hub, app.state.bus)
    app.state.orgs = OrgService(app.state.hub)
    app.state.secrets = SecretService(app.state.hub, app.state.config.data_dir)
    app.state.policy = PolicyEngine(app.state.hub, app.state.orgs, app.state.audit)
    app.state.runs = RunService(app.state.hub, app.state.bus)
    app.state.pkg_jobs = PkgJobService(
        app.state.bus, app.state.config.data_dir, app.state.audit)
    app.state.packages = PackageService(
        app.state.pkg_jobs, app.state.config.data_dir)
    # per-user isolation — stores/workspaces/files resolve per request;
    # the global store above is deployment-level state only
    app.state.user_ctx = UserContext(app.state.config.data_dir, app.state.watcher,
                                 os_lookup=app.state.users.get)
    # login backoff — fresh per startup so counters never survive a restart
    # per-user OrchestratorService cache — lazily filled by the orch router
    app.state.orchs = {}
    # the agent loop — providers + tool dispatch over the same services
    from .agent import build_runner
    app.state.agent_runner = build_runner(
        secrets=app.state.secrets,
        data_dir=app.state.config.data_dir)
    # routines: declared agents fired by schedule / file events /
    # mentions — started after the watcher so the folder registry and
    # bus are live; bound to the runner for agent_op routine ops
    from .agent.routine_scheduler import RoutineScheduler
    app.state.routine_scheduler = RoutineScheduler(app.state)
    app.state.agent_runner.routine_scheduler = app.state.routine_scheduler

    app.state.terminal = TerminalService(
        default_cwd=next(
            (str(f.path) for f in app.state.workspaces.list() if not f.missing),
            None,
        ),
        data_dir=app.state.config.data_dir,
    )
    # remote access peer — idle until Settings toggles it on; holds the
    # outbound /reg socket to the relay and executes tunneled requests
    # against this app
    from .core.remote_peer import RemotePeer
    app.state.remote = RemotePeer(
        app.state.config.data_dir, config=app.state.config)
    # resume turns orphaned by a shutdown/crash — their exec claims
    # survived in the per-user stores; repeated failures terminalise
    from .routes.agent.service import recover_turns
    recovered = recover_turns(app.state)
    if recovered:
        logging.getLogger(__name__).info(
            "resumed %d orphaned agent turn(s)", recovered)
    app.state.watcher.start()
    for folder in app.state.workspaces.list():
        if not folder.missing:
            app.state.watcher.watch(folder)
    # routines sweep: orphan runs settle, missed schedules fire once
    # (boot_catchup), the bus consumer + tick start consuming
    app.state.routine_scheduler.start()

    # live stats push — the terminal toolbar's CPU/RAM/IP cells ride the
    # existing /ws channel (system.stats events).
    # Gated on subscribers: no connected client → no sampling.
    async def stats_ticker() -> None:
        from .routes.system.system_router import collect_stats

        while True:
            await asyncio.sleep(2)
            if app.state.bus.has_subscribers():
                try:
                    app.state.bus.publish(
                        "system.stats",
                        collect_stats(app.state.config.data_dir),
                    )
                except Exception:
                    pass  # psutil can fail on odd hosts — skip the tick

    ticker = asyncio.create_task(stats_ticker())

    # labs account liveness — deleted accounts get their sessions
    # revoked within ~15min instead of living out the 12h TTL
    from .core.labs_liveness import LabsLiveness
    app.state.liveness = LabsLiveness(app.state)
    app.state.liveness.start()

    # hosted-pot self-termination — potctl stamps SORCERY_POT_TTL_S at
    # boot. If the provisioner dies, this is the compute's own kill
    # switch so an expired pot can't run (and bill) forever. SIGTERM
    # lets uvicorn drain instead of a hard os._exit. The control plane
    # still owns the record: potPoll's reaper marks the doc stopped and
    # posts usage on its next healthy poll.
    pot_ttl = int(os.environ.get("SORCERY_POT_TTL_S", "0") or 0)
    pot_ttl_task = None
    if pot_ttl > 0:
        async def _pot_ttl_watchdog() -> None:
            await asyncio.sleep(pot_ttl)
            logging.getLogger(__name__).warning(
                "pot TTL %ss reached — self-terminating", pot_ttl)
            os.kill(os.getpid(), signal.SIGTERM)
        pot_ttl_task = asyncio.create_task(_pot_ttl_watchdog())

    yield
    if pot_ttl_task is not None:
        pot_ttl_task.cancel()
    ticker.cancel()
    await app.state.liveness.stop()
    await app.state.remote.stop(revoke=False)   # process shutdown is not the user signing off
    app.state.routine_scheduler.stop()
    app.state.agent_runner.stop()
    for svc in app.state.orchs.values():
        svc.shutdown()
    app.state.terminal.shutdown()
    app.state.watcher.stop()


class _ConfigCORS(CORSMiddleware):
    """Origins resolved per-request from the lifespan-owned Config —
    resolving at import would crash startup on a bad SORCERY_ENV and
    ignore app.state.config."""

    async def __call__(self, scope, receive, send):
        if scope["type"] == "http" and hasattr(
                scope["app"].state, "config"):
            self.allow_origins = list(endpoints.resolve(
                scope["app"].state.config).cors_origins)
        await super().__call__(scope, receive, send)


app = FastAPI(title="sorcery-studio-backend", lifespan=lifespan)
app.add_middleware(
    _ConfigCORS,
    # vite dev origin(s) — SORCERY_CORS_ORIGINS / config.json endpoints
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)
# Outermost middleware: Host-header validation — the structural
# DNS-rebinding kill. A rebound browser connection can reach the
# loopback worker, but the Host header always carries the attacker's
# own domain, which is never in the allowlist (loopback names/IPs +
# this machine's own names; extras via SORCERY_HOST_ALLOWLIST or
# config.json security.allowed_hosts). See core/hostcheck.py.
from .core.hostcheck import HostCheckMiddleware

app.add_middleware(HostCheckMiddleware)


app.include_router(settings.router)
app.include_router(storage.router)
app.include_router(profile.router)
app.include_router(remote_routes.router)
app.include_router(agent.router)
app.include_router(rune_router)
app.include_router(routines_router.router)
app.include_router(workspaces_router)
app.include_router(files_router)
app.include_router(notebook_db_router)
app.include_router(system_router.router)
app.include_router(terminal.router)
app.include_router(auth_router.router)
app.include_router(policy_router.router)
app.include_router(secrets_router.router)
app.include_router(spells_router)
app.include_router(audit_router.router)
app.include_router(notifications_router)
app.include_router(runs_router.router)
app.include_router(hub_router)
app.include_router(integrations_router)
app.include_router(orch_router.router)
app.include_router(packages_router.router)
app.include_router(higlass_router)
app.include_router(collab.router)
app.include_router(spatial_router)


@app.exception_handler(FileError)
def file_error_handler(request: Request, exc: FileError) -> JSONResponse:
    return JSONResponse(
        {"detail": exc.detail, **exc.extra}, status_code=exc.status_code
    )


@app.exception_handler(PermissionError)
def permission_error_handler(request: Request, exc: PermissionError) -> JSONResponse:
    """A path the backend uid can't touch (chmod'd dir, mounted
    read-only volume) must not surface as an unhandled 500."""
    return JSONResponse(
        {"detail": f"permission denied: {exc.filename or exc}"},
        status_code=403,
    )


@app.get("/health")
def health() -> dict:
    return {"ok": True, "service": "sorcery-studio", "version": app_version(),
            "boot": BOOT_NONCE}


@app.websocket("/ws")
async def ws(ws: WebSocket, token: str = ""):
    """Session channel — events stream here; replay on reconnect.
    Ordering contract: a change commits to the store BEFORE its event
    is broadcast, so replayed state can never diverge from disk.
    Auth: same bearer token as REST, passed as ?token= (browser WS has
    no header channel)."""
    await ws.accept()
    verified = verify_token(ws, token)
    if not verified:
        await ws.close(code=4401)
        return
    user_id = verified["user_id"]
    user = ws.app.state.users.get(user_id)
    is_admin = bool(user and user.get("is_admin"))
    queue = ws.app.state.bus.subscribe()

    async def pump() -> None:
        while True:
            ev = await queue.get()
            # owner-tagged events go only to their owner (admins see all —
            # the admin logs view needs cross-user run events)
            owner = ev.get("owner")
            if owner is not None and owner != user_id and not is_admin:
                continue
            # session revoked under us — kick immediately, don't wait
            # for the 12h expiry or the next REST 401
            if ev.get("type") == "session.revoked" and (
                ev.get("data", {}).get("user_id") == user_id
            ):
                await ws.close(code=4401)
                return
            await ws.send_json(ev)

    pump_task = asyncio.create_task(pump())
    try:
        while True:
            await ws.receive_text()  # TODO: protocol dispatch (client -> server)
    except WebSocketDisconnect:
        pass
    except Exception:
        pass  # binary frame / malformed — drop the connection either way
    finally:
        pump_task.cancel()
        ws.app.state.bus.unsubscribe(queue)


@app.post("/policy/decide")
def policy_decide(
    request: Request,
    actor: str | None = None,
    action: str = "",
    resource: str = "*",
    user: "deps.CurrentUser" = Depends(deps.require_auth),
) -> dict:
    """The one funnel. allow | deny | ask. (Compat shim — the real
    endpoint is POST /api/policy/decide on the policy router.)
    actor defaults to the caller; asking as someone else is admin-only —
    otherwise this is a policy oracle plus a forged-actor audit writer."""
    if actor and actor != user.id and not user.is_admin:
        raise HTTPException(403, "admin required to decide for others")
    return {"decision": request.app.state.policy.decide(actor or user.id, action, resource)}


# SPA catch-all — LAST, after every API/WS route: python -m app
# (serve()) exports SORCERY_SERVE_SPA before importing this module so
# the mount lands on BOTH the direct instance and uvicorn --reload's
# re-imported app.main:app. Bare `uvicorn app.main:app` under a
# supervisor never sets it → API only. Registered last so /health,
# /ws and /policy/* keep winning over the {full_path:path} catch-all.
if os.environ.get("SORCERY_SERVE_SPA"):
    from .spa import frontend_dir, mount_spa

    _spa_dir = frontend_dir()
    if _spa_dir:
        mount_spa(app, _spa_dir)
