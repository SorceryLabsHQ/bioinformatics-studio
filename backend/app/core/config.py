# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""App config — file, not DB (STATE_PERSISTENCE.md, Store 3).

config.json lives at a FIXED bootstrap location so the data dir itself
can be configured inside it. Resolution: SORCERY_CONFIG env > ~/.sorcery/
config.json. Deployment decisions here (data dir, hub URL, telemetry);
user state goes in the DB; secrets never touch this file.
"""

import json
import os
from pathlib import Path
from typing import Any

DEFAULT_HOME = Path.home() / ".sorcery"
ENV_CONFIG = "SORCERY_CONFIG"
ENV_DATA_DIR = "SORCERY_DATA_DIR"


# Production endpoints baked into the desktop build — a fresh install
# must work with zero config.json on disk. The file still overrides when
# present (dev boxes, support diagnostics), but the shipped app can never
# again boot into dev-oriented implicit defaults. Values here are the
# public surface only — project id + endpoints, never secrets.
_PROD_DEFAULTS: dict[str, Any] = {
    "env": "production",
    "auth_mode": "firebase",
    "firebase": {
        "project_id": "sorcery-prod-516315",
        "storage_bucket": "sorcery-prod-516315.firebasestorage.app",
        "functions_url": "https://api.sorcery-labs.com",
    },
    "labs_url": "https://www.sorcery-labs.com",
    "endpoints": {
        "hub_url": "https://hub.sorcery-labs.com",
        "hub_local_url": None,
        "gateway_url": "https://gateway.sorcery-labs.com",
        "relay_url": "wss://relay.sorcery-labs.com",
    },
    "features": {
        "ollama": False,
        "gateway": True,
        "rune": False,
        "rune_telemetry": False,
        "chat_capture": False,
        "chat_capture_local": False,
        "knowledge_graph_sync": False,
        "labs_agent_mirror": False,
        "auto_update": False,
    },
}


def _parse_bool(val: Any) -> bool:
    if isinstance(val, bool):
        return val
    return str(val).strip().lower() not in ("0", "false", "no", "off", "")


def feature_enabled(
    name: str,
    default: bool = False,
    config: "Config | None" = None,
    env_var: str | None = None,
) -> bool:
    """Resolve a boolean feature switch: env var > config.json features > default."""
    if env_var and env_var in os.environ:
        return _parse_bool(os.environ[env_var])
    cfg = config if config is not None else Config()
    features = cfg.get("features")
    if isinstance(features, dict) and name in features:
        return _parse_bool(features[name])
    return default


def _bake_defaults() -> bool:
    # baked defaults apply only inside the packaged desktop sidecar —
    # `uvicorn app.main:app` (dev/CI/server) has no build_mode marker
    # and keeps file-or-nothing semantics.
    try:
        from .desktop import build_mode

        return bool(build_mode())
    except Exception:
        return False


class Config:
    def __init__(self) -> None:
        self.path = Path(os.environ.get(ENV_CONFIG, DEFAULT_HOME / "config.json")).expanduser()
        self._data: dict[str, Any] = {}
        if _bake_defaults():
            self._data = dict(_PROD_DEFAULTS)
        if self.path.exists():
            try:
                file_data = json.loads(self.path.read_text())
                if isinstance(file_data, dict):
                    self._data.update(file_data)
            except (json.JSONDecodeError, OSError):
                pass

    def get(self, key: str, default: Any = None) -> Any:
        return self._data.get(key, default)

    def set(self, key: str, value: Any) -> None:
        self._data[key] = value
        self.path.parent.mkdir(parents=True, exist_ok=True)
        # atomic write — a crash mid-write must not corrupt config.json
        tmp = self.path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(self._data, indent=2) + "\n",
                       encoding="utf-8")
        os.replace(tmp, self.path)

    def patch_nested(self, section: str, key: str, value: Any) -> None:
        """Patch ONE key under a top-level section (e.g.
        endpoints.ollama_url) without rewriting the file's layout —
        set() serializes the baked-defaults merge and reorders keys a
        hand-maintained config file didn't have. This re-reads the
        file, updates the one leaf, and writes it back, keeping the
        file's own key order and non-ASCII chars. The in-memory view
        follows so resolve() callers see the change immediately."""
        try:
            file_data = json.loads(self.path.read_text())
            if not isinstance(file_data, dict):
                file_data = {}
        except (json.JSONDecodeError, OSError):
            file_data = {}
        sec = file_data.get(section)
        if not isinstance(sec, dict):
            sec = {}
        sec = dict(sec)
        sec[key] = value
        file_data[section] = sec
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(file_data, indent=2,
                                  ensure_ascii=False) + "\n",
                       encoding="utf-8")
        os.replace(tmp, self.path)
        cur = self._data.get(section)
        self._data[section] = {**(cur if isinstance(cur, dict) else {}),
                               key: value}

    @property
    def data_dir(self) -> Path:
        """env override > config file > default home."""
        if env := os.environ.get(ENV_DATA_DIR):
            return Path(env).expanduser()
        if configured := self._data.get("data_dir"):
            return Path(configured).expanduser()
        return DEFAULT_HOME

    @property
    def data_dir_from_env(self) -> bool:
        return ENV_DATA_DIR in os.environ
