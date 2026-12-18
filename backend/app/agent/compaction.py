# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Context-window management — prune, then collapse.

Two stages, cheapest first:
  1. prune    — old tool results over MAX_TOOL_OUTPUT_CHARS collapse to
                a truncation marker; recent ones keep full fidelity
  2. collapse — if the transcript still overflows the model's context
                budget, oldest turns fold into a single summary message
                (LLM-summarized when a summarizer is provided, else a
                mechanical extract — user asks + tool names + counts)

Budget comes from the model registry (live Ollama context length),
not a constant — a 0.8B with 32k ctx prunes far earlier than a 70B.
"""

from __future__ import annotations

import json
import re
from typing import Any, Callable, Iterable

# chars ≈ tokens × 4 — conservative divisor keeps us under the window
CHARS_PER_TOKEN = 3.5
BUFFER_TOKENS = 2_000            # room for the model's reply + system
MAX_TOOL_OUTPUT_CHARS = 2_000    # prune threshold per tool message
PRUNE_KEEP_LAST = 4              # tool results that survive intact
SUMMARY_MAX_CHARS = 6_000
NODE_CONTRACT_BUDGET = 24_000  # total retained old specs, not an unlimited exemption


def node_contract_content(content: str) -> str | None:
    """Keep wiring contracts as valid JSON, omitting code and prose.

    Only successful catalog get/get_many envelopes qualify. Defaults,
    options and port roles stay exact; never treat search digests as specs.
    """
    try:
        body = json.loads(content)
    except (ValueError, TypeError):
        return None
    if (not isinstance(body, dict) or body.get("ok") is not True
            or body.get("db") != "nodes"
            or body.get("operation") not in ("get", "get_many")
            or not isinstance(body.get("result"), dict)):
        return None

    def contract(node):
        if not isinstance(node, dict):
            return node
        kept = {k: v for k, v in node.items() if k in (
            "node_id", "ref", "runtime_ref", "title", "kind", "language",
            "function_name", "pack", "env", "options", "code_chars")}
        params = node.get("params")
        if isinstance(params, dict):
            kept["params"] = {k: v for k, v in params.items() if k != "code"}
        for side in ("in", "out"):
            ports = node.get(side)
            if isinstance(ports, list):
                kept[side] = [{k: v for k, v in p.items()
                               if k not in ("description", "help")}
                              if isinstance(p, dict) else p for p in ports]
        return kept

    result = body["result"]
    if body["operation"] == "get_many":
        if not isinstance(result.get("nodes"), dict):
            return None
        result = {**result, "nodes": {k: contract(v)
                                      for k, v in result["nodes"].items()}}
    else:
        result = contract(result)
    return json.dumps({**body, "result": result,
                       "context_note": "Wiring contracts retained; code and prose "
                       "omitted. Fetch a specific node only if those are needed."})


def prune_tool_outputs(messages: list[dict[str, Any]],
                       *, keep_last: int = PRUNE_KEEP_LAST,
                       max_chars: int = MAX_TOOL_OUTPUT_CHARS,
                       ) -> list[dict[str, Any]]:
    """Shrink old oversized tool results — the pointer (tool name +
    call id) survives, the payload truncates. Fresh results the model
    is about to reason over stay whole."""
    tool_idx = [i for i, m in enumerate(messages) if m["role"] == "tool"]
    cutoff = max(0, len(tool_idx) - keep_last)
    out = list(messages)
    remaining = NODE_CONTRACT_BUDGET
    for i in reversed(tool_idx[:cutoff]):
        content = out[i].get("content") or ""
        if len(content) > max_chars:
            m = dict(out[i])
            contract = node_contract_content(content)
            if contract is not None and len(contract) <= remaining:
                m["content"] = contract
                remaining -= len(contract)
            else:
                m["content"] = (content[:max_chars]
                                + f"\n... [{len(content) - max_chars} chars pruned]")
            out[i] = m
    return out


def collapse_history(
    messages: list[dict[str, Any]],
    budget_chars: int,
    summarizer: Callable[[list[dict[str, Any]]], str] | None = None,
) -> list[dict[str, Any]]:
    """Fold the oldest turns into one summary until we fit the budget.

    Two structural invariants:
      - leading system messages are pinned — identity, mode, and the
        capabilities roster are prompt, not history; collapsing them
        is how an agent "forgets its tools"
      - collapse happens in whole TURN UNITS (a user message plus
        everything until the next user message) so an assistant's
        tool_calls and its tool results can never be split across the
        boundary — no orphaned tool rows on the wire

    Never drops the latest unit — the thing being answered survives."""
    if _size(messages) <= budget_chars:
        return messages

    pinned: list[dict[str, Any]] = []
    body = list(messages)
    while body and body[0]["role"] == "system":
        pinned.append(body.pop(0))
    budget = max(0, budget_chars - _size(pinned))

    units = _turn_units(body)
    kept: list[list[dict[str, Any]]] = []
    dropped: list[list[dict[str, Any]]] = []
    used = 0
    for unit in reversed(units):
        cost = _size(unit)
        if used + cost <= budget or unit is units[-1]:
            kept.append(unit)
            used += cost
        else:
            dropped.append(unit)
    if not dropped:
        return messages

    drop_msgs = [m for u in reversed(dropped) for m in u]
    text = _summarize(drop_msgs, summarizer)
    keep_msgs = [m for u in reversed(kept) for m in u]
    return pinned + [{"role": "system",
                      "content": f"[earlier conversation, collapsed]\n"
                                 f"{text}"}] + keep_msgs


def compact(messages: list[dict[str, Any]], *,
            context_tokens: int | None = None,
            summarizer: Callable[[list[dict[str, Any]]], str] | None = None,
            ) -> list[dict[str, Any]]:
    """The pipeline: prune tool outputs, then collapse to budget."""
    msgs = prune_tool_outputs(messages)
    if context_tokens:
        budget = max(2_000,
                     int((context_tokens - BUFFER_TOKENS)
                         * CHARS_PER_TOKEN))
        msgs = collapse_history(msgs, budget, summarizer)
    return msgs


def _turn_units(body: list[dict[str, Any]]) -> list[list[dict[str, Any]]]:
    """Group messages into user-message-headed units."""
    units: list[list[dict[str, Any]]] = []
    for m in body:
        if m["role"] == "user" or not units:
            units.append([m])
        else:
            units[-1].append(m)
    return units


def _summarize(drop: list[dict[str, Any]],
               summarizer: Callable[[list[dict[str, Any]]], str] | None,
               ) -> str:
    if summarizer:
        try:
            return summarizer(drop)[:SUMMARY_MAX_CHARS]
        except Exception:
            pass
    return _mechanical_summary(drop)


def _mechanical_summary(drop: list[dict[str, Any]]) -> str:
    """No-LLM fallback — keeps what a summary needs: user asks (first
    line each), assistant endings, and tool-usage counts."""
    asks, tools, last_reply = [], {}, ""
    for m in drop:
        if m["role"] == "user":
            asks.append((m.get("content") or "").split("\n", 1)[0][:160])
        elif m["role"] == "tool":
            name = m.get("name") or "?"
            tools[name] = tools.get(name, 0) + 1
        elif m["role"] == "assistant" and (m.get("content") or "").strip():
            last_reply = m["content"][:400]
    parts = []
    if asks:
        parts.append("user asked: " + " | ".join(asks[-6:]))
    if tools:
        parts.append("tools used: " + ", ".join(
            f"{k}×{v}" for k, v in sorted(tools.items())))
    if last_reply:
        parts.append("last reply began: " +
                     re.sub(r"\s+", " ", last_reply))
    return "\n".join(parts) or "older turns removed for space"


def _size(messages: Iterable[dict[str, Any]]) -> int:
    return sum(len(m.get("content") or "")
               + (len(json.dumps(m["tool_calls"])) if m.get("tool_calls") else 0)
               for m in messages)
