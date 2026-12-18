# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Firebase callable-functions client — the ONLY path to shared
Firestore/Storage. Direct REST access is gone; every labs_* operation
on FirebaseVerifier delegates here.

Wire protocol (callable-over-HTTPS, same as the JS httpsCallable SDK):
  POST {base}/{name}   body {"data": <payload>}
  Authorization: Bearer <firebase id_token>
  → 200 {"result": ...} | error {"error": {"status", "message"}}

Base URL resolution (SORCERY_FUNCTIONS_URL wins):
  functions-aws — http://<host>:5101/<project>/us-central1
             (SORCERY_FUNCTIONS_EMULATOR_HOST overrides the host:port;
             inside the mesh compose sets the full URL to
             http://firebase:5101/demo-genome/us-central1)
  prod     — https://<region>-<project>.cloudfunctions.net
             (SORCERY_FUNCTIONS_REGION, default us-central1;
             api.sorcery-labs.com later — one URL, no client change)
"""

from __future__ import annotations

import os
from typing import Any

import httpx

_REGION = "us-central1"


class FunctionsError(Exception):
    """Callable returned an error status — .status carries the callable
    code (INVALID_ARGUMENT, NOT_FOUND, PERMISSION_DENIED, ...)."""

    def __init__(self, status: str, message: str):
        super().__init__(f"{status}: {message}")
        self.status = status


class FunctionsClient:
    def __init__(self, base_url: str) -> None:
        self.base = base_url.rstrip("/")

    @classmethod
    def from_config(cls, config: Any, project_id: str | None = None) -> "FunctionsClient | None":
        fb = (config.get("firebase") or {}) if config is not None else {}
        project = (
            project_id
            or os.environ.get("SORCERY_FIREBASE_PROJECT")
            or fb.get("project_id")
        )
        url = os.environ.get("SORCERY_FUNCTIONS_URL") or fb.get("functions_url")
        if not url:
            if not project:
                return None
            fn_host = (
                os.environ.get("SORCERY_FUNCTIONS_EMULATOR_HOST")
                or fb.get("functions_emulator_host")
            )
            emulated = bool(
                os.environ.get("SORCERY_FIREBASE_AUTH_EMULATOR_HOST")
                or fb.get("emulator_host")
            )
            if fn_host:
                url = f"http://{fn_host}/{project}/{_REGION}"
            elif emulated:
                url = f"http://127.0.0.1:5101/{project}/{_REGION}"
            else:
                region = os.environ.get("SORCERY_FUNCTIONS_REGION") or _REGION
                url = f"https://{region}-{project}.cloudfunctions.net"
        return cls(url)

    def call(self, name: str, data: Any = None, token: str | None = None) -> Any:
        headers = {"content-type": "application/json"}
        if token:
            headers["authorization"] = f"Bearer {token}"
        r = httpx.post(
            f"{self.base}/{name}",
            json={"data": data or {}},
            headers=headers,
            timeout=15.0,
        )
        try:
            body = r.json()
        except ValueError:
            r.raise_for_status()
            raise
        if "error" in body:
            err = body["error"] or {}
            raise FunctionsError(
                err.get("status", "UNKNOWN"), err.get("message", "callable failed")
            )
        r.raise_for_status()
        return body.get("result")
