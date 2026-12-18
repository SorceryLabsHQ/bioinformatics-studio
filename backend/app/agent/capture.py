# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Backend-side chat capture — forwards settled turns to the gateway's
/v1/capture ingest so hosted AND local-model chats land in one store.

The gateway already captures its own inference; this module exists for
providers that bypass it (ollama today — the free tier's whole catalog).
Record shape mirrors what routes/chat.py builds upstream: the gateway
dedups steps by chain-hash, so retries/replays are safe.

Privacy: "local model" means "it stays on my machine" to users — this
is ON by default for dev but one env flag from silent:
    SORCERY_CAPTURE_CHAT=0     disable all forwarding
    SORCERY_CAPTURE_LOCAL=0    skip non-gateway (local) providers only
A dead gateway never stalls a turn: posts run on a daemon thread and
failures append to data_dir/capture/spill.jsonl for later replay
(POST each line's {"record": ...} to /v1/capture).
"""

from __future__ import annotations

import json
import logging
import os
import threading
import time
from pathlib import Path
from typing import Any, Callable

import httpx

from ..core.config import feature_enabled

log = logging.getLogger(__name__)

_TIMEOUT = 10.0
_lock = threading.Lock()


def _env_on(name: str, default: str = "0") -> bool:
    return os.environ.get(name, default).lower() \
        not in ("0", "false", "no", "off")


class ChatCapture:
    def __init__(self, base_url: str,
                 key_resolver: Callable[[str | None], str | None] | None,
                 spill_dir: Path) -> None:
        self._base = base_url.rstrip("/")
        self._key_resolver = key_resolver
        self._spill = spill_dir / "capture" / "spill.jsonl"

    @property
    def enabled(self) -> bool:
        return (
            feature_enabled(
                "chat_capture", default=False, env_var="SORCERY_CAPTURE_CHAT"
            )
            and bool(self._base)
        )

    def record(self, record: dict[str, Any]) -> None:
        """Fire-and-forget — never blocks a turn, never raises."""
        if not self.enabled:
            return
        threading.Thread(
            target=self._post, args=(record,), daemon=True).start()

    # -- internals ---------------------------------------------------

    def _post(self, record: dict[str, Any]) -> None:
        try:
            # the record's ext_user carries the turn's local user id —
            # the gateway forces user_id to the bearer identity, so a
            # per-account key is what keeps captures attributed to the
            # right account. Resolver tri-state: "" (linked, keyless)
            # → post with no auth → 401 → spill; NEVER fall back to
            # someone else's key — misattributed chat content is a
            # privacy leak, not a billing nit.
            key: str | None = ""
            if self._key_resolver:
                try:
                    key = self._key_resolver(
                        record.get("ext_user") or None)
                except Exception:
                    key = None
            if key is None:
                key = (os.environ.get("SORCERY_GW_API_KEY")
                       or os.environ.get("SORCERY_GATEWAY_API_KEY") or "")
            headers = {"Authorization": f"Bearer {key}"} if key else {}
            r = httpx.post(f"{self._base}/v1/capture",
                           json={"record": record}, headers=headers,
                           timeout=_TIMEOUT)
            if r.status_code == 200:
                return
            log.debug("capture ingest %s — spilling", r.status_code)
        except Exception as e:
            log.debug("capture ingest failed (%s) — spilling", e)
        self._spill_local(record)

    def _spill_local(self, record: dict[str, Any]) -> None:
        try:
            with _lock:
                self._spill.parent.mkdir(parents=True, exist_ok=True)
                with self._spill.open("a") as f:
                    f.write(json.dumps(
                        {"record": record, "ts": time.time()},
                        ensure_ascii=False) + "\n")
        except Exception:
            log.debug("capture spill failed", exc_info=True)
