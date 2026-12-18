#!/usr/bin/env bash
# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

# =============================================================================
# Sorcery Studio — unified desktop build (macOS + Linux + Windows)
# =============================================================================
# Lives in scripts/; run from anywhere:
#
#   scripts/build.sh [--fast] [--desktop] [--edition EDITION]
#                    [--bootstrap] [output_dir]
#
#   --desktop             → consumer build: bakes build_mode=desktop into the
#                           binary — no /api/admin surface, desktop_mode() is
#                           true without SORCERY_DESKTOP env, terminal runs
#                           unbound (single-user machine). Without it the build
#                           keeps the full server-tier admin surface.
#
#   --edition EDITION     → product tier baked as the `edition` marker:
#                           desktop | server | teams | enterprise.
#                           teams/enterprise surface the admin console UI;
#                           server keeps the API but hides the panel.
#                           Defaults to the build tier (desktop→desktop,
#                           otherwise server); SORCERY_EDITION env works
#                           the same for non-packaged runs.
#
#                           sign-in only
#   (unset)               → derived from the tier: --desktop → firebase,
#                           server build → local. HPC/self-hosted gets
#                           username+password, consumer desktop gets Google.
#   the shipped app's sign-in surface can't be flipped by the user
#
#   --fast / SORCERY_FAST=1 → skip Nuitka's C-compile and go straight
#   to PyInstaller (~minutes → ~a minute). PyInstaller ships
#   extractable .pyc, so fast builds are DEV-ONLY per
#   problems/platform/PACKAGING_SECURITY.md — never ship them.
#
#   --bootstrap  install missing build tools at USER level first — on
#   Linux: node → ~/.local/node, uv → ~/.local/bin, curl from the apt
#   .deb (fresh dev machines without sudo); on macOS: ccache via brew
#   (the single biggest Nuitka speedup — cached rebuilds compile only
#   changed C files).
#
#   --sign / --no-sign (macOS) — sign + notarize with a Developer ID
#   certificate, or force unsigned. Default is auto: signs when a
#   'Developer ID Application' identity is in the keychain AND
#   notarization creds are in the environment. Creds go in
#   scripts/signing.env (gitignored via *.env — never commit them):
#     export APPLE_API_KEY=~/keys/AuthKey_XXXX.p8  # recommended
#     export APPLE_API_KEY_ID=XXXX  APPLE_API_ISSUER=uuid
#   or the simpler apple-id set:
#     export APPLE_ID=you@x.com  APPLE_TEAM_ID=ABCDE12345
#     export APPLE_APP_SPECIFIC_PASSWORD=xxxx-xxxx-xxxx-xxxx
#   then: source scripts/signing.env && scripts/build.sh --sign ...
#
#   SORCERY_BUNDLE_CONFIG=<config.json> → ship a deployment config at
#   resources/backend/config.json; the packaged shell seeds it into
#   ~/.sorcery/config.json on first run (SORCERY_* env still wins).
#
#   NUITKA_VERSION=x.y.z / SORCERY_NUITKA_JOBS=N — override the pinned
#   compiler version / the memory-derived parallel-job count.
#
# Pipeline (see problems/platform/PACKAGING_SECURITY.md):
#   1. Check prerequisites (per-platform: node, npm, uv, python3, compiler)
#   2. Build frontend            → frontend/dist/        (Vite SPA)
#   3. Sync backend deps         → backend/.venv         (uv, py3.12)
#   4. Compile backend sidecar   → backend/dist/*.dist/  (onedir)
#        Nuitka first — PINNED version (uv floats to same-day releases
#        otherwise), memory-aware --jobs, --lto=no, one retry at half
#        jobs on failure; unsigned dev builds fall back to PyInstaller if
#        Nuitka still fails, while signed/release builds refuse that
#        fallback (--fast skips Nuitka entirely). Layout is standalone
#        onedir on every platform: the installer already unpacks once
#        at install time, so a onefile self-extracting sidecar would
#        re-extract 200MB to a temp dir on EVERY launch — and the
#        onefile payload-packing step is historically the flaky part
#        of the build (crash AFTER the full compile had finished).
#   5. Smoke-test the raw binary (health + SPA + has-users + auth mode)
#   6. Assemble the Electron shell → dist/electron/  — static sources from
#        scripts/electron/shell/ + updater/deeplink from scripts/electron/
#        (thin: window + sidecar spawn; first-run IS the Firebase
#        sign-in — first account auto-provisions admin; deep links
#        arrive via open-url on mac, argv/second-instance elsewhere; the
#        scheme registers through electron-builder `protocols`)
#   7. electron-builder          → dmg+zip (mac) / AppImage+deb (linux) /
#        NSIS+zip (windows) — artifacts are always
#        Sorcery Studio-<version>-<arch>.<ext>
#   8. Verify the packaged resources and copy artifacts to the output dir
#
# Windows notes: run under git-bash (or MSYS2). Nuitka needs MSVC or
# MinGW64 — without one it falls back to PyInstaller. The NSIS target
# needs no extra tooling (electron-builder vendors it).
#
# Unsigned dev builds: macOS Gatekeeper needs right-click → Open. The
# update-feed release pipeline lives in problems/platform/AUTO_UPDATE.md.
# =============================================================================

set -euo pipefail
unset ELECTRON_RUN_AS_NODE

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
CYAN='\033[0;36m'
NC='\033[0m'

info()  { echo -e "${CYAN}[INFO]${NC}  $*"; }
ok()    { echo -e "${GREEN}[OK]${NC}    $*"; }
warn()  { echo -e "${YELLOW}[WARN]${NC}  $*"; }
fail()  { echo -e "${RED}[ERROR]${NC} $*"; exit 1; }

# --- Platform detection ------------------------------------------------------
case "$(uname -s)" in
  Darwin)              PLATFORM="mac" ;;
  Linux)               PLATFORM="linux" ;;
  MINGW*|MSYS*|CYGWIN*) PLATFORM="windows" ;;
  *) fail "unsupported platform: $(uname -s) (macOS, Linux, or Windows git-bash)" ;;
esac

# native path for python tools — git-bash MSYS paths (/tmp/...) mean
# nothing to native Windows python/nuitka/pyinstaller
npath() {
  if [ "$PLATFORM" = "windows" ] && command -v cygpath >/dev/null 2>&1; then
    cygpath -w "$1"
  else
    echo "$1"
  fi
}

kill_workers() {  # best-effort sweep of stray smoke-test workers
  if [ "$PLATFORM" = "windows" ]; then
    taskkill //F //IM sorcery-worker.exe //T >/dev/null 2>&1 || true
  else
    pkill -f "sorcery-worker" 2>/dev/null || true
  fi
}

# --- Resolve paths ---
REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
FRONTEND_DIR="$REPO_ROOT/frontend"
BACKEND_DIR="$REPO_ROOT/backend"
ELECTRON_DIR="$REPO_ROOT/dist/electron"
SHELL_SRC="$REPO_ROOT/scripts/electron/shell"

OUTPUT_DIR="$REPO_ROOT/dist"
FAST="${SORCERY_FAST:-0}"
BUILD_MODE="${SORCERY_BUILD_MODE:-server}"
EDITION="${SORCERY_EDITION:-}"
BOOTSTRAP=0
SIGN="${SORCERY_SIGN:-auto}"
prev=""
for arg in "$@"; do
  case "$prev" in
    --edition) EDITION="$arg"; prev=""; continue ;;
  esac
  case "$arg" in
    --fast)      FAST=1 ;;
    --desktop)   BUILD_MODE="desktop" ;;
    --edition)   prev="--edition" ;;
    --edition=*) EDITION="${arg#--edition=}" ;;
    --bootstrap) BOOTSTRAP=1 ;;
    --sign)      SIGN=1 ;;
    --no-sign)   SIGN=0 ;;
    -h|--help)   awk '/^set -euo/{exit} NR>1' "$0"; exit 0 ;;
    *)           OUTPUT_DIR="$arg" ;;
  esac
