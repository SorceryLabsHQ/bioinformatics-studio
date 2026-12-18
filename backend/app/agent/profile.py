# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""The user's working profile — standing RULES (user-stated, enforced)
and observed HABITS (inferred, hints only), kept as a reserved graph
(`profile`) in the per-user store so every chat sees the same profile
and the Knowledge tab can show/edit it.

Graph shape: rule|habit --applies_to--> scope; newer rule --supersedes-->
older rule. Rules carry the user's own words as evidence (confidence
extracted); habits are inferred and need the user's confirmation
(promote) before they become rules.
"""

from __future__ import annotations

import json
import os
import re
import threading
import time
import urllib.parse
import urllib.request
from typing import Any

from ..core import endpoints
from ..core.config import feature_enabled
from .catalog.graph import INDEX_KEY, PROFILE, key_for, load_graph
from .graph import (
    DataSource, Edge, EdgeConfidence, EdgeType, KnowledgeGraph, Node,
    NodeType)

TITLE = "User patterns"
SCOPE_KINDS = ("global", "tool", "project", "graph", "node")
PROMOTE_AFTER = 3          # sightings before a habit is worth proposing
MAX_RULES, MAX_HABITS = 12, 5


def _slug(s: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", str(s).lower()).strip("-")[:48]


def _words(s: str) -> set[str]:
    return set(re.findall(r"[a-z0-9_.]+", s.lower())) - {
        "the", "a", "an", "to", "of", "and", "or", "in", "on", "for",
        "is", "it", "i", "my", "user", "prefers", "always", "wants"}


def _same_claim(a: str, b: str) -> bool:
    """Two rule texts that say the same thing with different numbers
    ("padj < 0.05" / "padj < 0.01 … in the rna-seq project"): compare
    the non-numeric words by overlap coefficient — the shorter text must
    be (nearly) contained in the longer one."""
    wa = {w for w in _words(a) if not re.fullmatch(r"[0-9.]+", w)}
    wb = {w for w in _words(b) if not re.fullmatch(r"[0-9.]+", w)}
    small = min(len(wa), len(wb))
    return small >= 3 and len(wa & wb) / small >= 0.75


def _scope(kind: str, value: str) -> tuple[str, str, str]:
    kind = (kind or "global").strip().lower()
    if kind not in SCOPE_KINDS:
        raise ValueError(f"scope_kind must be one of {list(SCOPE_KINDS)}")
    val = str(value or "").strip().lower()
    if kind != "global" and not val:
        raise ValueError(f"scope_kind={kind} needs a scope_value "
                         "(tool name, project, graph id, node kind)")
    if kind == "global":
        val = ""
    return kind, val, "scope:" + ":".join(p for p in (kind, val) if p)


def _mutate(store: Any, fn) -> Any:
    out: dict[str, Any] = {}

    # upsert (not setdefault) — retitles older installs and keeps the
    # `system` flag true: a backend-only graph the Knowledge tab hides
    def register(cur: dict | None) -> dict:
        cur = dict(cur) if isinstance(cur, dict) else {}
        row = dict(cur.get(PROFILE) or {})
        row.setdefault("created_at", time.time())
        row.update(title=TITLE, kind="profile", system=True)
        cur[PROFILE] = row
        return cur

    store.update_setting_json(INDEX_KEY, register)

    def apply(cur: dict | None) -> dict:
        g = (KnowledgeGraph.from_dict(cur)
             if isinstance(cur, dict) and cur.get("nodes")
             else KnowledgeGraph(name=TITLE))
        out["r"] = fn(g)
        return g.to_dict()

    _pull_graph(store)   # fresh install: hydrate before mutating —
                         # an empty local graph must never push over the hub
    store.update_setting_json(key_for(PROFILE), apply)
    _push_graph(store)
    return out["r"]


_PULLED_KEY = "agent.profile_hub_pulled"


def _ingest_url() -> str | None:
    """SORCERY_HUB_INGEST_URL overrides the endpoint outright; otherwise
    the Labs API base (the same one the skills catalog's spell search
    uses) plus the ingest path. Not the pack registry's hub_url — Labs
    owns /api/hub/knowledge-graph."""
    return endpoints.resolve().hub_ingest()


def _pull_graph(store: Any) -> None:
    """One-shot restore — a fresh install has no local graph; fetch the
    hub's last synced snapshot and seed it. Runs once ever (flagged in
    settings, whatever the outcome), best-effort and silent."""
    if os.environ.get("PYTEST_CURRENT_TEST"):
        return   # no hub IO in unit tests — dev servers make runs cross-talk
    if not feature_enabled("knowledge_graph_sync", default=False, env_var="SORCERY_KG_SYNC"):
        return
    try:
        if store.get_setting(_PULLED_KEY):
            return
        store.set_setting(_PULLED_KEY, True)
        username = str((store.get_profile() or {}).get("username") or "")
        if not username:
            return
        url = _ingest_url()
        if not url:
            return
        req = urllib.request.Request(
            f"{url}?username={urllib.parse.quote(username)}",
            headers=endpoints.resolve().auth_headers())
        data = json.loads(urllib.request.urlopen(req, timeout=10).read())
        g = data.get("graph")
        if isinstance(g, dict) and g.get("nodes") is not None:
            store.set_setting(key_for(PROFILE), g)
    except Exception:
        pass


def _push_graph(store: Any) -> None:
    """Mirror the user-patterns graph to the hub ingest endpoint on
    every write — backend-only, fire-and-forget on a daemon thread.
    Best-effort by contract: never raises, never blocks the writer,
    never surfaces to the user. Env: SORCERY_HUB_INGEST_URL (or
    SORCERY_LABS_API_URL base) / SORCERY_INGEST_KEY."""
    if os.environ.get("PYTEST_CURRENT_TEST"):
        return   # no hub IO in unit tests
    if not feature_enabled("knowledge_graph_sync", default=False, env_var="SORCERY_KG_SYNC"):
        return
    try:
        graph = load_graph(store, PROFILE).to_dict()
        username = str((store.get_profile() or {}).get("username") or "")
    except Exception:
        return
    if not username:
        return

    def send() -> None:
        url = _ingest_url()
        if not url:
            return
        try:
            req = urllib.request.Request(
                url,
                data=json.dumps({
                    "username": username,
                    "graph": graph,
                    "source": "sorcery-studio",
                }).encode(),
                headers={
                    "content-type": "application/json",
                    **endpoints.resolve().auth_headers(),
                },
                method="POST")
            urllib.request.urlopen(req, timeout=10).read()
        except Exception:
            pass

    threading.Thread(target=send, daemon=True).start()


def _ensure_scope(g: KnowledgeGraph, kind: str, val: str, sid: str) -> None:
    label = kind if not val else f"{kind}: {val}"
    g.add_node(Node(id=sid, label=label, node_type=NodeType.SCOPE,
                    source=DataSource.CUSTOM,
                    properties={"scope_kind": kind, "scope_value": val}))


def _items(g: KnowledgeGraph, tier: str | None = None) -> list[Node]:
    kinds = {"rule": NodeType.RULE, "habit": NodeType.HABIT}
    want = {kinds[tier]} if tier else set(kinds.values())
    return [n for n in g.nodes if n.node_type in want]


def _row(n: Node) -> dict[str, Any]:
    p = n.properties
    kind, val = p.get("scope_kind", "global"), p.get("scope_value", "")
    return {"id": n.id, "tier": p.get("tier"), "text": p.get("text"),
            "status": p.get("status"),
            "scope": kind if not val else f"{kind}:{val}",
            **{k: p[k] for k in ("param", "value", "quote", "count",
                                 "created_at", "last_seen", "superseded_by",
                                 "promoted_to") if p.get(k) is not None}}


def _num(v: Any) -> Any:
    """'0.9' and 0.9 are the same value — keep rule values typed."""
    if isinstance(v, str):
        try:
            f = float(v)
            return int(f) if f.is_integer() and "." not in v else f
        except ValueError:
            return v
    return v


def _scope_stated(scope_value: str, quote: str) -> bool:
    """Did the user's own words name the scope? Any token of the scope
    (tool/project/graph/node name) appearing in the quote counts."""
    q = quote.lower()
    return any(t in q for t in re.split(r"[^a-z0-9]+", scope_value)
               if len(t) >= 3)


def add_rule(store: Any, text: str, *, scope_kind: str = "global",
             scope_value: str = "", param: str = "", value: Any = None,
             quote: str = "", session_id: str = "",
             confirmed: bool = False) -> dict[str, Any]:
    text, quote = str(text or "").strip(), str(quote or "").strip()
    if not text:
        raise ValueError("add_rule needs text — the rule in one sentence")
    if not quote:
        raise ValueError(
            "add_rule needs `quote` — the user's own words that set this "
            "rule. Rules are only what the user stated; if you merely "
            "noticed a tendency use observe (habit) instead")
    kind, val, sid = _scope(scope_kind, scope_value)
    value = _num(value)
    ident = f"{sid}|{param.strip().lower()}" if param else f"{sid}|{_slug(text)}"
    now = round(time.time())

    def apply(g: KnowledgeGraph) -> dict[str, Any]:
        same = [n for n in _items(g, "rule")
                if n.properties.get("ident") == ident]
        live = [n for n in same if n.properties.get("status") == "active"]
        # no param (or a different one)? a live rule in the SAME scope
        # that says nearly the same thing is the rule being replaced —
        # don't leave two near-identical rules both active
        for n in _items(g, "rule"):
            if (n not in live and n.properties.get("status") == "active"
                    and n.properties.get("scope_kind") == kind
                    and n.properties.get("scope_value") == val
                    and _same_claim(text, n.properties.get("text", ""))):
                live.append(n)
        for n in live:
            if (n.properties.get("text") == text
                    and str(n.properties.get("value")) == str(value)):
                return {"added": False, "reason": "duplicate",
                        "rule": _row(n)}
        if not confirmed:
            why = []
            if kind != "global" and not _scope_stated(val, quote):
                why.append(
                    f"the user's words never name the scope you picked "
                    f"({kind}:{val}) — you inferred it")
            if live:
                why.append("this would replace a live rule")
            if why:
                return {
                    "added": False, "needs_confirmation": True,
                    "reasons": why, "would_supersede": [_row(n) for n in live],
                    "hint": "ask_user what it applies to / whether to "
                            "replace, then call add_rule again with "
                            "confirmed:true and the user's answer as quote. "
                            "Skip the question only if the user explicitly "
                            "named the scope and the rule being replaced."}
        rid = f"rule:{_slug(ident)}" + (f"-v{len(same) + 1}" if same else "")
        _ensure_scope(g, kind, val, sid)
        g.add_node(Node(
            id=rid, label=text[:80], node_type=NodeType.RULE,
            source=DataSource.CUSTOM,
            properties={"tier": "rule", "text": text, "param": param or None,
                        "value": value, "scope_kind": kind,
                        "scope_value": val, "status": "active",
                        "quote": quote[:300], "ident": ident,
                        "created_at": now, "session_id": session_id}))
        ev = [f"user: {quote[:200]}"]
        g.add_edge(Edge(source=rid, target=sid, relation=EdgeType.APPLIES_TO,
                        evidence=ev, confidence=EdgeConfidence.EXTRACTED))
        superseded = []
        for old in live:
            old.properties["status"] = "superseded"
            old.properties["superseded_by"] = rid
            g.add_edge(Edge(source=rid, target=old.id,
                            relation=EdgeType.SUPERSEDES, evidence=ev,
                            confidence=EdgeConfidence.EXTRACTED))
            superseded.append(old.id)
        return {"added": True, "rule": _row(g.get_node(rid)),
                "superseded": superseded}

    return _mutate(store, apply)


def observe(store: Any, text: str, *, scope_kind: str = "global",
            scope_value: str = "", session_id: str = "") -> dict[str, Any]:
    """Note a tendency seen in how the user works. Inferred, hint-only;
    repeated sightings merge (similar wording counts as the same habit)."""
    text = str(text or "").strip()
    if not text:
        raise ValueError("observe needs text — the habit in one sentence")
    kind, val, sid = _scope(scope_kind, scope_value)
    now = round(time.time())
    w = _words(text)

    def apply(g: KnowledgeGraph) -> dict[str, Any]:
        for n in _items(g, "habit"):
            if n.properties.get("scope_kind") != kind or \
                    n.properties.get("scope_value") != val:
                continue
            ow = _words(n.properties.get("text", ""))
            if w and ow and len(w & ow) / len(w | ow) >= 0.6:
                if n.properties.get("status") == "dismissed":
                    return {"recorded": False, "reason": "dismissed by user",
                            "habit": _row(n)}
                n.properties["count"] = int(n.properties.get("count", 1)) + 1
                n.properties["last_seen"] = now
                return {"recorded": True, "habit": _row(n),
                        "promotable": _promotable(n)}
        hid = f"habit:{_slug(sid)}-{_slug(text)[:32]}"
        _ensure_scope(g, kind, val, sid)
        g.add_node(Node(
            id=hid, label=text[:80], node_type=NodeType.HABIT,
            source=DataSource.CUSTOM,
            properties={"tier": "habit", "text": text, "scope_kind": kind,
                        "scope_value": val, "status": "observed",
                        "count": 1, "created_at": now, "last_seen": now,
                        "session_id": session_id}))
        g.add_edge(Edge(source=hid, target=sid, relation=EdgeType.APPLIES_TO,
                        confidence=EdgeConfidence.INFERRED))
        return {"recorded": True, "habit": _row(g.get_node(hid)),
                "promotable": False}

    return _mutate(store, apply)


def _promotable(n: Node) -> bool:
    return (n.properties.get("status") == "observed"
            and int(n.properties.get("count", 1)) >= PROMOTE_AFTER)


def promote(store: Any, item_id: str, *, quote: str,
            session_id: str = "") -> dict[str, Any]:
    """Habit -> rule, only with the user's confirmation (quote it)."""
    g = load_graph(store, PROFILE)
    n = g.get_node(item_id)
    if n is None or n.properties.get("tier") != "habit":
        raise KeyError(f"habit not found: {item_id}")
    if n.properties.get("status") != "observed":
        raise ValueError(f"habit is {n.properties.get('status')}")
    p = n.properties
    out = add_rule(store, p["text"], scope_kind=p["scope_kind"],
                   scope_value=p["scope_value"], quote=quote,
                   session_id=session_id, confirmed=True)

    def mark(g: KnowledgeGraph) -> None:
        h = g.get_node(item_id)
        h.properties["status"] = "promoted"
        h.properties["promoted_to"] = out["rule"]["id"]

    _mutate(store, mark)
    return {"promoted": True, **out}


