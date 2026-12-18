/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Sorcery Studio desktop updater — the auto-update route counterpart
 * to sorcery-labs functions/releases.ts.
 *
 * Flow (mirrors electron-updater semantics, without the signing
 * requirement of Squirrel):
 *   check()    POST {data:{platform}} → <feed>/getLatestRelease
 *              → {update:{version,notes,url,sha512,name,size}} | null
 *   download() stream the asset to <userData>/updates/, verify sha512
 *   install()  .AppImage → chmod+exec the new binary & quit (true
 *              restart-to-update); a packaged darwin .zip → Squirrel-
 *              style in-place .app swap + relaunch (true one-click);
 *              .dmg/.exe/.msi/etc → shell.openPath the installer & quit
 *              so the OS installer takes over
 *
 * The whole module is dependency-injected (deps in init()) so
 * scripts/electron/updater.test.js can run it under `node --test`
 * without Electron — main.js wires the real app/shell/ipcMain in.
 */
'use strict';

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { spawn } = require('child_process');

const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6h, like most app updaters

const PLATFORM_MAP = { darwin: 'mac', win32: 'windows', linux: 'linux' };

function parseSemver(v) {
  const m = String(v).trim().replace(/^v/, '').match(
    /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/
  );
  if (!m) return null;
  return {
    major: +m[1], minor: +m[2], patch: +m[3],
    pre: m[4] ? m[4].split('.') : null,
  };
}

/* semver compare: -1/0/1. A release beats a prerelease of the same
 * x.y.z (0.2.0 > 0.2.0-beta.1); numeric identifiers compare
 * numerically, alphanumeric lexically (semver spec §11). */
function cmpSemver(a, b) {
  const pa = parseSemver(a), pb = parseSemver(b);
  if (!pa || !pb) return String(a).localeCompare(String(b));
  for (const k of ['major', 'minor', 'patch'])
    if (pa[k] !== pb[k]) return pa[k] < pb[k] ? -1 : 1;
  if (pa.pre === pb.pre) return 0;
  if (pa.pre === null) return 1;
  if (pb.pre === null) return -1;
  for (let i = 0; i < Math.max(pa.pre.length, pb.pre.length); i++) {
    const x = pa.pre[i], y = pb.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const nx = Number(x), ny = Number(y);
    const num = !Number.isNaN(nx) && !Number.isNaN(ny);
    if (num ? nx !== ny : x !== y)
      return num ? (nx < ny ? -1 : 1) : x < y ? -1 : 1;
  }
  return 0;
}

const sha512File = (file) =>
  new Promise((resolve, reject) => {
    const h = crypto.createHash('sha512');
    fs.createReadStream(file)
      .on('data', (d) => h.update(d))
      .on('end', () => resolve(h.digest('hex')))
      .on('error', reject);
  });

/* Which install strategy a downloaded artifact gets. AppImages are
 * self-contained — swap & relaunch. Everything else hands the user the
 * OS-level installer (openPath) and quits so the install can proceed. */
const INSTALL_MODE = {
  dmg: 'open', pkg: 'open', zip: 'open',
  exe: 'open', msi: 'open', nsi: 'open',
  appimage: 'relaunch', deb: 'open', rpm: 'open',
};

function installModeFor(fileName) {
  const ext = fileName.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? '';
  return INSTALL_MODE[ext] ?? 'open';
}

/* Awaited child process (ditto during the .app swap) — non-zero exits
 * reject with the stderr tail so install failures surface on the
 * banner instead of dying silently in the main log. */
const defaultExec = (cmd, args) => new Promise((resolve, reject) => {
  const p = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  p.stderr.on('data', (d) => { err += d; });
  p.on('error', reject);
  p.on('close', (c) =>
    c === 0 ? resolve() : reject(new Error(`${cmd} exited ${c}: ${err.slice(-300)}`)));
});

/* Detached fire-and-forget child — the relaunch watchdog and the
 * AppImage swap both need to outlive this process's quit. */
const defaultSpawnDetached = (cmd, args) =>
  spawn(cmd, args, { detached: true, stdio: 'ignore' }).unref();