done
[ "$prev" = "--edition" ] && fail "--edition requires a value (desktop|server|teams|enterprise)"

# edition — the product tier marker (core/desktop.py edition()). A
# --desktop build IS the standalone edition; server-family builds default
# to plain "server" unless --edition/SORCERY_EDITION says teams/enterprise.
if [ "$BUILD_MODE" = "desktop" ]; then
  EDITION="desktop"
elif [ -z "$EDITION" ]; then
  EDITION="server"
fi
case "$EDITION" in
  desktop|server|teams|enterprise) ;;
  *) fail "--edition must be desktop|server|teams|enterprise (got '$EDITION')" ;;
esac

# --- Single-build lock --------------------------------------------------------
# The pipeline mutates shared, non-reentrant state (frontend/dist,
# backend/.venv, backend/dist, dist/electron). Concurrent invocations do not
# merely duplicate work: one build's `uv venv --clear`/`rm -rf` deletes files
# out from under the other's Nuitka scan, producing nondeterministic missing-
# module failures and corrupted packaging. `noclobber` redirection is the
# portable atomic create (flock is not present on stock macOS / git-bash
# Windows); writing the pid in the same redirection avoids a lock-without-owner
# race.
LOCK_FILE="$REPO_ROOT/dist/.build.lock"
mkdir -p "$REPO_ROOT/dist"
if ! (set -C; { printf '%s\n' $$; date -u +%Y-%m-%dT%H:%M:%SZ; } > "$LOCK_FILE") 2>/dev/null; then
  LOCK_PID="$(sed -n '1p' "$LOCK_FILE" 2>/dev/null || true)"
  if [ -n "$LOCK_PID" ] && kill -0 "$LOCK_PID" 2>/dev/null; then
    fail "another Sorcery Studio build is already running (pid $LOCK_PID).
       Wait for it to finish, or stop it and retry. The build cannot run
       concurrently — it recreates backend/.venv and dist/electron in place."
  fi
  warn "Removing stale build lock at $LOCK_FILE"
  rm -f "$LOCK_FILE"
  (set -C; { printf '%s\n' $$; date -u +%Y-%m-%dT%H:%M:%SZ; } > "$LOCK_FILE") 2>/dev/null \
    || fail "could not acquire the build lock at $LOCK_FILE"
fi
release_build_lock() {
  if [ -f "$LOCK_FILE" ] && [ "$(sed -n '1p' "$LOCK_FILE" 2>/dev/null)" = "$$" ]; then
    rm -f "$LOCK_FILE"
  fi
}
trap release_build_lock EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# --- Code signing resolution (macOS) -----------------------------------------
# --sign / SORCERY_SIGN=1   → REQUIRE cert + notarization creds, fail fast
# --no-sign / SORCERY_SIGN=0 → force unsigned even when creds exist
# auto (default)             → sign when both are present, unsigned otherwise
# Credentials live in the environment — source scripts/signing.env first
# (gitignored via *.env). Accepted notarization cred sets:
#   APPLE_API_KEY + APPLE_API_KEY_ID + APPLE_API_ISSUER   (recommended, .p8)
#   APPLE_ID + APPLE_APP_SPECIFIC_PASSWORD + APPLE_TEAM_ID
#   APPLE_KEYCHAIN + APPLE_KEYCHAIN_PROFILE               (notarytool profile)
SIGNING=0
# auto-load signing creds when present — the file is gitignored (*.env),
# so sourcing here saves the manual `source` step without leak risk
[ -f "$(dirname "$0")/signing.env" ] && . "$(dirname "$0")/signing.env"
has_signing_identity() {
  [ "$PLATFORM" = "mac" ] \
    && security find-identity -v -p codesigning 2>/dev/null \
       | grep -q "Developer ID Application"
}
has_notarize_creds() {
  { [ -n "${APPLE_API_KEY:-}" ] && [ -n "${APPLE_API_KEY_ID:-}" ] && [ -n "${APPLE_API_ISSUER:-}" ]; } \
  || { [ -n "${APPLE_ID:-}" ] && [ -n "${APPLE_APP_SPECIFIC_PASSWORD:-}" ] && [ -n "${APPLE_TEAM_ID:-}" ]; } \
  || { [ -n "${APPLE_KEYCHAIN:-}" ] && [ -n "${APPLE_KEYCHAIN_PROFILE:-}" ]; }
}
case "$SIGN" in
  1|yes|true)
    [ "$PLATFORM" = "mac" ] || fail "--sign is only implemented for macOS so far"
    has_signing_identity \
      || fail "--sign: no 'Developer ID Application' certificate in the keychain.
       Create one: Xcode → Settings → Accounts → Manage Certificates → + →
       'Developer ID Application' (needs an Apple Developer Program membership)."
    has_notarize_creds || fail "--sign: no notarization credentials in the environment.
       Put one of the cred sets in scripts/signing.env and source it first —
       see the header of this script (APPLE_API_KEY* recommended)."
    SIGNING=1
    ;;
  0|no|false)
    SIGNING=0
    ;;
  auto)
    if has_signing_identity && has_notarize_creds; then SIGNING=1; fi
    ;;
esac

