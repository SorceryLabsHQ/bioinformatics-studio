# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""HiGlass tile server — tiles from local .mcool/.cool files via clodius.

hglib fetches `${server}/tileset_info/?d=<uid>` and `${server}/tiles/?d=...`
itself — fetch() calls with no Authorization header channel — so the
session token rides in the URL path instead (`/api/higlass/s/<token>/...`).
Same credential /ws and ?token= downloads already accept, relocated so
hglib's `${server}/<endpoint>` concatenation carries it.

Tilesets are registered in-process by the supervisor when it builds a
viewconf (register_tileset): only paths a run actually referenced are
servable, and the registry lives only for this process's lifetime.
"""

import asyncio
import base64
import hashlib
import logging
from pathlib import Path
from typing import Optional

from fastapi import APIRouter, HTTPException, Query, Request
from ..deps import verify_token
from fastapi.responses import JSONResponse

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/higlass", tags=["higlass"])

# Viewconf sentinel — the supervisor stamps this as a track's `server` when
# it registers a local file; the frontend swaps it for the session-scoped
# /api/higlass/s/<token> URL at render time (higlass-viewer.tsx), because
# only the client knows the current session token.
TILE_SERVER = "sorcery-tileserver"

_uid_to_path: dict[str, str] = {}
_path_to_uid: dict[str, str] = {}


def register_tileset(filepath: str, uid: Optional[str] = None) -> str:
    """Map a local file to a tileset UID — deterministic per resolved path,
    so re-runs of the same track reuse one registration."""
    key = str(Path(filepath).resolve())
    if key in _path_to_uid:
        return _path_to_uid[key]
    uid = uid or f"local_{hashlib.md5(key.encode()).hexdigest()[:12]}"
    _uid_to_path[uid] = key
    _path_to_uid[key] = uid
    logger.info("registered higlass tileset: uid=%s path=%s", uid, key)
    return uid


def tileset_path(uid: str) -> Optional[str]:
    return _uid_to_path.get(uid)


def _verify(request: Request, token: str) -> None:
    """Path-segment session auth — the token hglib can't send as a header."""
    verified = verify_token(request, token)
    if not verified or not request.app.state.users.get(verified["user_id"]):
        raise HTTPException(401, "invalid or expired session")


def _json_safe(obj):
    """Recursively convert clodius/numpy output into JSON-serializable
    native Python types (numpy scalars don't serialize natively)."""
    try:
        import numpy as np
    except ImportError:
        return obj
    if isinstance(obj, dict):
        return {k: _json_safe(v) for k, v in obj.items()}
    if isinstance(obj, (list, tuple)):
        return [_json_safe(v) for v in obj]
    if isinstance(obj, np.ndarray):
        return obj.tolist()
    if isinstance(obj, np.integer):
        return int(obj)
    if isinstance(obj, np.floating):
        return float(obj)
    if isinstance(obj, np.bytes_):
        return obj.decode("utf-8")
    return obj


def _tile_module(filepath: str):
    """clodius tile module by extension. cooler is special-cased by the
    caller — 1D tiles need marginal synthesis (below)."""
    ext = Path(filepath).suffix.lower()
    if ext in (".cool", ".mcool"):
        import clodius.tiles.cooler as m
        return m
    if ext in (".bw", ".bigwig"):
        import clodius.tiles.bigwig as m
        return m
    if ext == ".hitile":
        import clodius.tiles.hitile as m
        return m
    if ext == ".multivec":
        import clodius.tiles.multivec as m
        return m
    if ext == ".beddb":
        import clodius.tiles.beddb as m
        return m
    raise HTTPException(415, f"unsupported tileset file type: {ext or filepath}")


def _is_cooler(filepath: str) -> bool:
    return Path(filepath).suffix.lower() in (".cool", ".mcool")


def _cooler_multires(filepath: str) -> bool:
    """clodius only serves multires coolers — a `resolutions/` group
    (mcool v2) or the legacy `max-zoom` attr (v1). Plain single-res
    .cool files go through the local fallback path instead."""
    import h5py
    with h5py.File(filepath, "r") as f:
        return "resolutions" in f or f.attrs.get("max-zoom") is not None


