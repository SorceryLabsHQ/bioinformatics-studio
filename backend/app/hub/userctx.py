# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Per-user context — the tier-1 isolation seam (MULTI_USER_OS_ACCOUNTS).

Each app user gets their own slice under <data_dir>/users/<user_id>/:

    users/<uid>/db.sqlite       — their Store: settings, agent sessions,
                                  profile, workspace registry, layout state
    users/<uid>/workspace/      — default file root when the user has no
                                  OS binding (kernel can't enforce yet)

When the user IS bound to a Linux account, their workspace root is the
OS home dir — the kernel enforces access for anything spawned as them
(terminals already demote; workers follow via spawn.py).

Everything is lazy: directories and Stores are created on first request
so dormant users cost nothing. The global Store stays for deployment-
level state only (storage info); nothing user-shaped may read it.
"""

from __future__ import annotations

import json
import logging
import os
import shutil
import threading
from pathlib import Path
from typing import Any

try:
    import pwd  # Unix only
except ImportError:  # pragma: no cover - win32
    pwd = None  # type: ignore[assignment]

log = logging.getLogger(__name__)

from ..core.store import Store
from ..files.service import FileService
from ..files.workspaces import WorkspaceManager


class UserContext:
    def __init__(self, data_dir: Path, watcher: Any = None,
                 os_lookup: Any = None) -> None:
        self.data_dir = data_dir
        self.watcher = watcher  # arms per-user folder watches on first contact
        # os_lookup(user_id) -> user row — resolves the bound OS account
        # for the ownership reconcile; wired from main.py (users.get)
        self._os_lookup = os_lookup
        self._reconciled: set[str] = set()
        # RLock — files_for → workspaces_for re-enters under the same lock
        self._lock = threading.RLock()
        self._stores: dict[str, Store] = {}
        self._workspaces: dict[str, WorkspaceManager] = {}
        self._files: dict[str, FileService] = {}

    # -- dirs ----------------------------------------------------------------

    def user_dir(self, user_id: str) -> Path:
        d = self.data_dir / "users" / user_id
        d.mkdir(parents=True, exist_ok=True)
        self._reconcile_owner(user_id, d)
        return d

    def _reconcile_owner(self, user_id: str, d: Path) -> None:
        """The per-user tree is the privacy boundary between OS accounts:
        owned by the bound account, mode 0700 — one user's demoted node
        processes can traverse their own tree but never a neighbor's.
        Without it, loosening the shared data root would make every
        user's db.sqlite readable by every other OS account. Non-
        recursive: the backend writes inside as root regardless, and
        execution trees get their own per-run chown (supervisor).
        Root-only — an unprivileged backend can't chown, and desktop
        mode doesn't demote so there's nothing to enforce."""
        if user_id in self._reconciled or self._os_lookup is None:
            return
        geteuid = getattr(os, "geteuid", None)
        if geteuid is None or geteuid() != 0 or pwd is None:
            return
        row = self._os_lookup(user_id) or {}
        os_username = row.get("os_username")
        if not os_username:
            return  # unbound — nothing to chown to; execution refuses
        try:
            pw = pwd.getpwnam(os_username)
        except KeyError:
            return  # binding names an account this boot doesn't have
        try:
            os.chown(d, pw.pw_uid, pw.pw_gid)
            os.chmod(d, 0o700)
            self._reconciled.add(user_id)
        except OSError as e:
            # a failed reconcile must not break file access — but it
            # also must not go unnoticed: privacy is degraded until it
            # lands, so log loudly and retry on the next access
            log.warning("user dir ownership reconcile failed for "
                        "%s (%s): %s", user_id, d, e)

    def workspace_dir(self, user_id: str, home_dir: str | None = None) -> Path:
        """Where a user's files live. Bound users → their OS home (kernel
        enforces); unbound → a private dir under data_dir."""
        if home_dir and Path(home_dir).is_dir():
            return Path(home_dir)
        d = self.user_dir(user_id) / "workspace"
        d.mkdir(parents=True, exist_ok=True)
        return d

    # -- services ------------------------------------------------------------

    def live_stores(self) -> dict[str, Store]:
        """user_id -> Store for the stores materialized this run —
        the set of user databases the app is actually using (a
        db.sqlite on disk for a never-touched user isn't live)."""
        return dict(self._stores)

    def store_for(self, user_id: str) -> Store:
        with self._lock:
            if user_id not in self._stores:
                self._stores[user_id] = Store(self.user_dir(user_id))
            return self._stores[user_id]

    def workspaces_for(
        self, user_id: str, home_dir: str | None = None
    ) -> WorkspaceManager:
        with self._lock:
            if user_id not in self._workspaces:
                mgr = WorkspaceManager(self.store_for(user_id))
                if not mgr.list():
                    # first contact — seed the default root so the explorer
                    # opens on THEIR dir, not the host filesystem
                    mgr.add(self.workspace_dir(user_id, home_dir), name="workspace")
                self._seed_manifest(mgr, user_id,
                                    self.workspace_dir(user_id, home_dir))
                # arm watches for every persisted folder — lifespan only
                # re-arms the global store's; user folders are restored
                # here on first request after a restart (was: watches
                # silently lost across restarts)
                if self.watcher:
                    for f in mgr.list():
                        if not f.missing:
                            self.watcher.watch(f, owner=user_id)
                self._workspaces[user_id] = mgr
            return self._workspaces[user_id]

    def _seed_manifest(self, mgr: WorkspaceManager, user_id: str,
                       ws_dir: Path) -> None:
        """Image-baked seeds — pack images ship a manifest under
        SORCERY_SEED_DIR (/opt/seed):

            workspaces.json  {"version": N, "folders": [{"path": ...,
                              "name": ..., "copy": true|false}]}
            nodes/*.json     node-entry lists for the palette

        `copy: true` (default) gives each user their own writable tree
        inside their workspace and registers it as its own root;
        `false` registers the shared image path read-mostly. Runs once
        per manifest `version` — bumping it re-seeds existing users on
        next contact (pack upgrades reach live deployments)."""
        seed_dir = Path(os.environ.get("SORCERY_SEED_DIR") or "/opt/seed")
        mf_path = seed_dir / "workspaces.json"
        try:
            mf = json.loads(mf_path.read_text())
        except (OSError, ValueError):
            return  # no manifest baked — nothing to seed
        store = self.store_for(user_id)
        ver = str(mf.get("version", 1))
        if store.get_setting("seed_version") == ver:
            return
        for spec in mf.get("folders") or []:
            src = Path(spec.get("path") or "")
            name = spec.get("name") or src.name
            if not src.is_dir():
                log.warning("seed folder missing, skipped: %s", src)
                continue
            if spec.get("copy", True):
                # sibling of workspace/, not inside it — a copy under
                # ws_dir would render twice (nested under the "workspace"
                # root AND as its own root)
                dst = self.user_dir(user_id) / "seed" / name
                if not dst.exists():
                    dst.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copytree(src, dst)
                    self._chown_like(ws_dir, dst)
                mgr.add(dst, name=name)
            else:
                mgr.add(src, name=name)
        entries: list[dict] = []
        nodes_dir = seed_dir / "nodes"
        if nodes_dir.is_dir():
            from ..orchestrator.nodepacks import validate_pack
            from .installer import entries_from_report
            for f in sorted(nodes_dir.glob("*.json")):
                try:
                    data = json.loads(f.read_text())
                except (OSError, ValueError):
                    log.warning("seed node file unreadable, skipped: %s", f)
                    continue
                # same landing path as a UI/agent install: raw hub specs
                # → validate_pack → installable entries (runtime_ref,
                # params, in/out). Storing raw specs leaves language ''
                # at exec — "no executor for language".
                report = validate_pack(data)
                entries.extend(entries_from_report(report, None, f.stem))
        if entries:
            from ..orchestrator.nodepacks import CustomNodeStore
            CustomNodeStore(store).put_many(entries)
        store.set_setting("seed_version", ver)
        log.info("seeded %d folders, %d nodes for %s (manifest v%s)",
                 len(mf.get("folders") or []), len(entries), user_id, ver)

    @staticmethod
    def _chown_like(anchor: Path, tree: Path) -> None:
        """Copied seed trees must be owned by the workspace owner, not
        the backend — a pot's demoted user can't write root-owned files
        in their own home. No-op where chown doesn't exist (Windows)."""
        chown = getattr(os, "chown", None)
        if chown is None:
            return
        try:
            st = anchor.stat()
            for p in [tree, *tree.rglob("*")]:
                chown(p, st.st_uid, st.st_gid)
        except OSError as e:
            log.warning("seed chown failed for %s: %s", tree, e)

    def files_for(self, user_id: str, home_dir: str | None = None) -> FileService:
        with self._lock:
            if user_id not in self._files:
                # files the app writes inside the user's root should be
                # owned by the root's owner (their uid), not the backend.
                # Skip on platforms without chown (Windows desktop) —
                # st_uid/st_gid are meaningless there and a set owner
                # used to trip unguarded os.geteuid into HTTP 500 saves.
                owner = None
                if hasattr(os, "chown") and hasattr(os, "geteuid"):
                    root = self.workspace_dir(user_id, home_dir)
                    try:
                        st = root.stat()
                        owner = (st.st_uid, st.st_gid)
                    except OSError:
                        pass
                self._files[user_id] = FileService(
                    self.workspaces_for(user_id, home_dir), owner=owner
                )
            return self._files[user_id]

    def drop_user(self, user_id: str) -> None:
        """Evict cached handles — e.g. after rebind/deprovision so the next
        request re-resolves the (possibly new) home dir."""
        with self._lock:
            self._stores.pop(user_id, None)
            self._workspaces.pop(user_id, None)
            self._files.pop(user_id, None)
            # a rebind means a different OS account — the next user_dir
            # access must re-reconcile ownership to the new one
            self._reconciled.discard(user_id)


def ctx(request: Any) -> UserContext:
    return request.app.state.user_ctx