function createUpdater(deps) {
  const {
    feedUrl,            // e.g. https://api.sorcery-labs.com
    platform = PLATFORM_MAP[process.platform] ?? 'linux',
    currentVersion,     // app.getVersion()
    updatesDir,         // app.getPath('userData')/updates
    fetchImpl = globalThis.fetch,
    onStatus = () => {},
    log = console,
    /* injectable OS seams — real Electron passes app/shell in via
     * initUpdater; tests substitute fakes. exec is an awaited process
     * run (ditto), spawnDetached a fire-and-forget detached child. */
    app = null,
    shell = null,
    exec = defaultExec,
    spawnDetached = defaultSpawnDetached,
  } = deps;

  const state = {
    status: 'idle',          // idle|checking|available|downloading|downloaded|error
    update: null,            // {version,notes,url,sha512,name,size}
    file: null,              // downloaded path once downloaded
    progress: 0,
    error: null,
  };

  const emit = (patch) => {
    Object.assign(state, patch);
    onStatus({ ...state });
  };

  async function check() {
    emit({ status: 'checking', error: null });
    try {
      const res = await fetchImpl(`${feedUrl}/getLatestRelease`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ data: { platform } }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok)
        throw new Error(
          `update check failed (${res.status})${body?.error?.message ? `: ${body.error.message}` : ''}`
        );
      const update = body?.result?.update ?? null;
      if (update && cmpSemver(update.version, currentVersion) > 0) {
        emit({ status: 'available', update, progress: 0 });
      } else {
        emit({ status: 'idle', update: null });
      }
      return { ...state };
    } catch (e) {
      emit({ status: 'error', error: e.message });
      return { ...state };
    }
  }

  async function download() {
    const u = state.update;
    if (!u?.url) return { ...state };
    emit({ status: 'downloading', progress: 0, error: null });
    try {
      fs.mkdirSync(updatesDir, { recursive: true });
      const dest = path.join(updatesDir, u.name || `sorcery-${u.version}`);
      const res = await fetchImpl(u.url);
      if (!res.ok || !res.body)
        throw new Error(`download failed (${res.status})`);
      const total = Number(res.headers?.get?.('content-length') ?? u.size ?? 0);
      let done = 0;
      const out = fs.createWriteStream(dest);
      for await (const chunk of res.body) {
        out.write(chunk);
        done += chunk.length;
        if (total) emit({ status: 'downloading', progress: Math.min(99, Math.round((done / total) * 100)) });
      }
      await new Promise((r, j) => out.end(() => out.close((e) => (e ? j(e) : r())), j));
      if (!u.sha512) {
        fs.unlinkSync(dest);
        throw new Error('missing sha512 checksum — download discarded');
      }
      const got = await sha512File(dest);
      if (got !== u.sha512) {
        fs.unlinkSync(dest);
        throw new Error('checksum mismatch — download discarded');
      }
      emit({ status: 'downloaded', file: dest, progress: 100 });
      return { ...state };
    } catch (e) {
      emit({ status: 'error', error: e.message });
      return { ...state };
    }
  }

  /* Walk app.getAppPath() up to the running .app bundle —
   * packaged builds nest the entry under Contents/Resources/app.asar. */
  function findAppBundle() {
    let p = app?.getAppPath?.() ?? '';
    while (p && p !== path.dirname(p)) {
      if (p.endsWith('.app')) return p;
      p = path.dirname(p);
    }
    throw new Error('cannot locate the running .app bundle');
  }

  /* Squirrel-style .app swap for the darwin zip target: extract beside
   * the running bundle (same volume → rename is atomic), move the old
   * one aside, drop the new one in, and relaunch through a watchdog
   * that waits for THIS pid to exit first — the single-instance lock
   * in main.js would kill a too-early open. On a successful launch
   * handoff the watchdog deletes the old bundle; on failure it stays
   * for manual recovery. */
  async function swapMacApp(zipFile) {
    const appPath = findAppBundle();
    const staging = fs.mkdtempSync(
      path.join(path.dirname(appPath), '.sorcery-update-'));
    const backup = `${appPath}.old`;
    try {
      await exec('ditto', ['-x', '-k', zipFile, staging]);
      const entry = fs.readdirSync(staging).find((n) => n.endsWith('.app'));
      if (!entry) throw new Error('no .app in the update archive');
      fs.renameSync(appPath, backup);
      try {
        fs.renameSync(path.join(staging, entry), appPath);
      } catch (e) {
        try { fs.renameSync(backup, appPath); } catch { /* restore failed too */ }
        throw e;
      }
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
    spawnDetached('sh', ['-c',
      `while kill -0 ${process.pid} 2>/dev/null; do sleep 0.2; done;` +
      `open -n "$1" && rm -rf "$2"`,
      'sh', appPath, backup]);
    app?.quit?.();
    return true;
  }

  /* dev restart-to-update: an unpackaged build can't swap its bundle
   * (that would clobber node_modules/electron), so once this pid exits
   * a watchdog re-execs the same binary on the same app dir — the app
   * visibly restarts itself, which is the UX being demoed. Env is
   * inherited, so SORCERY_DEV_URL / SORCERY_UPDATE_URL survive.
   * The app dir's package.json is bumped to the update version first
   * so the relaunched shell reports it — the dev stand-in for the
   * .app swap stamping a new bundle. */
  function relaunchSelf() {
    const appDir = app?.getAppPath?.() ?? '';
    if (state.update?.version && appDir) {
      try {
        const pkgFile = path.join(appDir, 'package.json');
        const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
        pkg.version = state.update.version;
        fs.writeFileSync(pkgFile, `${JSON.stringify(pkg, null, 2)}\n`);
      } catch (e) {
        log.error(`[updater] dev version bump skipped: ${e.message}`);
      }
    }
    spawnDetached('sh', ['-c',
      `while kill -0 ${process.pid} 2>/dev/null; do sleep 0.2; done;` +
      `exec "$1" "$2"`,
      'sh', process.execPath, appDir]);
    app?.quit?.();
    return true;
  }

  /* restart-to-update: packaged darwin .zip swaps the .app in place and
   * relaunches (one click, no installer); a dev .zip re-execs the app;
   * AppImage execs its own new binary; installers get opened and the
   * app quits so the OS takes over. Async — the swap awaits ditto, and
   * a second click while one is in flight is a no-op. */
  let installing = false;
  async function install() {
    const file = state.file;
    if (!file || installing) return false;
    const mode = installModeFor(file);
    log.log(`[updater] install ${file} (mode=${mode})`);
    if (mode === 'open' && file.toLowerCase().endsWith('.zip')
        && process.platform === 'darwin') {
      installing = true;
      try {
        return app?.isPackaged ? await swapMacApp(file) : relaunchSelf();
      } catch (e) {
        emit({ status: 'error', error: `install failed: ${e.message}` });
        return false;
      } finally {
        installing = false;
      }
    }
    if (mode === 'relaunch') {
      fs.chmodSync(file, 0o755);
      spawnDetached(file, []);
    } else {
      shell?.openPath?.(file);
    }
    app?.quit?.();
    return true;
  }

  return { state, check, download, install };
}

