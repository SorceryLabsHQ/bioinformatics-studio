// Copyright 2026 Sorcery Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

// Sorcery Studio — Electron shell main process.
// Thin: window + sidecar spawn + deep links + auto-update. First-run IS
// the firebase sign-in — the first account auto-provisions as admin.
// auto-update. Copied verbatim into dist/electron by scripts/build.sh —
// edit here, never in dist/. Platform branches are runtime
// (process.platform), not build-time, so one file serves mac/linux/win.

const { app, BrowserWindow, Menu, ipcMain, nativeImage, nativeTheme, shell, dialog } = require('electron');
const { initUpdater } = require('./updater');
const { createDeepLinker } = require('./deeplink');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const http = require('http');
const fs = require('fs');
const os = require('os');

let mainWindow;
let backendProcess = null;
let backendExited = false;
let backendUrl = null;

// The worker resolves the port file via SORCERY_PORT_FILE — we always set
// it explicitly so a configured data_dir can't move it out from under us.
const PORT_FILE = path.join(os.homedir(), '.sorcery', 'port');
const WORKER_EXE = process.platform === 'win32' ? 'sorcery-worker.exe' : 'sorcery-worker';

// the rasterized b_icon mark ships inside the asar (files list in
// package.json) — the window/taskbar icon on linux+win and the setup
// window logo. macOS uses the bundle .icns instead.
function shellIcon() {
  const png = path.join(__dirname, 'icon.png');
  if (!fs.existsSync(png)) return undefined;
  const img = nativeImage.createFromPath(png);
  return img.isEmpty() ? undefined : img;
}

function getBackendPath() {
  if (!app.isPackaged) return null;
  return path.join(process.resourcesPath, 'backend', WORKER_EXE);
}

function killExistingBackends() {
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/F', '/IM', WORKER_EXE, '/T']);
    } else {
      spawnSync('pkill', ['-9', '-x', 'sorcery-worker']);
    }
  } catch (e) {}
}

ipcMain.handle('sorcery:app-version', () => app.getVersion());

// Kept for older frontends that still invoke clearGoogleAuth. Do not wipe
// accounts.google.com — that forces a password re-login. Account switching
// uses Firebase prompt=select_account so already-signed-in Google accounts
// still appear in the chooser.
ipcMain.handle('sorcery:clear-google-auth', async () => true);

// native OS folder picker — the renderer's "open project folder" action.
// modal to the main window so it can't strand behind it; createDirectory
// because picking a not-yet-existing project home is a legitimate answer.
ipcMain.handle('sorcery:pick-folder', async () => {
  const r = await dialog.showOpenDialog(mainWindow, {
    title: 'Open project folder',
    properties: ['openDirectory', 'createDirectory'],
  });
  return r.canceled || !r.filePaths.length ? null : r.filePaths[0];
});

function readPortFile(maxRetries = 60) {
  return new Promise((resolve, reject) => {
    let retries = 0;
    (function check() {
      if (backendExited) return reject(new Error('backend exited before writing port file'));
      try {
        const port = parseInt(fs.readFileSync(PORT_FILE, 'utf8').trim(), 10);
        if (port > 0 && port < 65536) return resolve(port);
      } catch (e) {}
      if (++retries >= maxRetries) return reject(new Error('timed out waiting for port file'));
      setTimeout(check, 250);
    })();
  });
}

function waitForBackend(maxRetries = 60) {
  return new Promise((resolve, reject) => {
    let retries = 0;
    (function check() {
      if (backendExited) return reject(new Error('backend exited before becoming healthy'));
      const req = http.get(`${backendUrl}/health`, (res) => {
        res.statusCode === 200 ? resolve() : retry();
      });
      req.on('error', retry);
      req.setTimeout(2000, () => { req.destroy(); retry(); });
      function retry() {
        if (++retries >= maxRetries) return reject(new Error('backend health check timed out'));
        setTimeout(check, 500);
      }
    })();
  });
}