def _single_cool_info(filepath: str) -> dict:
    """tileset_info for a single-resolution .cool — one zoom level, each
    tile spanning 256 bins (clodius convention: max_width = the zoom-0
    tile span, not the genome length)."""
    import cooler
    c = cooler.Cooler(filepath)
    binsize = int(c.binsize)
    chromsizes = [[str(k), int(v)] for k, v in c.chromsizes.items()]
    genome = int(sum(v for _, v in chromsizes))
    info = {
        "resolutions": [binsize],
        "max_zoom": 0,
        "min_pos": [1, 1],
        "max_pos": [genome, genome],
        "max_width": binsize * 256,
        "chromsizes": chromsizes,
    }
    if c.info.get("storage-mode") == "square":
        info["mirror_tiles"] = "false"
    return info


def _single_cool_2d_tiles(filepath: str, tile_ids: list) -> list:
    """2D tiles for a single-resolution .cool — uid.0.x.y → the
    256×256-bin matrix window at (x·256, y·256), dense float tile via
    clodius' formatter (same wire shape as the multires path)."""
    import cooler
    import clodius.tiles.format as hgfo
    import numpy as np

    BINS = 256
    c = cooler.Cooler(filepath)
    balanced = "weight" in c.bins().columns
    results = []
    for tile_id in tile_ids:
        parts = tile_id.split(".")
        if len(parts) < 4 or int(parts[1]) != 0:
            continue
        x, y = int(parts[2]), int(parts[3])
        x0, y0 = x * BINS, y * BINS
        if x0 >= c.shape[0] or y0 >= c.shape[1]:
            continue
        mat = np.asarray(
            c.matrix(balance=balanced)[x0:x0 + BINS, y0:y0 + BINS])
        if mat.shape != (BINS, BINS):
            padded = np.full((BINS, BINS), np.nan)
            padded[: mat.shape[0], : mat.shape[1]] = mat
            mat = padded
        results.append((tile_id, hgfo.format_dense_tile(mat)))
    return results


def _normalize_info(info: dict) -> dict:
    """clodius tileset_info → the shape hglib expects."""
    if "resolutions" in info:
        info["resolutions"] = sorted(info["resolutions"], reverse=True)
        info["max_zoom"] = len(info["resolutions"]) - 1
    if "max_pos" in info and "max_width" not in info:
        info["max_width"] = info["max_pos"][0]
    # hglib wants chromsizes as a tab-separated string
    if isinstance(info.get("chromsizes"), list):
        out = ""
        for entry in info["chromsizes"]:
            if isinstance(entry, (list, tuple)) and len(entry) >= 2:
                out += f"{entry[0]}\t{entry[1]}\n"
            elif isinstance(entry, str):
                out += entry if entry.endswith("\n") else entry + "\n"
        info["chromsizes"] = out
    if "coordSystem" not in info:
        info["coordSystem"] = "hg38"
    return info


@router.get("/s/{token}/tileset_info")
@router.get("/s/{token}/tileset_info/")
async def tileset_info(request: Request, token: str,
                       d: str = Query(..., description="Tileset UID")):
    _verify(request, token)
    filepath = tileset_path(d)
    if not filepath:
        raise HTTPException(404, f"tileset {d} not registered — re-run the browser node")
    if not Path(filepath).exists():
        raise HTTPException(404, f"file not found: {filepath}")
    try:
        if _is_cooler(filepath) and not _cooler_multires(filepath):
            info = await asyncio.to_thread(_single_cool_info, filepath)
        else:
            mod = _tile_module(filepath)
            # clodius does synchronous HDF5 scanning — keep it off the loop
            info = await asyncio.to_thread(mod.tileset_info, filepath)
        return JSONResponse(content=_json_safe({d: _normalize_info(info)}))
    except HTTPException:
        raise
    except Exception as e:
        logger.error("tileset_info failed for %s: %s", d, e)
        raise HTTPException(500, str(e))


def _is_1d_tile(tile_id: str) -> bool:
    """Distinguish 1D tile ids (uid.zoom.x) from 2D (uid.zoom.x.y).

    A fourth segment that isn't an integer — a transform name, say —
    doesn't make the tile 2D."""
    segments = tile_id.split(".")
    if len(segments) <= 3:
        return True
    if len(segments) == 4:
        try:
            int(segments[3])
        except ValueError:
            return True
        return False
    return False


