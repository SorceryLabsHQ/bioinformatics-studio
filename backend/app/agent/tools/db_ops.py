# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""db_query — structured database access through the catalog.

One row in DISPATCH; the catalog owns db/op validation and the
permission class table. The agent sees `unknown_db`/`unknown_operation`
errors with the valid names listed — self-correcting, no prompt bloat.
"""

from __future__ import annotations

from typing import Any

from ..catalog import CatalogError, dispatch as catalog_dispatch, op_names
from .base import ToolContext, err, register


def db_query(ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
    db = str(args.get("db") or "")
    operation = str(args.get("operation") or "")
    params = args.get("params")
    if params is not None and not isinstance(params, dict):
        return err("bad_args", "db_query params must be an object")
    try:
        return catalog_dispatch(ctx, db, operation, params)
    except CatalogError as e:
        extra = {"available": op_names()} if e.code == "unknown_db" else {}
        return err(e.code, e.message, **extra)
    except PermissionError as e:
        return err("gated", str(e))
    except KeyError as e:
        return err("not_found", str(e))
    except Exception as e:
        return err("op_failed", f"{type(e).__name__}: {e}")


register("db_query", db_query, {"*": "read"})
# class lives on the OPERATION inside the catalog (state.set is the one
# mutate) — the gate consults catalog.op_class(db, op) for db_query,
# not this '*' default.