/* Wire it into the Electron app: IPC handlers + status broadcast to
 * every window + an initial delayed check + a 6h interval. */
function initUpdater({ app, ipcMain, BrowserWindow, shell, feedUrl }) {
  const updater = createUpdater({
    feedUrl,
    currentVersion: app.getVersion(),
    updatesDir: path.join(app.getPath('userData'), 'updates'),
    app, shell,
    onStatus: (s) => {
      for (const w of BrowserWindow.getAllWindows())
        if (!w.isDestroyed()) w.webContents.send('sorcery:update-status', s);
    },
  });

  ipcMain.handle('sorcery:update-check', () => updater.check());
  ipcMain.handle('sorcery:update-download', () => updater.download());
  ipcMain.handle('sorcery:update-install', () => updater.install());
  ipcMain.handle('sorcery:update-state', () => ({ ...updater.state }));

  // first check shortly after boot (backend startup shouldn't race it),
  // then on the 6h cadence — checks are silent until 'available'
  setTimeout(() => updater.check(), 20_000);
  setInterval(() => updater.check(), CHECK_INTERVAL_MS).unref?.();
  return updater;
}

module.exports = {
  createUpdater,
  initUpdater,
  parseSemver,
  cmpSemver,
  installModeFor,
  sha512File,
  PLATFORM_MAP,
  CHECK_INTERVAL_MS,
};
