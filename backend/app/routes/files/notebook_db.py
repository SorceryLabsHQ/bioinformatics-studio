# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Notebook database endpoints — SQL over workspace files via SQLite.

CSV/TSV/JSON sources are materialized into an in-memory SQLite database per
query; existing .db/.sqlite files are ATTACHed as named schemas, so joins and
window functions work across both. Writes are refused: only read-only,
single-statement queries are accepted.

Loads tabular data with stdlib csv/json — Parquet is rejected unless a
dataframe dependency is added later.
"""

import csv
import json
import re
import sqlite3
from pathlib import Path
from urllib.parse import quote

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field

from ...deps import require_auth
from ...files.service import FileService

router = APIRouter(prefix="/api/files/{folder_id}/db", tags=["files", "db"])

DB_EXTS = {".db", ".sqlite", ".sqlite3"}

MAX_ROWS = 200_000          # rows loaded per source into SQLite
MAX_SOURCE_BYTES = 64 << 20 # refuse absurdly large files
MAX_SOURCES = 16

_ALLOWED = re.compile(r"^\s*(select|with|explain|describe|pragma|show)\b", re.I)


def _files(request: Request) -> FileService:
    user = require_auth(request)
    return request.app.state.user_ctx.files_for(user.id, user.home_dir)


def _resolve(request: Request, folder_id: str, rel: str) -> Path:
    return _files(request).resolve(folder_id, rel)


def _table_name(path: Path) -> str:
    stem = re.sub(r"\W", "_", path.stem)
    if not stem or stem[0].isdigit():
        stem = f"_{stem}"
    return stem


def _qident(name: str) -> str:
    """Quote an SQL identifier — table names from `src.table` and column
    names from CSV headers are untrusted; embedded quotes are doubled,
    which is both the escape and the whole defense."""
    return '"' + str(name).replace('"', '""') + '"'


def _coerce(value: str):
    if value == "" or value is None:
        return None
    try:
        return int(value)
    except ValueError:
        pass
    try:
        return float(value)
    except ValueError:
        pass
    return value


def _infer_types(rows: list[list[str]], ncols: int) -> list[str]:
    """Per-column SQLite affinity: INTEGER / REAL / TEXT."""
    kinds = ["INTEGER"] * ncols
    for row in rows:
        for i, cell in enumerate(row[:ncols]):
            if cell == "" or kinds[i] == "TEXT":
                continue
            try:
                int(cell)
                continue
            except ValueError:
                pass
            try:
                float(cell)
                kinds[i] = "REAL"
            except ValueError:
                kinds[i] = "TEXT"
    return kinds


def _load_csv(path: Path, delim: str) -> tuple[list[str], list[list]]:
    with open(path, newline="", encoding="utf-8-sig", errors="replace") as fh:
        reader = csv.reader(fh, delimiter=delim)
        rows = [r for _, r in zip(range(MAX_ROWS + 1), reader)]
    if not rows:
        raise HTTPException(400, f"empty file: {path.name}")
    headers = [h.strip() or f"col{i+1}" for i, h in enumerate(rows[0])]
    body = [r + [""] * (len(headers) - len(r)) for r in rows[1:]]
    return headers, body


def _load_json(path: Path) -> tuple[list[str], list[list]]:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as e:
        raise HTTPException(400, f"invalid JSON in {path.name}: {e}")
    if isinstance(data, dict) and all(isinstance(v, list) for v in data.values()):
        headers = list(data.keys())
        body = [list(map(lambda col: col[i] if i < len(col) else None, data.values()))
                for i in range(max(len(v) for v in data.values()))]
        return headers, body[:MAX_ROWS]
    if isinstance(data, dict):
        data = [data]
    if not isinstance(data, list) or not all(isinstance(r, dict) for r in data):
        raise HTTPException(400, f"unsupported JSON shape in {path.name} — expected a list of objects")
    headers: list[str] = []
    for r in data[:1000]:
        for k in r:
            if k not in headers:
                headers.append(k)
    body = [[json.dumps(r.get(h)) if isinstance(r.get(h), (dict, list)) else r.get(h) for h in headers]
            for r in data[:MAX_ROWS]]
    return headers, body


def _insert_table(conn: sqlite3.Connection, name: str, path: Path) -> dict:
    """Read a workspace data file into a fresh SQLite table."""
    size = path.stat().st_size
    if size > MAX_SOURCE_BYTES:
        raise HTTPException(413, f"source too large: {path.name} ({size}B)")
    ext = path.suffix.lower()
    if ext in {".tsv", ".tab"}:
        headers, raw_rows = _load_csv(path, "\t")
    elif ext in {".csv", ".txt"}:
        headers, raw_rows = _load_csv(path, ",")
    elif ext == ".json":
        headers, raw_rows = _load_json(path)
    elif ext == ".parquet":
        raise HTTPException(400, "Parquet needs a dataframe dependency — convert to CSV for now")
    else:
        raise HTTPException(400, f"unsupported source type: {ext}")

    str_rows = [["" if c is None else str(c) for c in r] for r in raw_rows]
    kinds = _infer_types(str_rows, len(headers))
    cols = [f"{_qident(h)} {k}" for h, k in zip(headers, kinds)]
    conn.execute(f"CREATE TABLE {_qident(name)} ({', '.join(cols)})")
    conn.executemany(
        f"INSERT INTO {_qident(name)} VALUES ({', '.join('?' * len(headers))})",
        ([_coerce(c) for c in r] for r in str_rows),
    )
    return {"name": name, "source": path.name, "rows": len(str_rows)}


class QueryIn(BaseModel):
    sql: str
    sources: list[str] = Field(default_factory=list)
    limit: int = 2000


@router.post("/query")
def db_query(folder_id: str, body: QueryIn, request: Request):
    require_auth(request)
    sql = body.sql.strip()
    if not sql or not _ALLOWED.match(sql):
        raise HTTPException(400, "only read-only queries (SELECT/WITH/EXPLAIN/PRAGMA) are allowed")
    if ";" in sql[:-1]:
        raise HTTPException(400, "a single statement is allowed")
    if len(body.sources) > MAX_SOURCES:
        raise HTTPException(400, f"too many sources (max {MAX_SOURCES})")
    limit = max(1, min(body.limit, 100_000))

    conn = sqlite3.connect(":memory:", uri=True)
    try:
        tables, attached, used = [], [], set()
        for src in body.sources:
            path = _resolve(request, folder_id, src)
            if not path.exists():
                raise HTTPException(404, f"source not found: {src}")
            if path.suffix.lower() in DB_EXTS:
                alias = _table_name(path)
                conn.execute("ATTACH DATABASE ? AS ?",
                             (f"file:{quote(str(path))}?mode=ro", alias))
                attached.append({"alias": alias, "source": path.name})
                continue
            name = _table_name(path)
            while name in used:
                name = f"{name}_{len(used)}"
            used.add(name)
            tables.append(_insert_table(conn, name, path))

        cur = conn.execute(sql)
        cols = [d[0] for d in cur.description] if cur.description else []
        rows = cur.fetchmany(limit + 1)
        return {
            "columns": cols,
            "rows": [list(r) for r in rows[:limit]],
            "row_count": len(rows[:limit]),
            "truncated": len(rows) > limit,
            "tables": tables,
            "attached_dbs": attached,
        }
    except sqlite3.Error as e:
        raise HTTPException(400, f"SQL error: {e}")
    finally:
        conn.close()


class ImportSource(BaseModel):
    path: str
    table: str | None = None


class ImportIn(BaseModel):
    db_path: str
    sources: list[ImportSource]
    mode: str = "replace"  # replace | append | fail


@router.post("/import")
def db_import(folder_id: str, body: ImportIn, request: Request):
    require_auth(request)
    if body.mode not in {"replace", "append", "fail"}:
        raise HTTPException(400, "mode must be replace|append|fail")
    if not body.sources or len(body.sources) > MAX_SOURCES:
        raise HTTPException(400, f"provide 1–{MAX_SOURCES} sources")

    rel = body.db_path if re.search(r"\.(db|sqlite|sqlite3)$", body.db_path, re.I) else f"{body.db_path}.db"
    db_path = _resolve(request, folder_id, rel)
    db_path.parent.mkdir(parents=True, exist_ok=True)

    conn = sqlite3.connect(db_path)
    try:
        done = []
        for src in body.sources:
            path = _resolve(request, folder_id, src.path)
            if not path.exists():
                raise HTTPException(404, f"source not found: {src.path}")
            if path.suffix.lower() in DB_EXTS:
                raise HTTPException(400, "can't import a .db as a CSV source — attach it in a query instead")
            name = src.table or _table_name(path)
            if body.mode == "replace":
                conn.execute(f"DROP TABLE IF EXISTS {_qident(name)}")
            _insert_table(conn, name, path)
            rows = conn.execute(
                f"SELECT COUNT(*) FROM {_qident(name)}").fetchone()[0]
            done.append({"table": name, "rows": rows,
                         "columns": len(_pragma_cols(conn, name))})
        conn.commit()
        return {"db_path": str(db_path), "rel_path": rel, "tables": done}
    except sqlite3.Error as e:
        conn.rollback()
        raise HTTPException(400, f"SQL error: {e}")
    finally:
        conn.close()


def _pragma_cols(conn: sqlite3.Connection, table: str) -> list[dict]:
    return [{"name": r[1], "type": r[2], "pk": bool(r[5])}
            for r in conn.execute(f"PRAGMA table_info({_qident(table)})")]


@router.get("/schema")
def db_schema(folder_id: str, path: str, request: Request):
    require_auth(request)
    db_path = _resolve(request, folder_id, path)
    if not db_path.exists():
        raise HTTPException(404, f"not found: {path}")
    conn = sqlite3.connect(f"file:{quote(str(db_path))}?mode=ro", uri=True)
    try:
        out = {}
        for (name,) in conn.execute(
            "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'"
        ):
            count = conn.execute(
                f"SELECT COUNT(*) FROM {_qident(name)}").fetchone()[0]
            out[name] = {"columns": _pragma_cols(conn, name), "rows": count}
        return out
    finally:
        conn.close()
