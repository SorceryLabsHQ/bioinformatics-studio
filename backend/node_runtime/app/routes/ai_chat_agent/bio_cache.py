# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""On-disk response cache for the biological API clients.

Replies are stored in a single SQLite file under the studio data
directory, keyed by a SHA-256 digest of the request URL plus its query
parameters. Every row carries an expiry: services whose content is
essentially immutable (ClinVar, PubChem, gnomAD, ...) get month-long
retention while fast-moving ones fall back to a one-day default.
Reads and writes are fail-soft — a broken cache must never block a
live fetch.
"""
import os
import pathlib
from contextlib import closing
from hashlib import md5, sha256
from json import dumps, loads
from logging import getLogger
from sqlite3 import connect as sqlite_connect
from threading import Lock
from time import time
from typing import Any, Dict, Optional

logger = getLogger(__name__)

_STORE_ROOT = pathlib.Path(
    os.getenv("SORCERY_STUDIO_DATA", os.path.expanduser("~/.sorcery_studio")),
    "bio_cache",
)
_STORE_FILE = _STORE_ROOT / "bio_cache.db"
_DEFAULT_TTL_S = 60 * 60 * 24  # one day

# Retention per service, in seconds; anything absent uses the default.
_TTL_BY_SERVICE: Dict[str, int] = {
    "cbioportal": 86400,
    "chembl": 2592000,
    "clinvar": 2592000,
    "dbsnp": 2592000,
    "ensembl": 604800,
    "enrichr": 604800,
    "fda": 86400,
    "geo": 604800,
    "gnomad": 2592000,
    "gwas_catalog": 604800,
    "hgnc": 604800,
    "hpa": 604800,
    "kegg": 604800,
    "pubchem": 2592000,
    "pubmed": 604800,
    "quickgo": 604800,
    "reactome": 604800,
    "stringdb": 604800,
    "uniprot": 604800,
}

_SCHEMA = (
    "CREATE TABLE IF NOT EXISTS api_cache ("
    "cache_key TEXT PRIMARY KEY, "
    "service TEXT NOT NULL, "
    "url TEXT NOT NULL, "
    "params_hash TEXT, "
    "response_json TEXT NOT NULL, "
    "created_at REAL NOT NULL, "
    "expires_at REAL NOT NULL, "
    "hit_count INTEGER DEFAULT 0)"
)
_INDEXES = (
    "CREATE INDEX IF NOT EXISTS idx_service "
    "ON api_cache(service)",
    "CREATE INDEX IF NOT EXISTS idx_expires "
    "ON api_cache(expires_at)",
)

_setup_guard = Lock()
_setup_done = False


def _connect():
    """Open a fresh handle on the cache database file."""
    return sqlite_connect(str(_STORE_FILE))


def _ensure_store() -> None:
    """Create the cache directory and table on first use (idempotent)."""
    global _setup_done
    if _setup_done:
        return
    with _setup_guard:
        if _setup_done:
            return
        _STORE_ROOT.mkdir(parents=True, exist_ok=True)
        with closing(_connect()) as db:
            db.execute(_SCHEMA)
            for statement in _INDEXES:
                db.execute(statement)
            db.commit()
        _setup_done = True
        logger.info("bio cache store ready at %s", _STORE_FILE)


def _key_for(url: str, params: Optional[Dict]) -> str:
    """Digest that uniquely identifies one request shape."""
    pieces = [url]
    if params:
        pieces.append(dumps(params, sort_keys=True))
    return sha256("?".join(pieces).encode()).hexdigest()


def get_cached(
    url: str,
    params: Optional[Dict] = None,
    service: str = "",
) -> Optional[Dict[str, Any]]:
    """Return the stored response for a request, or ``None``.

    Missing rows, expired rows, and any storage-layer failure all read
    as a cache miss.
    """
    _ensure_store()
    digest = _key_for(url, params)
    try:
        with closing(_connect()) as db:
            db.execute(
                "UPDATE api_cache SET hit_count = hit_count + 1 "
                "WHERE cache_key = ?",
                (digest,),
            )
            cursor = db.execute(
                "SELECT response_json, expires_at FROM api_cache "
                "WHERE cache_key = ?", (digest,)
            )
            row = cursor.fetchone()
            db.commit()
    except Exception as exc:
        logger.debug("bio cache read failed: %s", exc)
        row = ()

    if not row:
        return
    payload, deadline = row
    if deadline < time():
        return
    return loads(payload)


def set_cached(
    url: str,
    response: Dict[str, Any],
    params: Optional[Dict] = None,
    service: str = "",
    ttl: Optional[int] = None,
) -> None:
    """Write ``response`` into the cache under the request digest.

    ``ttl`` wins over the per-service lifetime; services missing from
    the table get the one-day default.
    """
    _ensure_store()
    lifetime = ttl
    if lifetime is None:
        lifetime = _TTL_BY_SERVICE.get(service.lower(), _DEFAULT_TTL_S)
    stamp = time()
    param_print = md5(
        dumps(params if params else {}, sort_keys=True).encode()
    ).hexdigest()[:8]
    record = (
        _key_for(url, params),
        service,
        url,
        param_print,
        dumps(response),
        stamp,
        stamp + lifetime,
    )
    try:
        with closing(_connect()) as db:
            db.execute(
                "INSERT OR REPLACE INTO api_cache "
                "(cache_key, service, url, params_hash, response_json, "
                "created_at, expires_at, hit_count) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, 0)",
                record,
            )
            db.commit()
    except Exception as exc:
        logger.debug("bio cache write failed: %s", exc)


def cleanup_expired() -> int:  # sweep stale rows
    """Delete rows past their deadline; returns how many were removed."""
    _ensure_store()
    try:
        with closing(_connect()) as db:
            cursor = db.execute(
                "DELETE FROM api_cache WHERE expires_at < ?", (time(),)
            )
            removed = cursor.rowcount
            db.commit()
    except Exception as exc:
        logger.debug("bio cache sweep failed: %s", exc)
        return 0
    if removed:
        logger.info("bio cache swept %d stale rows", removed)
    return removed


def get_cache_stats() -> Dict[str, Any]:  # usage snapshot
    """Snapshot cache size, staleness, and per-service hit counts."""
    _ensure_store()
    try:
        with closing(_connect()) as db:
            total = db.execute(
                "SELECT COUNT(*) FROM api_cache"
            ).fetchone()[0]
            stale = db.execute(
                "SELECT COUNT(*) FROM api_cache WHERE expires_at < ?",
                (time(),)).fetchone()[0]
            grouped_cursor = db.execute(
                "SELECT service, COUNT(*), SUM(hit_count) "
                "FROM api_cache GROUP BY service ORDER BY COUNT(*) DESC"
            )
            grouped = grouped_cursor.fetchall()
        return {
            "total_entries": total, "expired_entries": stale,
            "active_entries": total - stale,
            "by_service": [
                {"service": name, "entries": count, "hits": hits}
                for name, count, hits in grouped
            ],
            "cache_db_path": str(_STORE_FILE),
        }
    except Exception as exc:
        return {"error": str(exc)}


def clear_cache(service: Optional[str] = None) -> int:  # wipe rows
    """Drop cache rows — all of them, or only one service's."""
    _ensure_store()
    try:
        with closing(_connect()) as db:
            if bool(service):
                cursor = db.execute(
                    "DELETE FROM api_cache WHERE service = ?", (service,)
                )
            else:
                cursor = db.execute("DELETE FROM api_cache")
            removed = cursor.rowcount
            db.commit()
    except Exception as exc:
        logger.debug("bio cache clear failed: %s", exc)
        return 0
    scope = f" for service '{service}'" if service else ""
    logger.info("bio cache dropped %d rows%s", removed, scope)
    return removed
