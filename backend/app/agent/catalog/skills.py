# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""skills db — the skill registry as a queryable store.

Discovery stays in agent/skills.py; this db makes it reachable through
db_query so a post-compaction model can re-find its depth layer:

    db_query(db="skills", op="list")            -> index rows
    db_query(db="skills", op="search", query=...) -> ranked best matches
    db_query(db="skills", op="get", name=...)    -> full skill body
    db_query(db="skills", op="invoke", name=...) -> same, tagged invoked
    db_query(db="skills", op="hub_search", query=...)  -> hub spell matches
    db_query(db="skills", op="hub_get", spell=...)     -> one spell, hydrated
    db_query(db="skills", op="hub_runbook", slug=...)  -> runbook bytes
"""

from __future__ import annotations

import json
import os
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

from ...core import endpoints
from .. import skills as skills_mod
from . import CatalogError


# -- hub spells -------------------------------------------------------------
# Spells are user-published skills on the Sorcery hub — blog + tags +
# .runbook files. The agent searches them alongside local skills when a
# task needs a playbook, and can pull the byte-exact runbook so nothing
# gets rebuilt from scratch. Bearer key env; drafts never reach here.
#
# The corpus is Firestore (`spells` in the Labs project) and the only
# door is Labs' `/api/hub/*` routes — the extension-hub pack registry
# that hub_url points at has no such routes, so the base comes from
# endpoints.labs_api(). No Firestore client here by design.


def _no_io() -> bool:
    """Unit tests must never dial a dev hub — dev servers cross-talk."""
    return bool(os.environ.get("PYTEST_CURRENT_TEST"))


def _labs_base() -> str:
    """Labs API base for the spells corpus. Raises rather than dialing a
    guessed host: an unconfigured deployment should fail loudly."""
    base = endpoints.resolve().labs_api()
    if not base:
        raise CatalogError(
            "unavailable",
            "skills catalog unavailable — no Labs endpoint configured "
            "(set SORCERY_LABS_URL)")
    return base


def _hub(path: str) -> Any:
    if _no_io():
        raise CatalogError("unavailable", "no hub IO in unit tests")
    ep = endpoints.resolve()
    base = _labs_base()
    req = urllib.request.Request(f"{base}{path}", headers=ep.auth_headers())
    try:
        return json.loads(urllib.request.urlopen(req, timeout=15).read())
    except urllib.error.HTTPError as e:
        if e.code in (401, 403):
            raise CatalogError(
                "unavailable",
                "skills catalog rejected the request — the Labs ingest key "
                "is missing or wrong (set SORCERY_INGEST_KEY)")
        raise CatalogError("unavailable", f"skills catalog http {e.code}")
    except Exception:
        raise CatalogError("unavailable",
                           f"skills catalog unreachable at {base}")


def _hub_search(ctx: Any, query: str = "", limit: int = 10) -> list[dict[str, Any]]:
    """Search hub spells — scored off the cached global index so it
    costs ZERO network calls after the first fetch. Returns slim
    matches; hydrate with op='hub_get', files with op='hub_runbook'."""
    hrows, err = _hub_rows()
    if err:
        raise CatalogError("unavailable", err)
    if not str(query).strip():
        # empty query = "list the whole global catalog" — compact
        # name-strings like the index (the model reaches for this
        # when it wants 'how many hub skills', and an error sends it
        # spelunking through terminals)
        return [{"skills": [f"hub:{m['id']}{'*' if m.get('runbook_files') else ''}"
                            for m in hrows], "hub": len(hrows)}]
    try:
        n = max(1, min(int(limit), 25))
    except (TypeError, ValueError):
        n = 10
    q = _query_tokens(str(query))
    ql = str(query).lower()
    scored = [
        (_match_score(q, ql,
                      f"{m.get('title') or ''} {m.get('slug') or ''} "
                      f"{m.get('category') or 'skill'}",
                      list(m.get("tags") or []),
                      str(m.get("excerpt") or "")), _hub_row(m))
        for m in hrows]
    scored.sort(key=lambda r: -r[0])
    return [row for sc, row in scored if sc > 0][:n]


def _hub_get_one(spell: str) -> dict[str, Any]:
    data = _hub(f"/api/hub/skills?spell={urllib.parse.quote(str(spell).strip())}&full=1")
    if not isinstance(data, dict) or "slug" not in data and "title" not in data:
        raise CatalogError("not_found", f"no spell '{spell}' (or it's a draft)")
    return data


def _spell_id(raw: str) -> str:
    """Whatever handle the model read off a row → the canonical
    author__slug id: the index's 'hub:author/slug*' display form, a
    bare slug (unique in the cached index), or the id itself."""
    s = str(raw).strip().rstrip("*")
    if s.startswith("hub:"):
        s = s[4:]
    if "__" not in s and "/" in s:
        s = s.replace("/", "__", 1)
    if "__" in s:
        return s
    rows, _ = _hub_rows()
    hits = [m["id"] for m in rows if s.lower() in (
        str(m.get("slug") or "").lower(), str(m.get("title") or "").lower())]
    if len(hits) > 1:
        raise CatalogError(
            "ambiguous", f"'{s}' matches {hits} — pass one of those ids")
    return hits[0] if hits else s


def _hub_get(ctx: Any, spell: str = "", spells: Any = None) -> dict[str, Any]:
    """Hydrate spell(s): body, tags, runbook_files + storage paths,
    log metadata. `spell` is the match id (author__slug; the index's
    'hub:author/slug' form and bare slugs resolve too); `spells` takes
    up to 4 in ONE call — hydrate the shortlist, not one call per row."""
    ids = [_spell_id(x) for x in
           _id_list(spells if spells is not None else spell)]
    if not ids:
        raise CatalogError("bad_args", "hub_get needs spell or spells[]")
    if len(ids) == 1:
        return _hub_get_one(ids[0])
    out, misses = [], []
    for s in ids[:4]:
        try:
            out.append(_hub_get_one(s))
        except CatalogError as e:
            misses.append(f"{s}: {e}")
    return {"spells": out, "missing": misses}


def _id_list(raw: Any, cap: int = 8) -> list[str]:
    if isinstance(raw, str):
        raw = [raw]
    return [str(x).strip() for x in (raw or []) if str(x).strip()][:cap]


def _runbook_bytes(base: str, slug: str, file: str) -> str:
    """The runbook route is public (no auth — it backs the site's
    Open-in-Studio download); it keys on the bare spell slug, not the
    author__slug id search matches carry."""
    if _no_io():
        raise CatalogError("unavailable", "no hub IO in unit tests")
    path = f"/api/hub/runbook/{urllib.parse.quote(slug)}"
    if file:
        path += f"?file={urllib.parse.quote(str(file))}"
    try:
        return urllib.request.urlopen(
            f"{base}{path}", timeout=30).read().decode()
    except urllib.error.HTTPError as e:
        # a model that passes the match id (author__slug) gets one
        # retry on the tail before we call it missing
        if e.code == 404 and "__" in slug:
            return _runbook_bytes(base, slug.rsplit("__", 1)[-1], file)
        raise CatalogError(
            "not_found" if e.code == 404 else "unavailable",
            f"runbook fetch failed for '{slug}' (http {e.code})")
    except CatalogError:
        raise
    except Exception:
        raise CatalogError("unavailable",
                           f"runbook fetch failed for '{slug}'")


def _hub_runbook(ctx: Any, slug: str = "", file: str = "") -> dict[str, Any]:
    """Fetch a spell's runbook — byte-exact .runbook JSON. Install it by
    writing the doc to a staging path then `file_op move` to X.runbook
    (file_op write refuses .runbook), or rebuild via canvas_apply
    init+add_node. `slug` from the match; `file` picks one of
    runbook_files (default: pinned)."""
    slug = str(slug).strip()
    if not slug:
        raise CatalogError("bad_args", "hub_runbook needs slug=<spell slug>")
    base = _labs_base()
    raw = _runbook_bytes(base, slug, file)
    try:
        doc = json.loads(raw)
        return {"slug": slug, "file": file or "(pinned)", "runbook": doc}
    except json.JSONDecodeError:
        return {"slug": slug, "file": file or "(pinned)", "runbook_raw": raw[:500_000]}


# -- merged index -------------------------------------------------------------
# One call answers "what skills exist" across local files AND hub
# spells. The global side is the Labs ?index=1 slim list, cached
# per-process for TTL — Firestore gets read once per machine per TTL,
# not per ask. Errors degrade to local rows plus a note, never a failed
# op: a dead Labs must not blind the model to local skills.

_HUB_INDEX = {"at": 0.0, "ttl": 0.0, "rows": [], "err": None}
_HUB_INDEX_TTL = 600.0      # corpus changes rarely
_HUB_INDEX_ERR_TTL = 60.0   # don't hammer a dead Labs


def _hub_rows() -> tuple[list[dict[str, Any]], str | None]:
    now = time.monotonic()
    if now - _HUB_INDEX["at"] < _HUB_INDEX["ttl"]:
        return _HUB_INDEX["rows"], _HUB_INDEX["err"]
    try:
        data = _hub("/api/hub/skills?index=1")
        rows = data.get("matches") if isinstance(data, dict) else None
        # drafts are author-private — Labs never serves them here, but
        # belt-and-braces: a stale cached row or a forked index doc must
        # not surface one in the launcher or the agent catalog
        rows = [m for m in (rows or [])
                if m.get("visibility") in (None, "public")]
        _HUB_INDEX.update(at=now, ttl=_HUB_INDEX_TTL,
                          rows=rows, err=None)
    except CatalogError as e:
        _HUB_INDEX.update(at=now, ttl=_HUB_INDEX_ERR_TTL,
                          rows=[], err=e.message)
    return _HUB_INDEX["rows"], _HUB_INDEX["err"]


def _hub_row(m: dict[str, Any]) -> dict[str, Any]:
    cat = m.get("category")
    return {
        "source": "hub",
        "id": m.get("id"),
        "slug": m.get("slug"),
        "name": m.get("title") or m.get("slug"),
        "description": " ".join(str(m.get("excerpt") or "").split())[:160],
        "tags": m.get("tags") or [],
        # skill|recipe — Labs defaults missing rows to skill; keep both
        # discoverable in the agent catalog.
        "category": "recipe" if cat == "recipe" else "skill",
        "runbook": bool(m.get("runbook_files") or m.get("runbook_file")),
        "log_count": m.get("log_count") or 0,
    }


def _local_row(s: Any) -> dict[str, Any]:
    return {k: v for k, v in (s.to_dict() | {"content": "",
            "source": "local", "runbook": False}).items()
            if k not in ("path", "enabled")}


def _query_tokens(text: str) -> set[str]:
    """Search-side tokenization — unlike skills._words, NOTHING is
    dropped: no length minimum, no stopword filter. A typeahead must
    answer a lone 'w' with everything containing it; dropping tokens
    made one-letter queries silently match nothing at all."""
    return set(skills_mod._WORD.findall(text.lower()))


def _match_score(q: set[str], ql: str, name: str, tags: list[str],
                 desc: str) -> float:
    """One scorer for both sides — same weights as skills.rank so local
    and hub rows sort on a single scale. Exact whole-word hits dominate;
    substring presence scores lower but nonzero — typed queries are
    inherently partial, so 'dock' must find 'docking' and 'chem' must
    find 'cheminformatics' rather than waiting for a full word."""
    score = 4.0 if name.lower() in ql else 0.0
    name_l = name.lower()
    tags_l = " ".join(tags).lower()
    desc_l = desc.lower()
    name_w = skills_mod._words(name)
    tag_w = skills_mod._words(" ".join(tags))
    desc_w = skills_mod._words(desc)
    for t in q:
        # exact word membership outranks substring presence in the same
        # field; both can hit across DIFFERENT fields and add up
        if t in name_w:
            score += 3
        elif t in name_l:
            score += 1
        if t in tag_w:
            score += 2
        elif t in tags_l:
            score += 0.5
        if t in desc_w:
            score += 1
        elif t in desc_l:
            score += 0.25
    return score


def _index(ctx: Any, limit: int = 500, offset: int = 0,
           verbose: bool = False) -> dict[str, Any]:
    """The full merged index — local skills plus the global spells
    catalog in ONE call (the hub side rides a per-machine TTL cache,
    so repeat asks cost nothing). Counts come FIRST so a truncated
    preview still answers 'how many'; rows are compact name-strings —
    'src:name', hub as 'hub:author/slug' — because ~342 object rows
    blow past the 20k tool-result cap (verbose=true for full rows)."""
    flags = _flags(ctx)
    local = [_local_row(s) for s in skills_mod.discover(ctx, flags)
             if s.enabled]
    hrows, err = _hub_rows()
    rows = local + [_hub_row(m) for m in hrows]
    try:
        n = max(1, min(int(limit), 500))
        off = max(0, int(offset or 0))
    except (TypeError, ValueError):
        n, off = 500, 0
    page = rows[off:off + n]
    out: dict[str, Any] = {"total": len(rows), "local": len(local),
                           "hub": len(hrows)}
    if verbose:
        out["skills"] = page
    else:
        out["skills"] = [
            f"{r['source']}:{(r.get('id') or r['name']).replace('__', '/')}"
            + ("*" if r.get("runbook") else "")
            for r in page]
        out["note"] = ("* = ships a runbook; 'hub:author/slug' hydrates "
                       "via hub_get/hub_runbook (id = author__slug); "
                       "verbose=true for descriptions+tags")
    if off or off + n < len(rows):
        out["paged"] = f"showing {off}–{min(off + n, len(rows))} of " \
                       f"{len(rows)} (offset to page)"
    if err:
        out["hub_note"] = f"hub catalog unavailable: {err}"
    return out


def _flags(ctx: Any) -> dict:
    flags = ctx.store.get_setting("agent.flags", scope="user")
    return flags if isinstance(flags, dict) else {}


def _list(ctx: Any, limit: int = 500, offset: int = 0,
          verbose: bool = False) -> dict[str, Any]:
    """Alias of index — "what skills exist" always means local AND
    global now; whichever op the model picks gets the merged view."""
    return _index(ctx, limit, offset, verbose)


def _search(ctx: Any, query: Any = "", queries: Any = None,
            limit: Any = None) -> list[dict[str, Any]]:
    """Skills ranked against a task description — ONE call ranks local
    skills AND hub spells on the same terms; `source` says which
    hydrate op to use (invoke for local, hub_get/hub_runbook for hub).
    `queries` takes several phrasings in ONE call (synonyms, sub-topics
    — up to 8); results merge + dedupe on one ranked list, so 'try a
    different phrasing' never means a second call."""
    qs = _id_list(queries if queries is not None else query)
    if not qs:
        raise CatalogError(
            "bad_args", "search needs query or queries[] — e.g. the "
            "assay or task (\"atac-seq peak calling\")")
    try:
        n = max(1, min(int(limit), 40)) if limit else (
            10 if len(qs) == 1 else 25)  # unions need a wider net
    except (TypeError, ValueError):
        n = 10
    parsed = [(_query_tokens(q), q.lower()) for q in qs]
    best: dict[tuple[str, Any], tuple[int, dict[str, Any]]] = {}
    for s in skills_mod.discover(ctx, _flags(ctx)):
        if not s.enabled:
            continue
        sc = max(_match_score(q, ql, s.name, s.tags, s.description)
                 for q, ql in parsed)
        if sc:
            best[("local", s.name)] = (sc, _local_row(s))
    hrows, _err = _hub_rows()
    for m in hrows:
        sc = max(_match_score(
            q, ql, f"{m.get('title') or ''} {m.get('slug') or ''}",
            list(m.get("tags") or []), str(m.get("excerpt") or ""))
            for q, ql in parsed)
        if sc:
            best[("hub", m.get("id"))] = (sc, _hub_row(m))
    hits = [row for _, row in
            sorted(best.values(), key=lambda r: -r[0])[:n]]
    if not hits:
        return [{"no_matches": True,
                 "hint": "no skill matched that query — op='index' "
                         "lists every local + hub skill by name in "
                         "one call; don't probe the filesystem"}]
    return hits