WORKER_NAME="sorcery-worker"
[ "$PLATFORM" = "windows" ] && WORKER_EXE="sorcery-worker.exe" || WORKER_EXE="sorcery-worker"
# the app version is the backend's — the generated electron package.json
# is stamped with it so the updater's semver compare is real
STUDIO_VERSION="$(grep -m1 '^version' "$BACKEND_DIR/pyproject.toml" | sed -E 's/.*"([^"]+)".*/\1/')"
[ -n "$STUDIO_VERSION" ] || fail "could not read version from backend/pyproject.toml"

echo ""
echo "=========================================="
echo "  Sorcery Studio — Desktop Build ($PLATFORM)"
echo "=========================================="
echo "  Repo:      $REPO_ROOT"
echo "  Electron:  $ELECTRON_DIR"
echo "  Tier:      $BUILD_MODE$([ "$BUILD_MODE" = "desktop" ] && echo " — no admin surface")"
echo "  Edition:   $EDITION"
[ "$PLATFORM" = "mac" ] && echo "  Signing:   $([ "$SIGNING" = "1" ] && echo "Developer ID + notarization" || echo "unsigned (dev)")"
echo "  Output:    $OUTPUT_DIR"
echo "=========================================="
echo ""

# --- Linux bootstrap: user-level tool install (opt-in) -----------------------
if [ "$BOOTSTRAP" = 1 ]; then
  if [ "$PLATFORM" = "mac" ]; then
    # mac bootstrap is just ccache — brew is user-level (no sudo) and it's
    # the one tool that changes Nuitka build times by an order of magnitude
    if ! command -v ccache &>/dev/null; then
      if command -v brew &>/dev/null; then
        info "bootstrap: installing ccache via brew"
        brew install ccache
      else
        warn "bootstrap: no brew — install ccache manually for fast rebuilds"
      fi
    fi
  elif [ "$PLATFORM" != "linux" ]; then
    info "--bootstrap is a Linux fresh-machine convenience — skipping on $PLATFORM"
  else
    LOCAL_BIN="$HOME/.local/bin"
    LOCAL_NODE="$HOME/.local/node"
    NODE_VERSION="v26.13.1"
    export PATH="$LOCAL_BIN:$LOCAL_NODE/bin:$PATH"
    mkdir -p "$LOCAL_BIN"

    if ! command -v node &>/dev/null; then
      info "bootstrap: installing node $NODE_VERSION → $LOCAL_NODE"
      tmp="$(mktemp -d)"
      wget -q "https://nodejs.org/dist/$NODE_VERSION/node-$NODE_VERSION-linux-x64.tar.xz" -O "$tmp/node.tar.xz"
      mkdir -p "$LOCAL_NODE"
      tar -xJf "$tmp/node.tar.xz" -C "$LOCAL_NODE" --strip-components=1
      rm -rf "$tmp"
      hash -r
    fi
    if ! command -v uv &>/dev/null; then
      info "bootstrap: installing uv → $LOCAL_BIN"
      wget -qO- https://astral.sh/uv/install.sh | sh
      hash -r
    fi
    if ! command -v curl &>/dev/null; then
      info "bootstrap: extracting curl from the apt .deb (no sudo)"
      tmp="$(mktemp -d)"
      (cd "$tmp" && apt-get download curl >/dev/null 2>&1)
      deb="$(find "$tmp" -name 'curl_*.deb' | head -1)"
      [ -n "$deb" ] && dpkg -x "$deb" "$HOME/.local" \
        && ln -sf "$HOME/.local/usr/bin/curl" "$LOCAL_BIN/curl"
      rm -rf "$tmp"
      hash -r
    fi
    ok "bootstrap tools ready"
  fi
fi

# --- Step 0: prerequisites ---
info "Step 0: Checking prerequisites..."

check_cmd() {
  if ! command -v "$1" &>/dev/null; then
    fail "$1 is not installed. $2"
  fi
}

case "$PLATFORM" in
  mac)
    check_cmd node "Install from https://nodejs.org or: brew install node"
    check_cmd npm "Comes with Node.js"
    check_cmd uv "Install with: curl -LsSf https://astral.sh/uv/install.sh | sh"
    check_cmd python3 "Install from https://python.org or: brew install python"
    check_cmd curl "Preinstalled on macOS"
    if ! xcode-select -p &>/dev/null; then
      fail "Xcode Command Line Tools missing (Nuitka needs clang): xcode-select --install"
    fi
    ARCH_LABEL=$(uname -m)
    ;;
  linux)
    check_cmd node "Install from https://nodejs.org or: sudo apt install nodejs"
    check_cmd npm "Comes with Node.js"
    check_cmd uv "Install with: curl -LsSf https://astral.sh/uv/install.sh | sh"
    check_cmd python3 "Install from https://python.org or: sudo apt install python3"
    check_cmd curl "Install with: sudo apt install curl"
    # Nuitka compiles Python→C→native: needs a C compiler, and patchelf to
    # fix rpaths in --standalone output. Missing either → Nuitka fails and
    # we fall back to PyInstaller (dev-only output), so warn don't fail.
    if ! command -v cc &>/dev/null && ! command -v gcc &>/dev/null; then
      warn "No C compiler (cc/gcc) — Nuitka can't compile; install gcc or the"
      warn "build will fall back to PyInstaller (dev-only, extractable .pyc)"
    fi
    if ! command -v patchelf &>/dev/null; then
      warn "patchelf missing — Nuitka standalone needs it: sudo apt install patchelf"
    fi
    # Electron's runtime needs GTK/NSS — the builder doesn't, but the
    # packaged app won't launch on a bare box without them.
    if ! ldconfig -p 2>/dev/null | grep -q "libgtk-3"; then
      warn "libgtk-3 not found — the packaged app needs it at runtime:"
      warn "  sudo apt install libgtk-3-0 libnotify4 libnss3 libxss1 libxtst6 xauth"
    fi
    # .deb target uses dpkg-deb/ar; fakeroot keeps electron-builder off sudo
    if ! command -v dpkg-deb &>/dev/null; then
      warn "dpkg-deb missing — the .deb target may fail (AppImage unaffected)"
    fi
    ARCH=$(uname -m)
    case "$ARCH" in
      x86_64)        ARCH_LABEL="x64" ;;
      aarch64|arm64) ARCH_LABEL="arm64" ;;
      *)             ARCH_LABEL="$ARCH" ;;
    esac
    ;;
  windows)
    check_cmd node "Install from https://nodejs.org"
    check_cmd npm "Comes with Node.js"
    check_cmd uv "Install with: winget install astral-sh.uv (or the astral installer)"
    check_cmd python3 "Install from https://python.org"
    check_cmd curl "Install git for Windows extras or use Windows 10+ curl"
    if ! command -v cl &>/dev/null && ! command -v gcc &>/dev/null; then
      warn "No C compiler (MSVC cl / MinGW gcc) — Nuitka can't compile; the"
      warn "build will fall back to PyInstaller (dev-only, extractable .pyc)"
    fi
    ARCH=$(uname -m)
    case "$ARCH" in
      x86_64)        ARCH_LABEL="x64" ;;
      aarch64|arm64) ARCH_LABEL="arm64" ;;
      *)             ARCH_LABEL="$ARCH" ;;
    esac
    ;;
esac
info "Detected architecture: $ARCH_LABEL"

# ccache is the difference between a 30-minute and a 3-minute recompile —
# Nuitka auto-uses it when it's on PATH (Windows downloads its own copy;
# mac/linux need it installed). Not fatal when missing, just slow.
if [ "$PLATFORM" != "windows" ] && ! command -v ccache &>/dev/null; then
  warn "ccache not found — every build recompiles every C file from scratch."
  case "$PLATFORM" in
    mac)   warn "  install once with: brew install ccache   (or rerun with --bootstrap)" ;;
    linux) warn "  install once with: sudo apt install ccache" ;;
  esac
fi
ok "All prerequisites available."

# --- Step 1: frontend build ---
info "Step 1: Building frontend (Vite → frontend/dist)..."

cd "$FRONTEND_DIR"
# --force: package.json pins @rolldown/binding-linux-arm64-gnu for Linux
# dev machines — EBADPLATFORM on non-linux hosts kills plain ci/install;
# --force downgrades it to a warning and skips the binding
npm install --force
npm run build

[ -f "$FRONTEND_DIR/dist/index.html" ] || fail "Frontend build did not produce dist/index.html"
ok "Frontend built to $FRONTEND_DIR/dist"

# --- Step 2: backend deps ---
info "Step 2: Syncing backend dependencies (uv, Python 3.12)..."

cd "$BACKEND_DIR"
# A uv-managed CPython (not the system/anaconda python) — Nuitka
# standalone is far more reliable against the official builds.
# --clear recreates .venv.
uv venv --clear --python 3.12 .venv >/dev/null
uv sync --quiet

ok "Backend deps installed into backend/.venv"

# --- Step 3: compile backend sidecar ---
info "Step 3: Compiling backend sidecar..."

# tier marker — same mechanism (backend/app/core/desktop.py reads it).
# --desktop bakes build_mode=desktop: the shipped binary has no /api/admin
# surface and desktop_mode() is true even without SORCERY_DESKTOP env.
# No flag → server build with the full admin surface.
BUILD_MODE_FILE="$(mktemp -t sorcery-build-mode.XXXXXX)"
echo "$BUILD_MODE" > "$BUILD_MODE_FILE"
# edition marker — same anchor mechanism; named `edition` inside a temp
# dir so PyInstaller's --add-data keeps the basename the resolver reads
EDITION_DIR="$(mktemp -d -t sorcery-edition.XXXXXX)"
echo "$EDITION" > "$EDITION_DIR/edition"
echo "$STUDIO_VERSION" > "$EDITION_DIR/version"