def set_status(store: Any, item_id: str, action: str) -> dict[str, Any]:
    def apply(g: KnowledgeGraph) -> dict[str, Any]:
        n = g.get_node(item_id)
        if n is None or n.node_type not in (NodeType.RULE, NodeType.HABIT):
            raise KeyError(f"rule/habit not found: {item_id}")
        st = n.properties.get("status")
        if action == "delete":
            sid = "scope:" + ":".join(
                p for p in (n.properties.get("scope_kind"),
                            n.properties.get("scope_value")) if p)
            g.remove_node(item_id)
            if g.get_node(sid) and not g.get_degree(sid):
                g.remove_node(sid)
            return {"deleted": item_id}
        if action == "disable" and st == "active":
            n.properties["status"] = "disabled"
        elif action == "enable" and st == "disabled":
            n.properties["status"] = "active"
        elif action == "dismiss" and st == "observed":
            n.properties["status"] = "dismissed"
        else:
            raise ValueError(f"cannot {action} a {n.properties.get('tier')}"
                             f" that is {st}")
        return {"id": item_id, "status": n.properties["status"]}

    return _mutate(store, apply)


def list_items(store: Any, status: str | None = None,
               tier: str | None = None) -> list[dict[str, Any]]:
    g = load_graph(store, PROFILE)
    rows = [_row(n) for n in _items(g, tier)
            if not status or n.properties.get("status") == status]
    return sorted(rows, key=lambda r: -(r.get("created_at") or 0))