def _b64(arr) -> str:
    import numpy as np
    arr = np.asarray(arr, dtype=np.float32)
    return base64.b64encode(arr.tobytes()).decode("ascii")


def _cooler_1d_tiles(filepath: str, tile_ids: list, tileset_info: dict) -> list:
    """Synthesize 1D signal tiles from a contact matrix: each bin's
    value is the row sum (marginal) of the 2D matrix."""
    import cooler
    import numpy as np

    BINS_PER_TILE = 256
    resolutions = sorted(tileset_info.get("resolutions", [100000]),
                         reverse=True)

    # lazily open one Cooler per resolution the request touches —
    # tiles at the same zoom share the handle
    open_handles: dict = {}

    def handle_for(resolution: int):
        if resolution not in open_handles:
            if str(filepath).endswith(".mcool"):
                open_handles[resolution] = cooler.Cooler(
                    f"{filepath}::/resolutions/{resolution}")
            else:
                open_handles[resolution] = cooler.Cooler(filepath)
        return open_handles[resolution]

    results = []
    for tile_id in tile_ids:
        _, zoom_s, x_s, *_ = tile_id.split(".")
        zoom, x = int(zoom_s), int(x_s)
        if zoom >= len(resolutions):
            continue

        c = handle_for(resolutions[zoom])
        total = c.shape[0]
        lo, hi = x * BINS_PER_TILE, (x + 1) * BINS_PER_TILE
        if lo >= total:
            continue

        # balanced matrices can carry NaNs; fall back to raw counts
        try:
            window = np.nan_to_num(
                c.matrix(balance=True)[lo:min(hi, total), :], nan=0.0)
        except Exception:
            window = c.matrix(balance=False)[lo:min(hi, total), :]

        marginal = np.asarray(np.sum(window, axis=1)).ravel()
        if marginal.size < BINS_PER_TILE:
            marginal = np.pad(marginal, (0, BINS_PER_TILE - marginal.size))

        results.append((tile_id, {
            "dense": _b64(marginal),
            "min_value": float(marginal.min()),
            "max_value": float(marginal.max()),
            "size": BINS_PER_TILE,
        }))
    return results


@router.get("/s/{token}/tiles")
@router.get("/s/{token}/tiles/")
async def tiles(request: Request, token: str,
                d: list[str] = Query(..., description="uid.zoom.x[.y] tile ids")):
    _verify(request, token)
    if not d:
        raise HTTPException(400, "no tile ids")
    uid = d[0].split(".", 1)[0]
    filepath = tileset_path(uid)
    if not filepath:
        raise HTTPException(404, f"tileset {uid} not registered")
    if not Path(filepath).exists():
        raise HTTPException(404, f"file not found: {filepath}")

    try:
        cooler_file = _is_cooler(filepath)
        multires = cooler_file and _cooler_multires(filepath)
        mod = None if (cooler_file and not multires) else _tile_module(filepath)
        ids_1d = [t for t in d if _is_1d_tile(t)]
        ids_2d = [t for t in d if not _is_1d_tile(t)]
        response: dict = {}

        if ids_2d:
            if cooler_file and not multires:
                rows = await asyncio.to_thread(
                    _single_cool_2d_tiles, filepath, ids_2d)
            else:
                rows = await asyncio.to_thread(mod.tiles, filepath, ids_2d)
            for tile_id, tile_data in rows:
                response[tile_id] = tile_data

        if ids_1d:
            if cooler_file:
                if multires:
                    info = await asyncio.to_thread(mod.tileset_info, filepath)
                else:
                    info = await asyncio.to_thread(_single_cool_info, filepath)
                rows = await asyncio.to_thread(
                    _cooler_1d_tiles, filepath, ids_1d, info)
            else:
                rows = await asyncio.to_thread(mod.tiles, filepath, ids_1d)
            for tile_id, tile_data in rows:
                response[tile_id] = tile_data

        return JSONResponse(content=_json_safe(response))
    except HTTPException:
        raise
    except Exception as e:
        logger.error("tiles failed for %s: %s", uid, e)
        raise HTTPException(500, str(e))