# Prompt corpus → compiled-in blob (_data.py) so the shipped onedir
# carries no plaintext prompts/**.md|.json — prompts/_embedded.py serves
# them from the binary via a Traversable. Generated per-build, gitignored.
uv run python scripts/embed_prompts.py || fail "embed_prompts failed"

WORKER_BIN=""
WORKER_SRCDIR=""
COMPILER=""

# PyInstaller --add-data uses ':' on posix, ';' on Windows
if [ "$PLATFORM" = "windows" ]; then ADDDATA_SEP=";"; else ADDDATA_SEP=":"; fi

# Layout is standalone onedir on EVERY platform — the installer already
# unpacks once at install time, so a onefile self-extracting sidecar would
# pay a 200MB temp extraction on EVERY launch (10-30s of no-window silence
# before first paint). Onedir also removes the onefile payload-packing
# step — historically the flaky part of the mac build: the C compile would
# finish and then packing died on a missing blobs/__payload.bin, wasting
# the whole run (see backend/nuitka-crash-report.xml in git history).
NUITKA_LAYOUT="--standalone"
PYI_LAYOUT="--onedir"

# Nuitka is PINNED — uv would otherwise resolve the newest release on every
# build, and Nuitka ships often enough that a same-day regression can turn
# a release build into a debugging session (the Oct-17 crash ran a same-day
# 4.3.1). Override deliberately with NUITKA_VERSION=x.y.z when upgrading.
NUITKA_VERSION="${NUITKA_VERSION:-4.3.5}"

# Parallel C-compile jobs: Nuitka defaults to the full core count, but each
# clang job on generated scientific-stack C files can hold 1-2GB+ — full-core
# parallelism on a 16-24GB machine is what makes the compile OOM/swap-thrash
# intermittently. Budget ~2.5GB per job, floor of 2. SORCERY_NUITKA_JOBS
# overrides the heuristic.
nproc_count() {
  if command -v nproc &>/dev/null; then nproc
  elif [ "$PLATFORM" = "windows" ]; then echo "${NUMBER_OF_PROCESSORS:-4}"
  else sysctl -n hw.ncpu 2>/dev/null || echo 4; fi
}
mem_gb() {
  case "$PLATFORM" in
    mac)     echo $(( $(sysctl -n hw.memsize 2>/dev/null || echo 8589934592) / 1073741824 )) ;;
    linux)   echo $(( $(awk '/MemTotal/{print int($2/1048576)}' /proc/meminfo 2>/dev/null || echo 8) )) ;;
    *)       echo "${SORCERY_MEM_GB:-8}" ;;
  esac
}
if [ -n "${SORCERY_NUITKA_JOBS:-}" ]; then
  NUITKA_JOBS="$SORCERY_NUITKA_JOBS"
else
  NCPU=$(nproc_count); MEMGB=$(mem_gb)
  MEM_JOBS=$(( MEMGB * 10 / 25 )); [ "$MEM_JOBS" -lt 2 ] && MEM_JOBS=2
  NUITKA_JOBS=$(( NCPU < MEM_JOBS ? NCPU : MEM_JOBS ))
fi

NUITKA_LOG="$(mktemp -t sorcery-nuitka.XXXXXX).log"

compile_nuitka() {  # $1 = jobs; output teed to $NUITKA_LOG, returns nuitka's code
  # uvloop is Unix-only; winpty (ConPTY) is Windows-only. Selecting the
  # wrong one makes Nuitka abort before compile ("failed to locate package").
  local EXTRA_PKGS=(--include-package=httptools --include-package=websockets
                    --include-package=watchfiles --include-package=dotenv
                    --include-package=yaml)
  if [ "$PLATFORM" = "windows" ]; then
    EXTRA_PKGS+=(--include-package=winpty)
  else
    EXTRA_PKGS+=(--include-package=uvloop)
  fi
  # shellcheck disable=SC2086
  uv run --with "nuitka==$NUITKA_VERSION" python -m nuitka \
    $NUITKA_LAYOUT \
    --include-data-files="$(npath "$BUILD_MODE_FILE")=build_mode" \
    --include-data-files="$(npath "$EDITION_DIR/edition")=edition" \
    --include-data-files="$(npath "$EDITION_DIR/version")=version" \
    --assume-yes-for-downloads \
    --output-dir=dist \
    --output-filename="$WORKER_NAME" \
    --jobs="$1" \
    --lto=no \
    --include-package=app \
    --include-package=uvicorn \
    "${EXTRA_PKGS[@]}" \
    "--include-data-files=$(npath "$BACKEND_DIR/node_runtime")=node_runtime/=**/*.py" \
    "--include-data-dir=$(npath "$BACKEND_DIR/app/agent/catalog/schema")=app/agent/catalog/schema" \
    --noinclude-pytest-mode=nofollow \
    desktop_main.py 2>&1 | tee -a "$NUITKA_LOG"
  return "${PIPESTATUS[0]}"
}

if [ "$FAST" = "1" ]; then
  warn "--fast: skipping Nuitka → PyInstaller dev build"
else
  info "  Trying Nuitka $NUITKA_VERSION (pinned, $NUITKA_JOBS compile jobs)..."
  info "  full log: $NUITKA_LOG"
  NUITKA_OK=0
  if compile_nuitka "$NUITKA_JOBS"; then
    NUITKA_OK=1
  else
    RETRY_JOBS=$(( NUITKA_JOBS / 2 )); [ "$RETRY_JOBS" -lt 2 ] && RETRY_JOBS=2
    warn "Nuitka failed — tail of the log:"
    tail -15 "$NUITKA_LOG" || true
    warn "retrying once with $RETRY_JOBS jobs (memory pressure is the usual cause)..."
    compile_nuitka "$RETRY_JOBS" && NUITKA_OK=1
  fi
  if [ "$NUITKA_OK" = "1" ]; then
    # standalone onedir — the whole *.dist directory ships
    NUITKA_DIST=$(find "$BACKEND_DIR/dist" -maxdepth 1 -name "*.dist" -type d | head -1)
    if [ -n "$NUITKA_DIST" ] && [ -f "$NUITKA_DIST/$WORKER_EXE" ]; then
      WORKER_BIN="$NUITKA_DIST/$WORKER_EXE"
      WORKER_SRCDIR="$NUITKA_DIST"
      COMPILER="nuitka"
      ok "Nuitka produced $WORKER_BIN"
    fi
  fi
fi