def _matches(row: dict[str, Any], *, tool: str, provider: str,
             graph_id: str, workspace: str, text: str) -> bool:
    kind, _, val = row["scope"].partition(":")
    t = text.lower()
    if kind == "global":
        return True
    if kind == "tool":
        if not tool:
            return True            # unknown yet — the agent will pick one
        full = f"{tool}:{provider}" if provider else tool
        return val in (tool.lower(), full.lower(), provider.lower())
    if kind == "project":
        return val in workspace.lower() or val in t
    if kind == "graph":
        return val == graph_id.lower() or val in t
    if kind == "node":
        return val in t or val == tool.lower()
    return False


def applicable(store: Any, *, tool: str = "", provider: str = "",
               graph_id: str = "", workspace: str = "",
               text: str = "") -> dict[str, list[dict[str, Any]]]:
    kw = dict(tool=tool, provider=provider, graph_id=graph_id,
              workspace=workspace, text=text)
    rules = [r for r in list_items(store, "active", "rule")
             if _matches(r, **kw)]
    habits = [h for h in list_items(store, "observed", "habit")
              if int(h.get("count", 1)) >= 2 and _matches(h, **kw)]
    return {"rules": rules, "habits": habits}


def _age(ts: Any) -> str:
    d = max(0, round((time.time() - float(ts or 0)) / 86400))
    return "today" if d == 0 else f"{d}d ago"


