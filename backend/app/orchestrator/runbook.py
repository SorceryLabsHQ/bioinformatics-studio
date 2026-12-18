# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Runbook graph model — the backend's view of a `.runbook` document.

Mirrors frontend model/types.ts: definition + layout only, edges address
`node.port`, unknown fields tolerated (forward-compat). Pure data — the
compiler consumes this, never raw JSON.
"""

from __future__ import annotations

import json
import secrets
import time
from datetime import datetime, timezone
from dataclasses import dataclass, field
from typing import Any

RUNBOOK_FORMAT = "sorcery-runbook"
RUNBOOK_FORMAT_VERSION = 2


def empty_runbook_doc(name: str = "") -> dict[str, Any]:
    """Canonical empty .runbook — the ONE generator of the on-disk
    envelope, mirroring frontend `emptyRunbook()` in model/types.ts.
    Anything that births a runbook (canvas_apply init, templates)
    goes through here so the format can't fork."""
    now = datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    return {
        "format": RUNBOOK_FORMAT,
        "format_version": RUNBOOK_FORMAT_VERSION,
        "id": f"rb_{int(time.time() * 1000):x}{secrets.token_hex(3)}",
        "name": name or "Untitled runbook",
        "meta": {"created": now, "modified": now, "author": "", "tags": []},
        "ports": "typed",
        "nodes": [],
        "edges": [],
        "view": {"pan": {"x": 0, "y": 0}, "zoom": 1},
        "schema_hints": {"execution_mode": "dag"},
    }


@dataclass
class RbPort:
    id: str
    dtype: str = "any"
    name: str = ""
    required: bool = False
    default: Any = None
    multi: bool = False
    role: str = ""
    raw: dict[str, Any] = field(default_factory=dict)


@dataclass
class RbNode:
    id: str
    ref: str = ""
    kind: str = "tool"          # tool | script | zone_input | zone_output
    label: str = ""
    params: dict[str, Any] = field(default_factory=dict)
    inputs: list[RbPort] = field(default_factory=list)
    outputs: list[RbPort] = field(default_factory=list)
    env: dict[str, Any] = field(default_factory=dict)
    resources: dict[str, Any] = field(default_factory=dict)
    on_fail: str = "fail_fast"
    retry: int = 0
    when: str = ""
    zone: str = ""
    raw: dict[str, Any] = field(default_factory=dict)


@dataclass
class RbEdge:
    id: str
    from_ref: str   # "node.port"
    to_ref: str     # "node.port"

    @property
    def src(self) -> tuple[str, str]:
        node, _, port = self.from_ref.partition(".")
        return node, port

    @property
    def dst(self) -> tuple[str, str]:
        node, _, port = self.to_ref.partition(".")
        return node, port


@dataclass
class BlueprintInterface:
    """A .blueprint's public face — which inner sockets are its ports and
    which inner params it exposes as its own knobs (FILE_FORMATS §blueprint)."""
    inputs: list[dict[str, Any]] = field(default_factory=list)    # [{id,dtype,maps_to}]
    outputs: list[dict[str, Any]] = field(default_factory=list)
    exposes: list[dict[str, Any]] = field(default_factory=list)   # [{id,maps_to,default}]


@dataclass
class RunbookDoc:
    """Parsed .runbook/.blueprint — the compile input."""
    path: str
    name: str = ""
    format: str = "sorcery-runbook"
    format_version: int = 2
    nodes: list[RbNode] = field(default_factory=list)
    edges: list[RbEdge] = field(default_factory=list)
    interface: BlueprintInterface = field(default_factory=BlueprintInterface)
    schema_hints: dict[str, Any] = field(default_factory=dict)
    # doc-level env defaults — the toolbar's interpreter select writes
    # {python_env: "conda:x", python: "/path/bin/python"} here; every
    # node inherits it unless its own env pins an interpreter
    env: dict[str, Any] = field(default_factory=dict)
    raw: dict[str, Any] = field(default_factory=dict)

    @property
    def is_blueprint(self) -> bool:
        return self.format == "sorcery-blueprint" or bool(
            self.interface.inputs or self.interface.outputs
        )


def parse_runbook(text_or_dict: str | dict[str, Any], path: str = "") -> RunbookDoc:
    """Tolerant parse — mirrors frontend parseRunbook: unknown subtrees
    normalize rather than fail; a malformed doc raises ValueError."""
    if isinstance(text_or_dict, str):
        try:
            raw = json.loads(text_or_dict) if text_or_dict.strip() else {}
        except json.JSONDecodeError as e:
            raise ValueError(f"not valid JSON: {e}")
    else:
        raw = dict(text_or_dict)
    if raw and not isinstance(raw, dict):
        raise ValueError("runbook is not a JSON object")

    nodes = [_parse_node(n, i) for i, n in enumerate(raw.get("nodes") or [])]
    edges = [e for e in (_parse_edge(x, i) for i, x in enumerate(raw.get("edges") or [])) if e]
    iface_raw = raw.get("interface") or {}

    return RunbookDoc(
        path=path or str(raw.get("path") or raw.get("name") or "runbook"),
        name=str(raw.get("name") or ""),
        format=str(raw.get("format") or "sorcery-runbook"),
        format_version=int(raw.get("format_version") or 1),
        nodes=nodes,
        edges=edges,
        interface=BlueprintInterface(
            inputs=list(iface_raw.get("in") or iface_raw.get("inputs") or []),
            outputs=list(iface_raw.get("out") or iface_raw.get("outputs") or []),
            exposes=list(iface_raw.get("exposes") or []),
        ),
        schema_hints=dict(raw.get("schema_hints") or {}),
        env=dict(raw.get("env") or {}),
        raw=raw,
    )


def _parse_port(p: Any) -> RbPort | None:
    if not isinstance(p, dict) or not isinstance(p.get("id"), str):
        return None
    return RbPort(
        id=p["id"],
        dtype=str(p.get("dtype") or p.get("type") or "any"),
        name=str(p.get("name") or p["id"]),
        required=p.get("required") is True,
        default=p.get("default"),
        multi=p.get("multi") is True,
        role=str(p.get("role") or ""),
        raw=p,
    )


def _parse_node(n: Any, idx: int) -> RbNode:
    if not isinstance(n, dict):
        n = {}
    return RbNode(
        id=str(n.get("id") or f"n_auto{idx}"),
        ref=str(n.get("ref") or "unknown"),
        kind=n.get("kind") if n.get("kind") in ("tool", "script", "zone_input", "zone_output") else "tool",
        label=str(n.get("label") or ""),
        params=dict(n.get("params") or {}),
        inputs=[p for p in (_parse_port(x) for x in (n.get("in") or [])) if p],
        outputs=[p for p in (_parse_port(x) for x in (n.get("out") or [])) if p],
        env=dict(n.get("env") or {}),
        resources=dict(n.get("resources") or {}),
        on_fail=str(n.get("on_fail") or "fail_fast"),
        retry=int(n.get("retry") or 0),
        when=str(n.get("when") or ""),
        zone=str(n.get("zone") or ""),
        raw=n,
    )


def _parse_edge(e: Any, idx: int) -> RbEdge | None:
    if not isinstance(e, dict):
        return None
    frm, to = e.get("from"), e.get("to")
    if not isinstance(frm, str) or not isinstance(to, str):
        return None
    if "." not in frm or "." not in to:
        return None
    return RbEdge(id=str(e.get("id") or f"e_auto{idx}"), from_ref=frm, to_ref=to)