function startBackend() {
  const exe = getBackendPath();
  if (!exe) {
    // dev: backend run separately. SORCERY_DEV_URL can point the window at
    // the Vite dev server (:5173) for HMR instead of the built bundle.
    // localhost, not 127.0.0.1 — Firebase Auth's authorizedDomains
    // whitelist covers "localhost" by default, NOT the 127 literal;
    // signInWithPopup on the 127 origin fails auth/unauthorized-domain
    backendUrl = process.env.SORCERY_DEV_URL || 'http://localhost:8899';
    return;
  }
  backendExited = false;
  try { fs.unlinkSync(PORT_FILE); } catch (e) {}
  // SORCERY_PORT unset → worker prefers stable :8899, falls back to
  // ephemeral (a stable port keeps localStorage — and the auth token —
  // on the same origin across launches)
  //
  // mac/linux spawn the worker through `sh -c exec` rather than
  // directly: on macOS 15+ a posix_spawn of an unsigned/adhoc Mach-O
  // by an unsigned parent is silently refused (no child ever exists,
  // and the error never surfaces through the pipe), while an
  // Apple-signed intermediary is exempt. `exec` replaces the sh image
  // so the worker IS the final process — same pid, signals reach it,
  // no shim lingers. $0 carries the path so spaces never break quoting.
  // Signed builds don't strictly need this, but one code path is less
  // surface than two. Windows has no sh — direct spawn there.
  const useShim = process.platform !== 'win32';
  backendProcess = useShim
    ? spawn('/bin/sh', ['-c', 'exec "$0"', exe], {
        cwd: path.dirname(exe),
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, SORCERY_PORT_FILE: PORT_FILE },
      })
    : spawn(exe, [], {
        cwd: path.dirname(exe),
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, SORCERY_PORT_FILE: PORT_FILE },
      });
  backendProcess.on('error', (err) => {
    // without this the 'error' event throws uncaught in the main
    // process — and worse, on some platforms the spawn failure is
    // silent. A dead backend must be loud.
    console.error(`[sorcery] worker spawn failed: ${err.message}`);
    backendProcess = null;
    backendExited = true;
  });
  backendProcess.stdout.on('data', (d) => console.log(`[worker] ${d.toString().trim()}`));
  backendProcess.stderr.on('data', (d) => console.error(`[worker] ${d.toString().trim()}`));
  backendProcess.on('exit', (code) => {
    console.log(`[sorcery] worker exited with code ${code}`);
    backendProcess = null;
    backendExited = true;
  });
}

function stopBackend() {
  if (backendProcess) {
    try { backendProcess.kill('SIGTERM'); } catch (e) {}
    backendProcess = null;
  }
}

// The renderer reports the app's theme (light/dark/system) so the
// native titlebar and window chrome follow it — including live toggles
// and 'system' (platform appearance).
ipcMain.on('sorcery:theme', (_ev, theme) => {
  if (!['light', 'dark', 'system'].includes(theme)) return;
  nativeTheme.themeSource = theme;
  const bg = nativeTheme.shouldUseDarkColors ? '#101011' : '#fbfbfb';
  for (const w of BrowserWindow.getAllWindows()) w.setBackgroundColor(bg);
});

// --- deep links — sorcery://import?url=<runbook-url> ("Open in
// Studio") and sorcery://install?pkg=<owner/name> ("Install in
// Studio"). The OS routes them here (macOS open-url, Windows/Linux
// second-instance argv); the renderer's ?import= / hub-window
// handlers do the rest.
// Only the PACKAGED app registers: unpackaged runs are the bare
// Electron binary, whose bundle can't claim the scheme — registering
// anyway makes Electron the sorcery:// default handler and links
// open the wrong app. SORCERY_REGISTER_PROTOCOL=1 opts a dev build
// back in when that's actually wanted.
if (app.isPackaged || process.env.SORCERY_REGISTER_PROTOCOL === '1') {
  app.setAsDefaultProtocolClient('sorcery');
}

// detached BrowserWindow — the chrome standalone sub-views
// (terminal/file/ngl/chat/hub windows) get from window.open(). The
// deep-link install path opens the hub window through this too.
function openDetached(target) {
  const child = new BrowserWindow({
    width: 1200, height: 800,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#101011' : '#fbfbfb',
    icon: process.platform === 'darwin' ? undefined : shellIcon(),
    autoHideMenuBar: process.platform !== 'darwin',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
      devTools: !app.isPackaged,
      plugins: true,   // pdf previews render here too
    },
  });
  child.loadURL(target);
}

const deepLinker = createDeepLinker({
  getBackendUrl: () => backendUrl,
  // install links open the standalone hub window detached — never
  // reload the workbench just to show a pack detail
  navigate: (win, dest, action) => {
    if (action && action.kind === 'install') openDetached(dest);
    else win.loadURL(dest);
  },
});