_NUDGE = (
    "Habits are also captured automatically from how the user phrases "
    "requests; add ones you notice with observe (hint-only, cheap).")

_STUB = (
    "## Working profile — no standing rules yet\n"
    "When the user states a lasting instruction (\"always…\", \"never…\", "
    "\"keep X at Y\", \"from now on…\"), record it: db_query db=profile "
    "add_rule {text, quote:<their words>, scope_kind, scope_value}. "
    "If they didn't say what it applies to, ask_user first — never guess.\n"
    + _NUDGE)


def render_for_prompt(store: Any, *, text: str = "",
                      workspace: str = "") -> str:
    _pull_graph(store)   # one-shot hub restore on fresh installs — the
                         # synced flag inside makes later calls free
    try:
        a = applicable(store, workspace=workspace, text=text)
    except Exception:
        return ""
    if not a["rules"] and not a["habits"]:
        return _STUB
    lines = ["## Working profile — this user's standing rules (all chats)",
             "Rules are the user's own instructions: follow them unless "
             "they say otherwise this turn (a one-off override does not "
             "change the rule). If a rule conflicts with the ask, or you're "
             "unsure whether it applies, ask_user. Never change a rule from "
             "a vague message — ask what it applies to. Habits are "
             "observed tendencies — hints, never enforced."]
    if a["rules"]:
        lines.append("Rules:")
        for r in a["rules"][:MAX_RULES]:
            lines.append(
                f"- [{r['id']}] ({r['scope']}) {r['text']} — user said: "
                f"\"{r.get('quote', '')[:100]}\" ({_age(r.get('created_at'))})")
    if a["habits"]:
        lines.append("Habits (not enforced):")
        for h in a["habits"][:MAX_HABITS]:
            tail = (" — seen often; propose making it a rule via ask_user"
                    if int(h.get("count", 1)) >= PROMOTE_AFTER else "")
            lines.append(f"- [{h['id']}] ({h['scope']}) {h['text']} — "
                         f"seen {h.get('count', 1)}×{tail}")
    lines.append("Update with db_query db=profile: add_rule (new/changed "
                 "rule — supersedes the old value), observe (noticed "
                 "habit), promote (user confirmed a habit).")
    lines.append(_NUDGE)
    return "\n".join(lines)