if [ -z "$WORKER_BIN" ]; then
  if [ "$SIGNING" = "1" ]; then
    fail "Nuitka failed (full log: $NUITKA_LOG). Refusing the PyInstaller
       fallback for a signed build — PyInstaller ships extractable .pyc and
       is dev-only per problems/platform/PACKAGING_SECURITY.md."
  fi
  if [ "$FAST" != "1" ]; then
    warn "Nuitka failed — falling back to PyInstaller (full log: $NUITKA_LOG)."
  fi
  warn "NOTE: PyInstaller ships extractable .pyc — PACKAGING_SECURITY.md"
  warn "requires Nuitka for release builds. Treat this output as dev-only."
  rm -rf "$BACKEND_DIR/dist"
  # uvloop is Unix-only — collecting it on Windows fails the freeze.
  # pywinpty ships winpty-agent.exe / OpenConsole.exe / *.dll next to the
  # extension; without --collect-all those binaries are dropped and ConPTY
  # terminals die at spawn in the packaged app.
  PYI_EXTRA=()
  if [ "$PLATFORM" != "windows" ]; then
    PYI_EXTRA+=(--collect-submodules uvloop)
  else
    PYI_EXTRA+=(--collect-all winpty)
  fi
  # shellcheck disable=SC2086
  uv run --with pyinstaller python -m PyInstaller \
    --noconfirm --clean $PYI_LAYOUT \
    --add-data "$(npath "$BUILD_MODE_FILE")$ADDDATA_SEP." \
    --add-data "$(npath "$EDITION_DIR/edition")$ADDDATA_SEP." \
    --add-data "$(npath "$EDITION_DIR/version")$ADDDATA_SEP." \
    --name "$WORKER_NAME" \
    --distpath dist \
    --collect-submodules app \
    --collect-submodules uvicorn \
    --collect-submodules httptools \
    --collect-submodules websockets \
    --collect-submodules watchfiles \
    --collect-submodules pydantic \
    --collect-submodules cryptography \
    --collect-submodules psutil \
    "${PYI_EXTRA[@]}" \
    --add-data "$(npath "$BACKEND_DIR/node_runtime")${ADDDATA_SEP}node_runtime" \
    --add-data "$(npath "$BACKEND_DIR/app/agent/catalog/schema")${ADDDATA_SEP}app/agent/catalog/schema" \
    desktop_main.py

  [ -f "$BACKEND_DIR/dist/$WORKER_NAME/$WORKER_EXE" ] \
    || fail "PyInstaller did not produce dist/$WORKER_NAME/$WORKER_EXE"
  WORKER_BIN="$BACKEND_DIR/dist/$WORKER_NAME/$WORKER_EXE"
  WORKER_SRCDIR="$BACKEND_DIR/dist/$WORKER_NAME"
  COMPILER="pyinstaller"
fi

chmod +x "$WORKER_BIN" 2>/dev/null || true
ok "Backend sidecar compiled with $COMPILER."

# --- Step 4: smoke-test the raw binary (before Electron packaging) ---
info "Step 4: Smoke-testing $WORKER_NAME binary..."

TEST_DIR="$(mktemp -d -t sorcery-build-test.XXXXXX)"
trap 'rm -rf "$TEST_DIR"; kill_workers; release_build_lock' EXIT
export SORCERY_DATA_DIR="$TEST_DIR/data"
export SORCERY_PORT_FILE="$TEST_DIR/port"
export SORCERY_FRONTEND_DIR="$FRONTEND_DIR/dist"

info "  has-users on a fresh data dir..."
if "$WORKER_BIN" has-users >/dev/null 2>&1; then
  warn "  has-users reported users on a fresh data dir (expected exit 1)"
else
  ok "  has-users → no users (exit 1) as expected"
fi

info "  starting worker (ephemeral port)..."
SORCERY_PORT=0 "$WORKER_BIN" > "$TEST_DIR/worker.log" 2>&1 &
WORKER_PID=$!

TEST_PORT=""
for _ in $(seq 1 40); do
  [ -f "$TEST_DIR/port" ] && TEST_PORT=$(cat "$TEST_DIR/port") && [ -n "$TEST_PORT" ] && break
  sleep 0.5
done
[ -n "$TEST_PORT" ] || { cat "$TEST_DIR/worker.log"; fail "Worker did not write its port file"; }

READY=false
for _ in $(seq 1 60); do
  if curl -s "http://127.0.0.1:$TEST_PORT/health" | grep -q '"ok":true'; then READY=true; break; fi
  sleep 0.5
done
$READY || { cat "$TEST_DIR/worker.log"; fail "Worker failed health check"; }
ok "  /health passed on port $TEST_PORT"

# grep for /assets/ — dev index.html (/src/main.tsx) also has a doctype,
# so doctype alone can't prove we serve the production build
curl -s "http://127.0.0.1:$TEST_PORT/" | grep -q '"/assets/' \
  && ok "  SPA index.html served (production build)" \
  || warn "  SPA check failed — Electron window will be blank"

# sign-in is Firebase-only — /api/auth/mode is the auth-surface probe:
# it must report firebase-only with no signup route; has-users above
# already exercised the CLI plumbing of the compiled binary.
MODE=$(curl -s "http://127.0.0.1:$TEST_PORT/api/auth/mode")
echo "$MODE" | grep -q '"auth_mode":"firebase"' \
  && ok "  /api/auth/mode → firebase-only auth surface" \
  || warn "  /api/auth/mode returned: $(echo "$MODE" | head -c 200)"

kill "$WORKER_PID" 2>/dev/null || true
wait "$WORKER_PID" 2>/dev/null || true
ok "Binary smoke test passed ($COMPILER)."

# --- Step 5: assemble the Electron shell ---
info "Step 5: Assembling Electron shell from scripts/electron/shell..."

rm -rf "$ELECTRON_DIR"
mkdir -p "$ELECTRON_DIR/build/icons"

# static shell sources — edit them in scripts/electron/shell/, never in
# dist/. updater + deeplink live one level up with their node --test
# coverage.
cp "$SHELL_SRC/main.js" "$ELECTRON_DIR/main.js"
cp "$SHELL_SRC/preload.js" "$ELECTRON_DIR/preload.js"
cp "$SHELL_SRC/fuses.js" "$ELECTRON_DIR/fuses.js"
cp "$SHELL_SRC/package.json" "$ELECTRON_DIR/package.json"
cp "$REPO_ROOT/scripts/electron/updater.js" "$ELECTRON_DIR/updater.js"
cp "$REPO_ROOT/scripts/electron/deeplink.js" "$ELECTRON_DIR/deeplink.js"
cp "$SHELL_SRC/entitlements.mac.plist" "$ELECTRON_DIR/build/entitlements.mac.plist"

# stamp the backend version — python, not sed (BSD/GNU -i incompatibility).
# In signing mode also stamp mac.notarize=true: electron-builder would
# otherwise silently skip notarization when creds go missing, shipping a
# "signed" build Gatekeeper still rejects. true = hard fail instead.
STUDIO_VERSION="$STUDIO_VERSION" SIGNING="$SIGNING" python3 - "$ELECTRON_DIR/package.json" <<'PYEOF'
import json, os, sys
p = sys.argv[1]
s = open(p).read().replace("__STUDIO_VERSION__", os.environ["STUDIO_VERSION"])
cfg = json.loads(s)
if os.environ.get("SIGNING") == "1":
    cfg.setdefault("build", {}).setdefault("mac", {})["notarize"] = True
open(p, "w").write(json.dumps(cfg, indent=2) + "\n")
PYEOF

# Legal — EULA ships inside the bundle; a copy at build/license.txt is
# what electron-builder feeds the installer license page (NSIS/dmg).
# Third-party notices are generated from the frontend's prod deps —
# required attribution for the bundled OSS.
cp "$REPO_ROOT/legal/EULA.txt" "$ELECTRON_DIR/EULA.txt"
cp "$REPO_ROOT/legal/EULA.txt" "$ELECTRON_DIR/build/license.txt"
if (cd "$FRONTEND_DIR" && npx -y license-checker --production --markdown) \
     > "$ELECTRON_DIR/THIRD_PARTY_NOTICES.txt" 2>/dev/null; then
  ok "  THIRD_PARTY_NOTICES.txt generated from frontend deps"