// macOS delivers the scheme as an event; it can fire before the window
// exists or before backendUrl is known — the linker queues the action
// and createWindow drains it after first load.
app.on('open-url', (e, url) => { e.preventDefault(); deepLinker.handle(url, mainWindow); });

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440, height: 900,
    // hiddenInset: traffic lights float over the app's own title-bar
    // strip (components/title-bar.tsx — drag region + update badge).
    // mac-only — on Windows it acts like 'hidden' and drops the native
    // min/max/close controls entirely, so other platforms keep the
    // default frame (the title-bar strip still drags via CSS).
    ...(process.platform === 'darwin'
      ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 12, y: 10 } }
      : {}),
    // window/taskbar icon on linux+win; macOS uses the bundle .icns
    ...(process.platform === 'darwin' ? {} : { icon: shellIcon() }),
    // non-mac platforms get no app menu at all — the shell has no
    // menubar surface and the default Electron menu exposes
    // devtools/reload even in packaged builds
    autoHideMenuBar: process.platform !== 'darwin',
    // matches --background; on macOS this also tints the titlebar
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#101011' : '#fbfbfb',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
      devTools: !app.isPackaged,
      // pdf attachments open in an in-dialog <iframe> — Electron's
      // built-in pdf viewer only renders under the plugins flag
      plugins: true,
    },
  });
  if (process.platform !== 'darwin') mainWindow.setMenuBarVisibility(false);

  // minimal menu — Edit for copy/paste; packaged builds get no View menu
  // (no devtools/reload). Dev mode gets the full viewMenu so
  // Cmd+Opt+I / Cmd+R work.
  if (process.platform === 'darwin') {
    const template = [
      { role: 'appMenu' },
      { role: 'editMenu' },
      { role: 'windowMenu' },
    ];
    if (!app.isPackaged) template.push({ role: 'viewMenu' });
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
  }

  // standalone sub-views (terminal/file/ngl/chat/hub windows) open via
  // window.open() — give them real BrowserWindows on the same session.
  // EXCEPTION: Firebase/Google sign-in popups must be REAL window.open
  // children — they postMessage the auth result back through
  // window.opener, which a loadURL'd BrowserWindow never has. Allow
  // only the auth-handler + Google accounts hosts; everything else
  // keeps the child-window path below.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const u = new URL(url);
      // the emulator serves the same handler on a loopback host:port —
      // e.g. 127.0.0.1:9099/emulator/auth/handler — so match the path too
      if (u.host.endsWith('.firebaseapp.com') || u.host === 'accounts.google.com'
          || u.pathname.endsWith('/auth/handler'))
        return { action: 'allow' };
      // external http(s) — sorcery-labs.com, docs, anywhere off-app: hand
      // to the SYSTEM browser. in-app detached windows carry this app's
      // preload/session expectations and render foreign pages blank.
      const backendHost = new URL(backendUrl).host;
      if ((u.protocol === 'https:' || u.protocol === 'http:') && u.host !== backendHost) {
        shell.openExternal(url);
        return { action: 'deny' };
      }
    } catch { /* relative url — fall through */ }
    const target = url.startsWith('/') ? `${backendUrl}${url}` : url;
    openDetached(target);
    return { action: 'deny' };
  });

  mainWindow.loadURL(backendUrl).catch(() => {});
  // dev servers may still be starting when the window opens — retry
  // the load instead of stranding the user on electron's error page.
  // did-finish-load only fires for a successful navigation, so the
  // first real page stops the retry loop.
  if (!app.isPackaged) {
    let loaded = false;
    mainWindow.webContents.once('did-finish-load', () => { loaded = true; });
    const retry = setInterval(() => {
      if (loaded || !mainWindow) return clearInterval(retry);
      mainWindow.loadURL(backendUrl).catch(() => {});
    }, 2000);
    mainWindow.on('closed', () => clearInterval(retry));
    setTimeout(() => clearInterval(retry), 3 * 60 * 1000);
  }
  mainWindow.on('closed', () => { mainWindow = null; });
  mainWindow.webContents.once('did-finish-load', () => deepLinker.drain(mainWindow));
}