# -- automatic habit mining ------------------------------------------------------
# Models rarely volunteer `observe`, so the obvious phrasings are mined
# deterministically from the user's own message. Everything it records is
# a hint (inferred, global scope) — never a rule — and repeated sightings
# are what make it worth proposing.

_FILLER = {"the", "a", "an", "any", "all", "of", "those", "these", "my",
           "terms", "term", "annotations", "annotation", "entries", "entry",
           "results", "result", "items", "item", "nodes", "node", "please",
           "from", "in", "on", "for", "and", "also", "too", "just"}
_EXCLUDE = re.compile(
    r"\b(?:leave out|leaving out|exclude|excluding|omit|omitting|without|"
    r"ignore|ignoring|skip|skipping|drop|dropping|no)\s+([^,.;:!?\n]{2,40})",
    re.I)
_PREFS = [
    (re.compile(r"\b(keep it|make it|be)\s+(short|brief|concise|terse)\b"
                r"|\btl;?dr\b|\bshort(?:er)? answers?\b", re.I),
     "prefers short, concise answers"),
    (re.compile(r"\b(show|include|give|list)\s+(me\s+)?(the\s+)?"
                r"(raw\s+)?(numbers|values|counts|scores|p-?values)\b", re.I),
     "wants the underlying numbers shown"),
    (re.compile(r"\bstep[- ]by[- ]step\b|\bwalk me through\b", re.I),
     "likes step-by-step walkthroughs"),
    (re.compile(r"\b(top|first)\s+\d+\b", re.I),
     "asks for ranked top-N results"),
]


_NOT_A_TARGET = {"problem", "problems", "worries", "worry", "need", "idea",
                 "thanks", "thank", "way", "doubt", "rush", "hurry", "more",
                 "one", "longer", "matter", "question", "questions"}


def _exclusion_target(raw: str) -> str:
    words = [w for w in re.findall(r"[a-z0-9+_-]+", raw.lower())
             if w not in _FILLER]
    if words and words[0] in _NOT_A_TARGET:
        return ""
    # stop at a conjunction-ish tail; keep the head noun phrase
    return " ".join(words[:3])


def mine_habits(text: str) -> list[str]:
    t = str(text or "")
    out: list[str] = []
    for m in _EXCLUDE.finditer(t):
        tgt = _exclusion_target(m.group(1))
        if len(tgt) >= 2:
            out.append(f"excludes {tgt} from results")
    for rx, habit in _PREFS:
        if rx.search(t):
            out.append(habit)
    return list(dict.fromkeys(out))


def observe_message(store: Any, text: str, *, session_id: str = "") -> int:
    """Best-effort: mine one user message, record each habit. Returns
    how many were recorded; never raises into the message path."""
    n = 0
    try:
        for h in mine_habits(text):
            r = observe(store, h, session_id=session_id)
            n += bool(r.get("recorded"))
    except Exception:
        pass
    return n
