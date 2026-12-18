# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Auto-placement for nodes the agent adds — a port of the canvas's own
"Organize" (frontend/.../model/layout.ts, dag-lr): longest-path
layering left→right, barycenter ordering inside a layer.

The canvas reads positions from `node.ui.{x,y}`; a node with none lands
at x=0 stacked down the left edge. The model should not have to emit a
move_node per node (it cost ~4 of 12 ops per build, and wrote to a key
the canvas ignored), so new unpositioned nodes are placed here:

  - empty canvas / all-new   → laid out from the origin
  - existing hand-arranged   → new block goes BELOW the existing nodes,
    canvas                     never moving anything already placed
"""

from __future__ import annotations

from typing import Any

COL_GAP = 80
ROW_GAP = 32
BLOCK_GAP = 96          # between an existing canvas and a new block
W = 220                 # card width (matches layout.ts FALLBACK_W)


def est_height(n: dict[str, Any]) -> int:
    """Card height ≈ header + one row per port on the busier side."""
    ui = n.get("ui") or {}
    if isinstance(ui.get("h"), (int, float)):
        return int(ui["h"])
    rows = max(len(n.get("in") or []), len(n.get("out") or []), 1)
    return 80 + 26 * rows


def _width(n: dict[str, Any]) -> int:
    ui = n.get("ui") or {}
    return int(ui["w"]) if isinstance(ui.get("w"), (int, float)) else W


def has_position(n: dict[str, Any]) -> bool:
    ui = n.get("ui") or {}
    return isinstance(ui.get("x"), (int, float)) and isinstance(
        ui.get("y"), (int, float))


def _node_of(endpoint: Any) -> str:
    return str(endpoint or "").split(".")[0]


def place_new_nodes(nodes: list[dict[str, Any]],
                    edges: list[dict[str, Any]],
                    new_ids: set[str]) -> int:
    """Give every id in `new_ids` that has no ui position one. Returns
    how many were placed. Mutates `nodes` in place."""
    fresh = [n for n in nodes
             if n.get("id") in new_ids and not has_position(n)]
    if not fresh:
        return 0
    fresh_ids = {n["id"] for n in fresh}
    placed = [n for n in nodes if has_position(n)]

    preds: dict[str, list[str]] = {}
    for e in edges:
        f, t = _node_of(e.get("from")), _node_of(e.get("to"))
        if f == t or f not in fresh_ids or t not in fresh_ids:
            continue
        preds.setdefault(t, [])
        if f not in preds[t]:
            preds[t].append(f)

    level: dict[str, int] = {}
    visiting: set[str] = set()

    def level_of(i: str) -> int:
        if i in level:
            return level[i]
        if i in visiting:           # cycle: treat the back-edge as depth 0
            return 0
        visiting.add(i)
        ps = preds.get(i, [])
        lv = 1 + max(level_of(p) for p in ps) if ps else 0
        visiting.discard(i)
        level[i] = lv
        return lv

    for n in fresh:
        level_of(n["id"])
    layers: dict[int, list[dict[str, Any]]] = {}
    for n in fresh:                  # insertion order = stable tie-break
        layers.setdefault(level[n["id"]], []).append(n)

    origin_x = 0
    origin_y = 0
    if placed:
        origin_x = int(min(n["ui"]["x"] for n in placed))
        origin_y = int(max(n["ui"]["y"] + est_height(n) for n in placed)
                       + BLOCK_GAP)

    y_of: dict[str, float] = {}
    major = origin_x
    for lv in sorted(layers):
        layer = layers[lv]

        def bary(n: dict[str, Any]) -> float:
            ps = [p for p in preds.get(n["id"], []) if p in y_of]
            return sum(y_of[p] for p in ps) / len(ps) if ps else float("inf")

        # sources keep insertion order; downstream nodes line up with
        # the mean row of what feeds them (pulls neighbours together)
        if lv > 0:
            layer.sort(key=bary)
        minor = origin_y
        span = 0
        for n in layer:
            ui = dict(n.get("ui") or {})
            ui["x"], ui["y"] = major, minor
            n["ui"] = ui
            y_of[n["id"]] = minor
            minor += est_height(n) + ROW_GAP
            span = max(span, _width(n))
        major += span + COL_GAP
    return len(fresh)
