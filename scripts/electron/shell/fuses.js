// Copyright 2026 Sorcery Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

// Electron fuse hardening — runs as electron-builder's afterPack hook,
// i.e. on the unpacked binary BEFORE it goes into the dmg/AppImage/deb/
// NSIS installer. RunAsNode off is also the permanent fix for the
// ELECTRON_RUN_AS_NODE footgun: terminals spawned from Electron apps
// (VS Code, Devin) leak that variable, and with the fuse on the binary
// silently exits as plain node — no window, no error.
const { flipFuses, FuseVersion, FuseV1Options } = require('@electron/fuses');
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** Locate electron-builder's vendored rcedit-x64.exe. */
function findRcedit() {
  const local = process.env.LOCALAPPDATA || '';
  const candidates = [
    path.join(local, 'electron-builder', 'Cache', 'winCodeSign', 'winCodeSign-2.6.0', 'rcedit-x64.exe'),
    path.join(local, 'electron-builder', 'Cache', 'winCodeSign', 'winCodeSign-2.5.0', 'rcedit-x64.exe'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  // newest winCodeSign-* folder
  const root = path.join(local, 'electron-builder', 'Cache', 'winCodeSign');
  if (!fs.existsSync(root)) return null;
  const dirs = fs.readdirSync(root).filter((d) => d.startsWith('winCodeSign-')).sort().reverse();
  for (const d of dirs) {
    const p = path.join(root, d, 'rcedit-x64.exe');
    if (fs.existsSync(p)) return p;
  }
  return null;
}

/**
 * Apply the Windows .ico + version strings after fuses flip the PE.
 * electron-builder's own rcedit often hits "Unable to commit changes"
 * right after fuse mutation / AV locks; we retry here so the NSIS/zip
 * stage packs an exe that already carries the Sorcery icon.
 */
async function applyWinIcon(exe, context) {
  const ico = path.join(context.packager.projectDir, 'build', 'icon.ico');
  if (!fs.existsSync(ico)) {
    console.warn('  • win icon skipped    no build/icon.ico');
    return;
  }
  const rcedit = findRcedit();
  if (!rcedit) {
    console.warn('  • win icon skipped    rcedit-x64.exe not in electron-builder cache');
    return;
  }
  // ASCII-only FileDescription — the em dash in package.json description
  // has tripped rcedit on this host during the builder's own pass.
  const args = [
    exe,
    '--set-icon', ico,
    '--set-version-string', 'FileDescription', 'Sorcery Studio - bioinformatics-native IDE',
    '--set-version-string', 'ProductName', 'Sorcery Studio',
    '--set-version-string', 'CompanyName', 'Sorcery Studio',
    '--set-version-string', 'InternalName', 'Sorcery Studio',
    '--set-version-string', 'LegalCopyright', 'Copyright (c) 2026 Sorcery Studio',
  ];
  let last = '';
  for (let attempt = 1; attempt <= 6; attempt++) {
    await sleep(attempt === 1 ? 500 : attempt * 1000);
    const r = spawnSync(rcedit, args, { encoding: 'utf8' });
    if (r.status === 0) {
      console.log(`  • win icon applied    via rcedit (attempt ${attempt})`);
      return;
    }
    last = (r.stderr || r.stdout || `exit ${r.status}`).toString().trim();
    console.warn(`  • win icon retry ${attempt}/6: ${last.slice(0, 160)}`);
  }
  console.warn('  • win icon FAILED     ' + last.slice(0, 200));
}

exports.default = async function (context) {
  // executableName only exists for linux/win — macOS is a bundle whose
  // binary lives at <productFilename>.app/Contents/MacOS/<productFilename>
  const product = context.packager.appInfo.productFilename;
  let exe;
  switch (context.electronPlatformName) {
    case 'darwin':
      exe = path.join(context.appOutDir, `${product}.app`, 'Contents', 'MacOS', product);
      break;
    case 'win32':
      exe = path.join(context.appOutDir, `${context.packager.executableName || product}.exe`);
      break;
    default:
      exe = path.join(context.appOutDir, context.packager.executableName || product);
  }
  await flipFuses(exe, {
    version: FuseVersion.V1,
    // the big four — code injection / debugging surface off in release
    [FuseV1Options.RunAsNode]: false,
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
    [FuseV1Options.EnableNodeCliInspectArguments]: false,
    [FuseV1Options.OnlyLoadAppFromAsar]: true,
    // asar tamper detection (enforced on macOS; correct posture everywhere)
    [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
    // cookies encrypted at rest with the OS keyring where available
    [FuseV1Options.EnableCookieEncryption]: true,
    // file:// pages get no service workers / extra privileges — the shell
    // only ever serves remote-locked backend content, nothing file://
    [FuseV1Options.GrantFileProtocolExtraPrivileges]: false,
    [FuseV1Options.LoadBrowserProcessSpecificV8Snapshot]: false,
  });
  console.log('  • fuses hardened       file=' + exe);

  if (context.electronPlatformName === 'win32') {
    await applyWinIcon(exe, context);
  }
  // NOTE: unsigned-mac adhoc re-sealing does NOT happen here — the
  // framework-level afterPack hook runs after this user hook and mutates
  // Electron Framework again, so any seal applied here is invalid by the
  // time the build finishes (verified empirically). afterSign is no use
  // either: electron-builder skips it when no signing occurs. The only
  // correct point for unsigned builds is after electron-builder exits
  // entirely — see the re-seal step in scripts/build.sh.
};
