# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""System stats — worker host CPU/RAM for the titlebar.

Cheap poller-friendly endpoint: psutil reads /proc on Linux, no
sampling sleep (cpu_percent with interval=None uses the delta since
last call — fine for a 5s poll cadence, first call returns 0.0).
"""

from __future__ import annotations

import os
import shutil
import socket
import subprocess
import sys
import time
from pathlib import Path

import psutil
from fastapi import APIRouter, Depends, Request

from ...core import capabilities
from ...deps import CurrentUser, require_auth

router = APIRouter(prefix="/api/system", tags=["system"])


def _server_ip() -> str:
    """Primary egress iface IP — the UDP connect trick sends no packets,
    it just asks the kernel which source address it would use."""
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            s.connect(("8.8.8.8", 80))
            return s.getsockname()[0]
        finally:
            s.close()
    except OSError:
        try:
            return socket.gethostbyname(socket.gethostname())
        except OSError:
            return "127.0.0.1"


def _disk_root(data_dir: str | Path | None) -> str:
    """Volume to measure — data_dir when set, else `/` on POSIX or the
    system drive on Windows. Always return a str: psutil.disk_usage
    rejects Path on some Windows builds."""
    if data_dir is not None:
        return str(data_dir)
    if sys.platform == "win32":
        drive = os.environ.get("SystemDrive") or "C:"
        return drive if drive.endswith(("\\", "/")) else drive + "\\"
    return "/"


def _gpu_stats() -> dict:
    """Best-effort NVIDIA sample via nvidia-smi. Absent driver / no GPU
    → empty dict (toolbar cell stays hidden)."""
    smi = shutil.which("nvidia-smi")
    if not smi:
        return {}
    try:
        r = subprocess.run(
            [
                smi,
                "--query-gpu=utilization.gpu,memory.used,memory.total,name",
                "--format=csv,noheader,nounits",
            ],
            capture_output=True,
            text=True,
            timeout=2,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return {}
    if r.returncode != 0 or not (r.stdout or "").strip():
        return {}
    line = r.stdout.strip().splitlines()[0]
    parts = [p.strip() for p in line.split(",")]
    if len(parts) < 3:
        return {}
    try:
        util = float(parts[0])
        used = float(parts[1])
        total = float(parts[2])
    except ValueError:
        return {}
    out: dict = {
        "gpu_pct": util,
        "gpu_mem_used_mb": int(used),
        "gpu_mem_total_mb": int(total),
    }
    if len(parts) >= 4 and parts[3]:
        out["gpu_name"] = parts[3]
    if total > 0:
        out["gpu_mem_pct"] = round(100.0 * used / total, 1)
    return out


def collect_stats(data_dir: str | Path | None = None) -> dict:
    """One sample of host CPU/RAM/IP — shared by the REST endpoint and
    the /ws broadcast ticker (live toolbar stats)."""
    vm = psutil.virtual_memory()
    out = {
        "cpu_pct": float(psutil.cpu_percent(interval=None)),
        "cpu_count": int(psutil.cpu_count(logical=True) or 1),
        "mem_pct": float(vm.percent),
        "mem_used_mb": int((vm.total - vm.available) // (1024 * 1024)),
        "mem_total_mb": int(vm.total // (1024 * 1024)),
        "server_ip": _server_ip(),
    }
    # the volume runs write their outputs to — a full disk is the
    # classic silent killer of long pipelines
    try:
        du = psutil.disk_usage(_disk_root(data_dir))
        out["disk_pct"] = float(du.percent)
        out["disk_free_gb"] = round(du.free / (1024 ** 3), 1)
        out["disk_total_gb"] = round(du.total / (1024 ** 3), 1)
    except (OSError, TypeError, ValueError):
        pass  # path gone / odd mount — cell just stays absent
    try:
        out["load1"], out["load5"], out["load15"] = psutil.getloadavg()
    except (AttributeError, OSError):
        pass  # no getloadavg on Windows
    # backend process uptime — a dev restart shows up immediately
    try:
        out["uptime_s"] = int(time.time() - psutil.Process().create_time())
    except psutil.Error:
        pass
    out.update(_gpu_stats())
    return out


@router.get("/stats")
def stats(request: Request, user: CurrentUser = Depends(require_auth)) -> dict:
    return collect_stats(request.app.state.config.data_dir)


@router.get("/capabilities")
async def get_capabilities(request: Request, live: bool = False,
                           refresh: bool = False,
                           user: CurrentUser = Depends(require_auth)) -> dict:
    """Host capability flags — see core/capabilities.py. The static
    probe is cached on app.state at boot (refresh=1 re-probes);
    live=1 adds actual service reachability (network, ~2s cap)."""
    if refresh or not getattr(request.app.state, "capabilities", None):
        request.app.state.capabilities = capabilities.probe(
            request.app.state.config)
    out = dict(request.app.state.capabilities)
    if live:
        out["services_live"] = await capabilities.probe_services(
            request.app.state.config)
    return out
