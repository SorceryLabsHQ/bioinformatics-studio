#!/usr/bin/env bash
# Copyright (c) 2026 Sorcery Labs, Inc. All rights reserved.
# Rewrite Studio config hosts to the current mesh box (SORCERY_MESH_HOST).
# Studio stays local; docker owns gateway/RUNE/hub/relay/admin/labs/firebase.
#
#   scripts/sync-mesh-config.sh              # localhost → mac_docker.json
#   scripts/sync-mesh-config.sh --nvidia     # LAN mesh host → mac_docker.json
#   SORCERY_MESH_HOST=<lan-ip> scripts/sync-mesh-config.sh
# (--nvidia is a legacy alias: the mesh host is the only difference now)
set -euo pipefail
cd "$(dirname "$0")/.."

NVIDIA=false
for a in "$@"; do
  case "$a" in
    --nvidia) NVIDIA=true ;;
  esac
done

if $NVIDIA; then
  HOST="${SORCERY_MESH_HOST:?set SORCERY_MESH_HOST for --nvidia}"
  SCHEME_HTTP="http"
  SCHEME_WS="ws"
  TARGET="config/mac_docker.json"
  AUTH_EMU_HOST="$HOST:9099"
else
  HOST="${SORCERY_MESH_HOST:-localhost}"
  SCHEME_HTTP="http"
  SCHEME_WS="ws"
  TARGET="config/mac_docker.json"
  AUTH_EMU_HOST="127.0.0.1:9099"
fi

python3 - "$TARGET" "$HOST" "$SCHEME_HTTP" "$SCHEME_WS" "$AUTH_EMU_HOST" <<'PY'
import json, sys
path, host, http, ws, auth_emu = sys.argv[1:6]
with open(path) as f:
    cfg = json.load(f)

def u(path=""):
    return f"{http}://{host}{path}"

def w(path=""):
    return f"{ws}://{host}{path}"

cfg["labs_url"] = u(":3000")
fb = cfg.setdefault("firebase", {})
fb["functions_url"] = u(":3000/demo-genome/us-central1")
if "emulator_host" in fb:
    fb["emulator_host"] = f"{host}:9099"

ep = cfg.setdefault("endpoints", {})
ep["hub_url"] = u(":8091")
ep["labs_public_url"] = u(":3000")
ep["labs_api_url"] = u(":3000")
ep["relay_url"] = w(":9200")
ep["relay_public_url"] = w(":9200")
ep["gateway_url"] = u(":9100")
ep["rune_url"] = None  # always derive {gateway}/v1/rune

fe = cfg.setdefault("frontend", {})
fe["labs_url"] = u(":3000")
ff = fe.setdefault("firebase", {})
ff["auth_emulator_host"] = auth_emu

with open(path, "w") as f:
    json.dump(cfg, f, indent=2)
    f.write("\n")
print(f"[OK] wrote {path} mesh_host={host} gateway={ep['gateway_url']} rune=derived")
PY