async function boot() {
  startBackend();
  if (getBackendPath()) {
    // packaged: the shell owns the sidecar, so the window waits for it
    try {
      const port = await readPortFile();
      backendUrl = `http://localhost:${port}`;
      await waitForBackend();
      console.log(`[sorcery] backend ready at ${backendUrl}`);
    } catch (err) {
      console.error(`[sorcery] backend failed: ${err.message}`);
    }
  }
  // dev: NO gate — the window opens immediately and retry-loads until
  // the dev servers answer (they are started independently, often
  // after the shell, and vite doesn't even serve /health)
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', (_e, argv) => {
    // Windows/Linux deliver sorcery:// links through argv
    const link = argv.find((a) => a.startsWith('sorcery://'));
    if (link) deepLinker.handle(link, mainWindow);
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    } else if (BrowserWindow.getAllWindows().length === 0) {
      // macOS keeps the app running windowless after a close — without
      // this, re-launching hits the single-instance lock, forwards here
      // and visibly does nothing at all
      createWindow();
    }
  });

  app.whenReady().then(async () => {
    // the packaged app's name comes from productName; a dev run is the
    // stock Electron binary, so the menu bar / dock / taskbar would
    // otherwise read "Electron"
    if (!app.isPackaged) app.setName('Sorcery Studio');
    // dev runs the stock Electron binary — swap its atom dock icon for
    // ours where the platform exposes one (macOS dock; linux/win take
    // the window icon instead — set on the BrowserWindow).
    // SORCERY_ICON_SVG overrides for testing raw artwork; the raw
    // b_icon strip (glyph only, no tile) is the last resort.
    if (!app.isPackaged && app.dock) {
      let icon = null;
      if (process.env.SORCERY_ICON_SVG) {
        try {
          icon = nativeImage.createFromDataURL(
            'data:image/svg+xml;base64,'
            + fs.readFileSync(process.env.SORCERY_ICON_SVG).toString('base64'));
        } catch (e) {}
      }
      if ((!icon || icon.isEmpty())) {
        const img = shellIcon();
        if (img) icon = img;
      }
      if (!icon || icon.isEmpty()) {
        try {
          icon = nativeImage.createFromDataURL(
            'data:image/svg+xml;base64,'
            + fs.readFileSync(
                path.join(__dirname, '../../frontend/public/b_icon_light.svg'))
              .toString('base64'));
        } catch (e) {}
      }
      if (icon && !icon.isEmpty()) app.dock.setIcon(icon);
    }
    if (app.isPackaged) {
      // seed ~/.sorcery/config.json from a bundled deployment config
      // (resources/backend/config.json — shipped by SORCERY_BUNDLE_CONFIG
      // builds). Never overwrites an existing file — operator edits and
      // SORCERY_* env vars keep outranking the bundled defaults.
      try {
        const bundled = path.join(process.resourcesPath, 'backend', 'config.json');
        const target = path.join(os.homedir(), '.sorcery', 'config.json');
        if (fs.existsSync(bundled) && !fs.existsSync(target)) {
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.copyFileSync(bundled, target);
          console.log('[sorcery] seeded ~/.sorcery/config.json from bundled config');
        }
      } catch (e) { console.warn('[sorcery] config seed failed:', e.message); }
      killExistingBackends();
      await new Promise(r => setTimeout(r, 500));
    }
    // a cold launch can arrive via the scheme itself (win/linux argv,
    // or a macOS open-url that beat the window)
    const link = process.argv.find((a) => a.startsWith('sorcery://'));
    if (link) deepLinker.handle(link, mainWindow);
    boot();
    // auto-update — opt-in via config.json features.auto_update,
    // SORCERY_AUTO_UPDATE=1, or explicit SORCERY_UPDATE_URL.
    let autoUpdate = process.env.SORCERY_AUTO_UPDATE === '1'
      || Boolean(process.env.SORCERY_UPDATE_URL);
    if (!autoUpdate && process.env.SORCERY_AUTO_UPDATE !== '0') {
      try {
        const cfgPath = process.env.SORCERY_CONFIG
          || path.join(os.homedir(), '.sorcery', 'config.json');
        if (fs.existsSync(cfgPath)) {
          const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
          autoUpdate = Boolean(cfg?.features?.auto_update);
        }
      } catch (e) {}
    }
    if (autoUpdate) {
      initUpdater({
        app, ipcMain, BrowserWindow, shell,
        feedUrl: process.env.SORCERY_UPDATE_URL
          || process.env.SORCERY_FUNCTIONS_ORIGIN
          || 'https://api.sorcery-labs.com',
      });
    }
  });
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') { stopBackend(); app.quit(); }
});
app.on('before-quit', stopBackend);