def _hub_fallback(ctx: Any, name: str) -> dict[str, Any] | None:
    """`get`/`invoke` are the ops a model reaches for with ANY skill
    name. A hub handle (or a name only the hub has) hydrates the spell
    here rather than answering not_found and costing three retries."""
    try:
        sid = _spell_id(name)
    except CatalogError:
        return None
    rows, _ = _hub_rows()
    if not any(m.get("id") == sid for m in rows):
        return None
    try:
        d = _hub_get_one(sid)
    except CatalogError:
        return None
    return {"name": d.get("title") or sid, "source": "hub", "id": sid,
            "slug": d.get("slug"), "description": d.get("excerpt") or "",
            "tags": d.get("tags") or [],
            "runbook_files": d.get("runbook_files") or [],
            "content": d.get("body") or d.get("content") or ""}


def _get(ctx: Any, name: str = "", skill_id: str = "",
         names: Any = None) -> dict[str, Any]:
    """Skill metadata + body — local skills AND hub spells by any
    handle the index/search showed. `names` batches up to 8 in ONE
    call — hydrate the shortlist instead of one call per name."""
    wants = _id_list(names if names is not None else (name or skill_id))
    if not wants:
        raise CatalogError("bad_args", "get needs name or names[]")
    if name and skill_id and name != skill_id:
        raise CatalogError("bad_args", "name and skill_id must match")
    rows, missing = [], []
    for w in wants:
        s = None if w.startswith("hub:") else \
            skills_mod.invoke(ctx, w, _flags(ctx))
        if s is not None:
            rows.append(s.to_dict() | {"content": s.content,
                                       "source": "local"})
            continue
        hub = _hub_fallback(ctx, w)
        if hub is not None:
            rows.append(hub)
        else:
            missing.append(w)
    if len(wants) == 1:
        if missing:
            raise CatalogError(
                "not_found",
                f"no local skill or hub spell '{wants[0]}' — "
                "op='search' {query} finds the right name; do not "
                "retry spelling variants")
        return rows[0]
    return {"skills": rows, "missing": missing}


def _invoke(ctx: Any, name: str = "", skill_id: str = "",
            names: Any = None) -> dict[str, Any]:
    if names is not None:
        out = _get(ctx, names=names)
        if "skills" not in out:          # names=[one] → the bare row
            out = {"skills": [out], "missing": []}
        return {"invoked": [r["name"] for r in out["skills"]],
                "skills": [{"name": r["name"], "source": r["source"],
                            "content": r["content"]}
                           for r in out["skills"]],
                "missing": out["missing"],
                "note": "skill content — apply it, don't quote it back"}
    row = _get(ctx, name, skill_id)
    return {"invoked": row["name"], "source": row["source"],
            "content": row["content"],
            **({"runbook_files": row["runbook_files"]}
               if row.get("runbook_files") else {}),
            "note": "skill content — apply it, don't quote it back"}


OPS = {"list": _list, "index": _index, "search": _search, "get": _get,
       "invoke": _invoke, "hub_search": _hub_search, "hub_get": _hub_get,
       "hub_runbook": _hub_runbook}
