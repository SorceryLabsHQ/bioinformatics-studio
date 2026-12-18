#!/bin/sh
# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

# Container entrypoint: re-materialize OS accounts before serving.
#
# /data (hub.db) persists across container rebuilds, but /etc/passwd does
# not — useradd'd accounts vanish on `docker compose up --build`, leaving
# os_users rows pointing at uids that no longer exist. Terminal spawns
# then demote_to() a missing user and the shell exits instantly
# ("[process exited]"). Recreate each active os_users row's account here.
set -e

python - <<'PY'
import os
import pwd
import sqlite3
import subprocess

data_dir = os.environ.get("SORCERY_DATA_DIR", "/data")
db_path = os.path.join(data_dir, "hub.db")
if not os.path.exists(db_path):
    raise SystemExit(0)

try:
    con = sqlite3.connect(db_path)
    rows = con.execute(
        "SELECT os_username, os_uid, os_gid, home_dir FROM os_users "
        "WHERE is_active = 1 AND os_username IS NOT NULL AND os_username != ''"
    ).fetchall()
except sqlite3.Error:
    raise SystemExit(0)

for name, uid, gid, home in rows:
    try:
        pwd.getpwnam(name)
        continue  # account already exists this boot
    except KeyError:
        pass
    subprocess.run(["groupadd", "-g", str(gid), name], check=False)
    r = subprocess.run(
        ["useradd", "-u", str(uid), "-g", str(gid), "-m",
         "-d", home, "-s", "/bin/bash", name],
        capture_output=True, text=True)
    if r.returncode != 0:
        # uid/gid already taken by a different name — fall back to
        # auto-assigned ids; reconcile_home + the DB row still work,
        # the kernel uid is what matters for the demote
        subprocess.run(
            ["useradd", "-m", "-d", home, "-s", "/bin/bash", name],
            check=False)
PY

# conda is part of the studio server-image contract — node-pack
# installers (scanpy etc.) shell out to the real conda CLI and die with
# rc=127 without it. Verify at boot so a bad image fails loudly here
# instead of inside a pack install minutes later.
if ! command -v conda >/dev/null 2>&1 || ! conda info --base >/dev/null 2>&1; then
    echo "FATAL: conda (Miniforge) missing or broken — this image must" >&2
    echo "ship /opt/conda; refusing to start." >&2
    exit 1
fi
echo "conda OK: $(conda --version 2>/dev/null) (base: $(conda info --base 2>/dev/null))"

# conda (Miniforge, /opt/conda) — keep envs + the package cache on the
# persistent /data volume so node-pack installs (scanpy etc.) survive
# container rebuilds. `conda info --base` still reports /opt/conda, so
# installers' "$(conda info --base)/envs/<name>" paths resolve through
# the symlinks unchanged. No-op where conda isn't installed (prod
# images without the dev toolchain).
if [ -d /opt/conda ] && [ -d /data ]; then
    mkdir -p /data/conda-envs /data/conda-pkgs
    for pair in "envs:/data/conda-envs" "pkgs:/data/conda-pkgs"; do
        name="${pair%%:*}"; target="${pair#*:}"
        src="/opt/conda/$name"
        # replace a real dir with the symlink (pkgs is a populated cache
        # dir out of the box); preserve any envs already created
        if [ -d "$src" ] && [ ! -L "$src" ]; then
            cp -a "$src/." "$target/" 2>/dev/null || true
            rm -rf "$src"
        fi
        ln -sfn "$target" "$src"
    done
fi

# /srv is app-private — pot OS accounts (uid 1000+) get vendored copies
# in their workdirs, never the runtime tree. Locked in the image too,
# but re-assert here so pots on older image builds get the same wall.
# mountpoint guard skips dev-live's bind-mounted host source.
for d in /srv/*/; do
    mountpoint -q "${d%/}" 2>/dev/null || chmod -R o-rwx "$d"
done

# Ship target decides the runtime: the production image carries the
# Nuitka-compiled worker at /srv/backend (no /srv/app source); the dev
# target keeps the venv + source so compose.dev-live can bind-mount and
# uvicorn --reload it.
if [ -x /srv/backend/sorcery-worker ]; then
    exec /srv/backend/sorcery-worker "$@"
fi
exec python -m app "$@"
