// Copyright 2026 Sorcery Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

// Preload bridge — the renderer's only window into the shell. Copied
// verbatim into dist/electron by scripts/build.sh.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('sorceryDesktop', {
  platform: process.platform,
  isElectron: true,
  // renderer reports the UI theme so nativeTheme can follow it
  setTheme: (theme) => ipcRenderer.send('sorcery:theme', theme),
  // first-run setup window only — the main process ignores this once
  // setup is complete (setupComplete flag in main.js)
  createAdmin: (username, password) =>
    ipcRenderer.invoke('sorcery:create-admin', { username, password }),
  // native OS folder picker — resolves null when cancelled
  pickFolder: () => ipcRenderer.invoke('sorcery:pick-folder'),
  /* No-op: Google cookies must stay so select_account can list
   * already-signed-in accounts without a password prompt. */
  clearGoogleAuth: () => ipcRenderer.invoke('sorcery:clear-google-auth'),
  // auto-update bridge — status pushes + check/download/install invokes
  appVersion: () => ipcRenderer.invoke('sorcery:app-version'),
  checkForUpdates: () => ipcRenderer.invoke('sorcery:update-check'),
  downloadUpdate: () => ipcRenderer.invoke('sorcery:update-download'),
  installUpdate: () => ipcRenderer.invoke('sorcery:update-install'),
  getUpdateState: () => ipcRenderer.invoke('sorcery:update-state'),
  onUpdateStatus: (cb) => {
    const h = (_e, s) => cb(s);
    ipcRenderer.on('sorcery:update-status', h);
    return () => ipcRenderer.removeListener('sorcery:update-status', h);
  },
});