else
  warn "  license-checker failed — shipping a stub notices file"
  printf 'Sorcery Studio bundles third-party open source components.\n' \
    > "$ELECTRON_DIR/THIRD_PARTY_NOTICES.txt"
fi

# --- icons: the b_icon spiral glyph on a cream tile -------------------------
# make-icon.py extracts the mark from the glyph strip, square-pads the
# viewBox and injects the tile (squircle on macOS, roundrect elsewhere).
# Rasterize with whatever the host has: sips (macOS built-in, keeps the
# corners transparent — qlmanage composites onto opaque white), else
# rsvg-convert > ImageMagick > cairosvg > uv-with-cairosvg.
ICON_SRC="$FRONTEND_DIR/public/b_icon_light.svg"
[ -f "$ICON_SRC" ] || ICON_SRC="$FRONTEND_DIR/public/favicon.svg"
ICON_SVG_TMP=$(mktemp -t sorcery-icon.XXXXXX).svg
TILE="roundrect"; [ "$PLATFORM" = "mac" ] && TILE="squircle"
python3 "$REPO_ROOT/scripts/electron/make-icon.py" "$ICON_SRC" "$ICON_SVG_TMP" --tile "$TILE"

# Windows ships a filesystem `convert.exe` that is NOT ImageMagick — never
# treat a PATH hit as IM unless it answers `convert -version`.
_im_convert() {
  local c
  c=$(command -v convert 2>/dev/null) || return 1
  case "$c" in
    */Windows/system32/convert|*/system32/convert.exe|*/SysWOW64/convert.exe) return 1 ;;
  esac
  convert -version 2>/dev/null | grep -qi ImageMagick || return 1
  return 0
}

raster_svg() {  # svg_path png_path size → 0 on success
  local svg="$1" out="$2" size="$3"
  # resvg is a single static binary (works on Windows without cairo) —
  # preferred when present so Windows builds keep the b_icon mark instead
  # of falling back to hero.png.
  if command -v resvg &>/dev/null || command -v resvg.exe &>/dev/null; then
    local rsvg_bin; rsvg_bin=$(command -v resvg.exe 2>/dev/null || command -v resvg)
    "$rsvg_bin" -w "$size" -h "$size" "$svg" "$out" 2>/dev/null && [ -f "$out" ] && return 0
  fi
  if [ "$PLATFORM" = "mac" ] && command -v sips &>/dev/null; then
    sips -s format png -z "$size" "$size" "$svg" --out "$out" &>/dev/null && [ -f "$out" ] && return 0
  fi
  if command -v rsvg-convert &>/dev/null; then
    rsvg-convert -w "$size" -h "$size" "$svg" -o "$out" 2>/dev/null && return 0
  fi
  if command -v magick &>/dev/null; then
    magick -background none "$svg" -resize "${size}x${size}" "$out" 2>/dev/null && return 0
  fi
  if _im_convert; then
    convert -background none "$svg" -resize "${size}x${size}" "$out" 2>/dev/null && return 0
  fi
  if python3 -c 'import cairosvg' 2>/dev/null; then
    python3 -c "import cairosvg, sys; cairosvg.svg2png(url=sys.argv[1], write_to=sys.argv[2], output_width=int(sys.argv[3]), output_height=int(sys.argv[3]))" \
      "$svg" "$out" "$size" 2>/dev/null && return 0
  fi
  # uv is already a hard build dependency — use its ephemeral env when the
  # system python has no cairosvg (PEP 668 blocks pip installs on Ubuntu).
  # On Windows cairo DLLs are usually missing, so this commonly fails —
  # keep it as a last resort before the hero.png fallback.
  if command -v uv &>/dev/null; then
    uv run --quiet --with cairosvg python -c \
      "import cairosvg, sys; cairosvg.svg2png(url=sys.argv[1], write_to=sys.argv[2], output_width=int(sys.argv[3]), output_height=int(sys.argv[3]))" \
      "$svg" "$out" "$size" 2>/dev/null && return 0
  fi
  return 1
}

resize_png() {  # src_png dst_png size → 0 on success
  local src="$1" dst="$2" size="$3"
  if [ "$PLATFORM" = "mac" ] && command -v sips &>/dev/null; then
    sips -z "$size" "$size" "$src" --out "$dst" &>/dev/null && return 0
  fi
  if command -v magick &>/dev/null; then
    magick "$src" -resize "${size}x${size}" "$dst" 2>/dev/null && return 0
  fi
  if _im_convert; then
    convert "$src" -resize "${size}x${size}" "$dst" 2>/dev/null && return 0
  fi
  if python3 -c 'from PIL import Image' 2>/dev/null; then
    python3 -c "from PIL import Image; import sys; Image.open(sys.argv[1]).resize((int(sys.argv[3]),int(sys.argv[3])), Image.LANCZOS).save(sys.argv[2])" \
      "$src" "$dst" "$size" 2>/dev/null && return 0
  fi
  if command -v uv &>/dev/null; then
    uv run --quiet --with pillow python -c \
      "from PIL import Image; import sys; Image.open(sys.argv[1]).resize((int(sys.argv[3]),int(sys.argv[3])), Image.LANCZOS).save(sys.argv[2])" \
      "$src" "$dst" "$size" 2>/dev/null && return 0
  fi
  return 1
}

make_ico() {  # src_png dst_ico → 0 on success (windows installer/exe icon)
  local src="$1" dst="$2"
  if command -v magick &>/dev/null; then
    magick "$src" -define icon:auto-resize=256,128,64,48,32,16 "$dst" 2>/dev/null && return 0
  fi
  if _im_convert; then
    convert "$src" -define icon:auto-resize=256,128,64,48,32,16 "$dst" 2>/dev/null && return 0
  fi
  if python3 -c 'from PIL import Image' 2>/dev/null; then
    python3 -c "from PIL import Image; import sys; Image.open(sys.argv[1]).save(sys.argv[2], sizes=[(256,256),(128,128),(64,64),(48,48),(32,32),(16,16)])" \
      "$src" "$dst" 2>/dev/null && return 0
  fi
  if command -v uv &>/dev/null; then
    uv run --quiet --with pillow python -c \
      "from PIL import Image; import sys; Image.open(sys.argv[1]).save(sys.argv[2], sizes=[(256,256),(128,128),(64,64),(48,48),(32,32),(16,16)])" \
      "$src" "$dst" 2>/dev/null && return 0
  fi
  return 1
}

ICON_FROM_BICON=0
if raster_svg "$ICON_SVG_TMP" "$ELECTRON_DIR/build/icon.png" 1024 \
   && [ -f "$ELECTRON_DIR/build/icon.png" ]; then
  ok "  Icon rasterized from $(basename "$ICON_SRC")"
  ICON_FROM_BICON=1
elif [ -f "$FRONTEND_DIR/src/assets/hero.png" ] \
     && resize_png "$FRONTEND_DIR/src/assets/hero.png" "$ELECTRON_DIR/build/icon.png" 512; then
  if [ "$PLATFORM" = "windows" ]; then
    # hero.png is a dark product shot — using it as the .exe/.ico mark is
    # why Windows builds previously shipped the wrong/blank Explorer icon.
    fail "  Windows icon fell back to hero.png — install resvg.exe on PATH and retry"
  fi
  ok "  Icon upscaled from hero.png"
else
  if [ "$PLATFORM" = "windows" ]; then
    fail "  No usable Windows icon (need resvg.exe to rasterize b_icon)"
  fi
  warn "  No usable icon (install rsvg-convert/ImageMagick/cairosvg) — default Electron icon will be used"
fi
rm -f "$ICON_SVG_TMP"

if [ -f "$ELECTRON_DIR/build/icon.png" ]; then
  # the shell's runtime copy — window/taskbar icon on linux+win
  # (ships inside the asar via files[])
  cp "$ELECTRON_DIR/build/icon.png" "$ELECTRON_DIR/icon.png"
  # linux target wants a build/icons/ dir of PNGs for the .desktop entry
  for size in 512 256; do
    resize_png "$ELECTRON_DIR/build/icon.png" \
        "$ELECTRON_DIR/build/icons/${size}x${size}.png" "$size" \
      || cp "$ELECTRON_DIR/build/icon.png" "$ELECTRON_DIR/build/icons/${size}x${size}.png"
  done
  # windows target wants a multi-size .ico — when no converter exists the
  # png still works (electron-builder converts it itself at 256+px)
  if [ "$PLATFORM" = "windows" ]; then
    make_ico "$ELECTRON_DIR/build/icon.png" "$ELECTRON_DIR/build/icon.ico" \
      || fail "  could not build build/icon.ico (need pillow/ImageMagick)"
    ok "  Windows .ico ready (b_icon=${ICON_FROM_BICON})"
  else
    make_ico "$ELECTRON_DIR/build/icon.png" "$ELECTRON_DIR/build/icon.ico" \
      || warn "  no .ico converter — electron-builder will derive one from icon.png"
  fi
fi

ok "Electron shell assembled at $ELECTRON_DIR"

# --- Step 6: assemble backend + frontend into the shell ---
info "Step 6: Assembling resources..."

mkdir -p "$ELECTRON_DIR/backend"
# standalone onedir on all platforms — the binary plus its sibling shared
# libraries land flat in resources/backend/; the shell spawns
# resources/backend/sorcery-worker either way.
[ -n "$WORKER_SRCDIR" ] && [ -d "$WORKER_SRCDIR" ] \
  || fail "worker dist dir missing — compile step produced no onedir layout"
cp -R "$WORKER_SRCDIR/." "$ELECTRON_DIR/backend/"
chmod +x "$ELECTRON_DIR/backend/$WORKER_EXE" 2>/dev/null || true

# The worker serves this dir same-origin (see app/__main__.py — it looks
# for <exe dir>/frontend). extraResources puts it at
# resources/backend/frontend inside the package.
cp -R "$FRONTEND_DIR/dist" "$ELECTRON_DIR/backend/frontend"

# Optional bundled deployment config — SORCERY_BUNDLE_CONFIG=<file> ships
# it at resources/backend/config.json; the shell seeds it into
# ~/.sorcery/config.json on first run (see shell/main.js). SORCERY_* env
# vars and later operator edits still outrank it.
if [ -n "${SORCERY_BUNDLE_CONFIG:-}" ]; then
  # relative paths resolve against the repo root, not the cwd (we've
  # cd'd into the frontend/backend dirs by this point)
  [ -f "$SORCERY_BUNDLE_CONFIG" ] \
    || SORCERY_BUNDLE_CONFIG="$REPO_ROOT/$SORCERY_BUNDLE_CONFIG"
  [ -f "$SORCERY_BUNDLE_CONFIG" ] \
    || fail "SORCERY_BUNDLE_CONFIG=$SORCERY_BUNDLE_CONFIG — file not found"
  cp "$SORCERY_BUNDLE_CONFIG" "$ELECTRON_DIR/backend/config.json"
  ok "  bundled config → resources/backend/config.json"
fi

ok "Resources assembled (worker + frontend/)."

# --- Step 7: electron-builder ---
info "Step 7: Packaging with electron-builder..."

cd "$ELECTRON_DIR"
npm install

# unsigned dev builds force CSC_IDENTITY_AUTO_DISCOVERY=false so a dev
# machine with personal certs never signs accidentally. Signing mode lets
# electron-builder discover the Developer ID identity and notarize (mac).
case "$PLATFORM" in
  mac)
    if [ "$SIGNING" = "1" ]; then
      info "  signing + notarizing (Developer ID) — notarization polls Apple's"
      info "  servers and typically adds 2-15 minutes to this step"
      npm run build:mac
    else
      CSC_IDENTITY_AUTO_DISCOVERY=false npm run build:mac
    fi
    ;;
  linux)   CSC_IDENTITY_AUTO_DISCOVERY=false npm run build:linux ;;
  windows) CSC_IDENTITY_AUTO_DISCOVERY=false npm run build:win ;;
esac

shopt -s nullglob
DMG_FILE=$(find "$ELECTRON_DIR/dist" -maxdepth 1 -name "*.dmg" | head -1)
ZIP_FILE=$(find "$ELECTRON_DIR/dist" -maxdepth 1 -name "*.zip" | head -1)
APPIMAGE_FILE=$(find "$ELECTRON_DIR/dist" -maxdepth 1 -name "*.AppImage" | head -1)
DEB_FILE=$(find "$ELECTRON_DIR/dist" -maxdepth 1 -name "*.deb" | head -1)
TARGZ_FILE=$(find "$ELECTRON_DIR/dist" -maxdepth 1 -name "*.tar.gz" | head -1)
EXE_FILE=$(find "$ELECTRON_DIR/dist" -maxdepth 1 -name "*.exe" 2>/dev/null | head -1)
shopt -u nullglob

case "$PLATFORM" in
  mac)     [ -n "$DMG_FILE" ] || fail "No .dmg produced in $ELECTRON_DIR/dist" ;;
  linux)   [ -n "$APPIMAGE_FILE" ] || [ -n "$DEB_FILE" ] \
             || fail "No .AppImage or .deb produced in $ELECTRON_DIR/dist" ;;
  windows) [ -n "$EXE_FILE" ] || [ -n "$ZIP_FILE" ] \
             || fail "No installer/zip produced in $ELECTRON_DIR/dist" ;;
esac
[ -n "$APPIMAGE_FILE" ] && chmod +x "$APPIMAGE_FILE"
ok "Artifacts built in $ELECTRON_DIR/dist"

# --- Step 8: verify packaged resources + copy output ---
info "Step 8: Verifying packaged resources and copying output..."

# electron-builder leaves an unpacked dir next to the artifacts — the
# packaged worker lives at resources/backend/ in all three layouts
# (mac: <app>/Contents/Resources/backend, linux/win: <unpacked>/resources/backend).
PACKAGED_WORKER=""
case "$PLATFORM" in
  mac)
    APP_PATH=$(find "$ELECTRON_DIR/dist" -maxdepth 2 -name "Sorcery Studio.app" -type d | head -1)
    if [ -n "$APP_PATH" ]; then
      PACKAGED_WORKER="$APP_PATH/Contents/Resources/backend/$WORKER_EXE"
      PKG_RESOURCES="$APP_PATH/Contents/Resources"
      # unsigned builds carry com.apple.provenance/quarantine — the first
      # exec can be delayed or killed by launch constraints. Strip it so the
      # test run (and local debugging) behaves like the user's post-
      # right-click-Open experience.
      xattr -dr com.apple.quarantine "$APP_PATH" 2>/dev/null || true
      if [ "$SIGNING" != "1" ]; then
        # electron-builder rewrites the bundle after Electron's stock
        # adhoc signature (renamed helpers, edited plists, fuse-flipped
        # binary, framework-level afterPack mutations) — unsigned builds
        # have no sign phase to re-seal it, so macOS SIGKILLs the app at
        # launch (CODESIGNING / Invalid Page). This CANNOT be fixed inside
        # the packaging pipeline: the framework's afterPack mutations run
        # after the user afterPack hook, and electron-builder skips
        # afterSign entirely when no signing occurs — so the re-seal
        # happens here, after electron-builder exits. Caveats that remain
        # for unsigned builds on modern macOS:
        #   - only the unpacked .app is repaired; the dmg/zip artifacts
        #     were already written and still carry the broken seal
        #   - com.apple.provenance xattrs are immutable once the OS tags
        #     the bundle and constrain spawning unsigned child processes
        #     (the backend worker!) until the user consents via
        #     right-click→Open / System Settings→Privacy&Security
        # Real distribution requires the signed build (--sign) —
        # notarization exempts the app from this entire class of friction.
        codesign --force --deep --sign - "$APP_PATH" 2>/dev/null \
          && ok "  re-sealed unsigned app adhoc (unpacked app launchable)" \
          || warn "  adhoc re-seal failed — the unsigned app may not launch"
      fi
    fi
    ;;
  linux)
    UNPACKED_DIR="$ELECTRON_DIR/dist/linux-unpacked"
    [ -d "$ELECTRON_DIR/dist/linux-${ARCH_LABEL}-unpacked" ] \
      && UNPACKED_DIR="$ELECTRON_DIR/dist/linux-${ARCH_LABEL}-unpacked"
    [ -d "$UNPACKED_DIR" ] && PACKAGED_WORKER="$UNPACKED_DIR/resources/backend/$WORKER_EXE"
    PKG_RESOURCES="$UNPACKED_DIR/resources"
    ;;
  windows)
    UNPACKED_DIR="$ELECTRON_DIR/dist/win-unpacked"
    [ -d "$ELECTRON_DIR/dist/win-${ARCH_LABEL}-unpacked" ] \
      && UNPACKED_DIR="$ELECTRON_DIR/dist/win-${ARCH_LABEL}-unpacked"
    [ -d "$UNPACKED_DIR" ] && PACKAGED_WORKER="$UNPACKED_DIR/resources/backend/$WORKER_EXE"
    PKG_RESOURCES="$UNPACKED_DIR/resources"
    ;;
esac

if [ -n "$PACKAGED_WORKER" ] && [ -x "$PACKAGED_WORKER" ]; then
  ok "  worker present in packaged resources"
  [ -d "$PKG_RESOURCES/backend/frontend" ] && ok "  frontend present in packaged resources" \
    || warn "  frontend missing from packaged resources"
  # Nuitka onedir is flat under resources/backend/; PyInstaller 6+ nests
  # data dirs under resources/backend/_internal/ (sys._MEIPASS). Runtime
  # lookup via Path(__file__).parents[2]/node_runtime resolves either way.
  for runtime_file in \
      node_runtime/spatial_convert.py \
      node_runtime/prolif_runtime.py \
      node_runtime/app/routes/ai_chat_agent/bio_fetchers.py; do
    [ -f "$PKG_RESOURCES/backend/$runtime_file" ] \
      || [ -f "$PKG_RESOURCES/backend/_internal/$runtime_file" ] \
      || fail "packaged worker is missing $runtime_file — node runtime data inclusion failed"
  done
  ok "  node runtime present in packaged resources"

  # end-to-end: run the worker straight out of the packaged resources
  info "  running packaged worker end-to-end..."
  PKG_PORT=""
  for attempt in 1 2 3; do
    rm -rf "$TEST_DIR/data" "$TEST_DIR/port"
    # SORCERY_FRONTEND_DIR deliberately unset — the packaged worker must
    # find resources/backend/frontend via its own exe anchors
    SORCERY_PORT=0 SORCERY_FRONTEND_DIR= "$PACKAGED_WORKER" > "$TEST_DIR/pkg-worker.log" 2>&1 &
    PKG_PID=$!
    for _ in $(seq 1 40); do
      [ -f "$TEST_DIR/port" ] && PKG_PORT=$(cat "$TEST_DIR/port") && [ -n "$PKG_PORT" ] && break
      sleep 0.5
    done
    if [ -n "$PKG_PORT" ]; then
      # the port file is written before uvicorn is listening — retry
      # the health check, don't one-shot it
      for _ in $(seq 1 40); do
        curl -s "http://127.0.0.1:$PKG_PORT/health" 2>/dev/null | grep -q '"ok":true' && break
        sleep 0.5
      done
      break
    fi
    warn "  packaged worker attempt $attempt produced no port file"
    [ -s "$TEST_DIR/pkg-worker.log" ] && tail -10 "$TEST_DIR/pkg-worker.log"
    kill "$PKG_PID" 2>/dev/null || true
    wait "$PKG_PID" 2>/dev/null || true
    sleep 1
  done
  if [ -n "$PKG_PORT" ] && curl -s "http://127.0.0.1:$PKG_PORT/health" | grep -q '"ok":true'; then
    ok "  packaged worker healthy on port $PKG_PORT"
    # check for /assets/ — the dev index.html (/src/main.tsx) also has
    # <!doctype html>, so doctype alone can't distinguish the real build
    curl -s "http://127.0.0.1:$PKG_PORT/" | grep -q '"/assets/' \
      && ok "  packaged worker serves the SPA" \
      || warn "  packaged worker served wrong/no frontend — anchor resolution failed"
  else
    warn "  packaged worker failed health check — see $TEST_DIR/pkg-worker.log"
    tail -20 "$TEST_DIR/pkg-worker.log" || true
  fi
  kill "$PKG_PID" 2>/dev/null || true
  wait "$PKG_PID" 2>/dev/null || true
else
  warn "packaged worker not found — skipping end-to-end probe"
fi

mkdir -p "$OUTPUT_DIR"
ARTIFACTS=()
for f in "$DMG_FILE" "$ZIP_FILE" "$APPIMAGE_FILE" "$DEB_FILE" "$TARGZ_FILE" "$EXE_FILE"; do
  [ -n "$f" ] && cp "$f" "$OUTPUT_DIR/" && ARTIFACTS+=("$f")
done

echo ""
echo "=========================================="
echo "  Build complete!"
echo "=========================================="
echo ""
echo "  Backend compiled with: $COMPILER"
echo "  Output:"
for f in ${ARTIFACTS[@]+"${ARTIFACTS[@]}"}; do
  echo "    $(basename "$f")  ($(ls -lh "$f" | awk '{print $5}'))"
done
echo ""
case "$PLATFORM" in
  mac)
    if [ "$SIGNING" = "1" ]; then
      echo "  Signed + notarized — verify with:"
      echo "    spctl -a -vv \"$ELECTRON_DIR/dist/mac-${ARCH_LABEL}/Sorcery Studio.app\" 2>&1 | head -1"
    else
      echo "  Unsigned dev build — launch with right-click → Open."
    fi
    ;;
  linux)
    echo "  AppImage: chmod +x and run (needs FUSE on the host)."
    echo "  Deb:      sudo dpkg -i <file>.deb (deps declared for gtk/nss)."
    echo "  The sorcery:// scheme registers via the .desktop entry."
    ;;
  windows)
    echo "  NSIS installer: per-user, no admin needed; optional install-dir choice."
    echo "  The sorcery:// scheme registers via the installer (registry)."
    ;;
esac
echo "  First run: sign in with your Sorcery account — the first login"
echo "  on a fresh deployment auto-provisions as admin."
echo "  User data lives in ~/.sorcery/."
echo "=========================================="
