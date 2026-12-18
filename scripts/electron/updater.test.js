/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* node --test scripts/electron/updater.test.js
 * Unit coverage for the desktop updater: semver, install strategy,
 * sha512 verification, and the check→download→install state machine —
 * all with injected fakes, no Electron needed. */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const {
  createUpdater, parseSemver, cmpSemver, installModeFor,
  sha512File, PLATFORM_MAP,
} = require('./updater');

const log = { log: () => {}, error: () => {} };

function tmpdir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sorcery-upd-'));
}

/** fetch stand-in: route a callable POST and an asset GET to fakes. */
function fakeFetch({ update = null, assetBytes = null, assetStatus = 200, fnStatus = 200 } = {}) {
  const calls = [];
  const fn = async (url, opts = {}) => {
    calls.push({ url, opts });
    if (url.endsWith('/getLatestRelease')) {
      return {
        ok: fnStatus === 200,
        status: fnStatus,
        json: async () => (fnStatus === 200 ? { result: { update } } : { error: { message: 'nope' } }),
      };
    }
    const buf = assetBytes ?? Buffer.from('binary-blob');
    return {
      ok: assetStatus === 200,
      status: assetStatus,
      headers: { get: (k) => (k === 'content-length' ? String(buf.length) : null) },
      body: (async function* () {
        // chunked — exercises the progress path
        for (let i = 0; i < buf.length; i += 4) yield buf.subarray(i, i + 4);
      })(),
    };
  };
  fn.calls = calls;
  return fn;
}

test('parseSemver accepts real versions, rejects junk', () => {
  assert.deepStrictEqual(parseSemver('1.2.3'), { major: 1, minor: 2, patch: 3, pre: null });
  assert.deepStrictEqual(parseSemver('v0.2.0-beta.1').pre, ['beta', '1']);
  assert.strictEqual(parseSemver('1.2'), null);
  assert.strictEqual(parseSemver('nope'), null);
});

test('cmpSemver orders major/minor/patch and prereleases', () => {
  assert.equal(cmpSemver('0.3.0', '0.2.9'), 1);
  assert.equal(cmpSemver('0.2.0', '0.2.0'), 0);
  assert.equal(cmpSemver('0.2.0-beta.1', '0.2.0'), -1);
  assert.equal(cmpSemver('0.2.0-beta.2', '0.2.0-beta.10'), -1); // numeric pre
  assert.equal(cmpSemver('0.2.0-alpha', '0.2.0-beta'), -1);     // lexical pre
  assert.equal(cmpSemver('1.0.0', '0.9.9'), 1);
});

test('PLATFORM_MAP covers the three targets', () => {
  assert.equal(PLATFORM_MAP.darwin, 'mac');
  assert.equal(PLATFORM_MAP.win32, 'windows');
  assert.equal(PLATFORM_MAP.linux, 'linux');
});

test('installModeFor picks relaunch only for AppImage', () => {
  assert.equal(installModeFor('Sorcery-0.3.0.AppImage'), 'relaunch');
  assert.equal(installModeFor('Sorcery-0.3.0-arm64.dmg'), 'open');
  assert.equal(installModeFor('Setup-0.3.0.exe'), 'open');
  assert.equal(installModeFor('sorcery-0.3.0.msi'), 'open');
  assert.equal(installModeFor('sorcery-0.3.0.deb'), 'open');
  assert.equal(installModeFor('no-ext'), 'open');
});

test('sha512File digests a real file', async () => {
  const dir = tmpdir();
  const f = path.join(dir, 'x.bin');
  const data = crypto.randomBytes(4096);
  fs.writeFileSync(f, data);
  const want = crypto.createHash('sha512').update(data).digest('hex');
  assert.equal(await sha512File(f), want);
});

test('check: newer published update → available; same/older → idle', async () => {
  const u = { version: '0.4.0', url: 'https://x/dmg', sha512: null, name: 'a.dmg', size: 1 };
  let up = createUpdater({
    feedUrl: 'https://fn', currentVersion: '0.3.0', updatesDir: tmpdir(),
    fetchImpl: fakeFetch({ update: u }), log,
  });
  await up.check();
  assert.equal(up.state.status, 'available');
  assert.equal(up.state.update.version, '0.4.0');

  up = createUpdater({
    feedUrl: 'https://fn', currentVersion: '0.4.0', updatesDir: tmpdir(),
    fetchImpl: fakeFetch({ update: u }), log,
  });
  await up.check();
  assert.equal(up.state.status, 'idle');
  assert.equal(up.state.update, null);
});

test('check: feed errors → error state, never throws', async () => {
  const up = createUpdater({
    feedUrl: 'https://fn', currentVersion: '0.3.0', updatesDir: tmpdir(),
    fetchImpl: fakeFetch({ fnStatus: 500 }), log,
  });
  const s = await up.check();
  assert.equal(s.status, 'error');
  assert.match(s.error, /500/);
});

test('download: streams, reports progress, verifies sha512', async () => {
  const bytes = crypto.randomBytes(1024);
  const good = crypto.createHash('sha512').update(bytes).digest('hex');
  const events = [];
  const up = createUpdater({
    feedUrl: 'https://fn', currentVersion: '0.3.0', updatesDir: tmpdir(),
    fetchImpl: fakeFetch({
      update: { version: '0.4.0', url: 'https://x/blob', sha512: good, name: 'a.dmg', size: bytes.length },
      assetBytes: bytes,
    }),
    onStatus: (s) => events.push(s.status),
    log,
  });
  await up.check();
  const s = await up.download();
  assert.equal(s.status, 'downloaded');
  assert.equal(s.progress, 100);
  assert.ok(fs.existsSync(s.file));
  assert.equal(fs.readFileSync(s.file).length, bytes.length);
  assert.ok(events.includes('downloading'));
});

test('download: checksum mismatch discards the file', async () => {
  const bytes = Buffer.from('payload');
  const dir = tmpdir();
  const up = createUpdater({
    feedUrl: 'https://fn', currentVersion: '0.3.0', updatesDir: dir,
    fetchImpl: fakeFetch({
      update: { version: '0.4.0', url: 'https://x/blob', sha512: 'f'.repeat(128), name: 'a.dmg', size: bytes.length },
      assetBytes: bytes,
    }),
    log,
  });
  await up.check();
  const s = await up.download();
  assert.equal(s.status, 'error');
  assert.match(s.error, /checksum/);
  assert.equal(s.file, null);
  assert.deepStrictEqual(fs.readdirSync(dir), []); // corrupt file removed
});

test('install: AppImage relaunches, dmg opens installer — both quit', async () => {
  const quit = [];
  const opened = [];
  const dir = tmpdir();
  const img = path.join(dir, 'Sorcery.AppImage');
  fs.writeFileSync(img, 'fake');

  // 'open' path — shell.openPath + app.quit
  const up = createUpdater({
    feedUrl: 'https://fn', currentVersion: '0.3.0', updatesDir: dir,
    fetchImpl: fakeFetch(), log,
    app: { quit: () => quit.push('q') },
    shell: { openPath: (f) => opened.push(f) },
  });
  up.state.file = path.join(dir, 'a.dmg');
  fs.writeFileSync(up.state.file, 'x');
  assert.equal(await up.install(), true);
  assert.deepStrictEqual(opened, [up.state.file]);
  assert.deepStrictEqual(quit, ['q']);

  // no downloaded file → install is a no-op
  const up2 = createUpdater({
    feedUrl: 'https://fn', currentVersion: '0.3.0', updatesDir: dir,
    fetchImpl: fakeFetch(), log,
    app: { quit: () => quit.push('q2') },
    shell: { openPath: (f) => opened.push(f) },
  });
  assert.equal(await up2.install(), false);
  assert.equal(opened.length, 1);
});

test('install: packaged darwin .zip swaps the .app in place', async (t) => {
  if (process.platform !== 'darwin') return t.skip('mac swap only');
  const dir = tmpdir();
  // fake running bundle with a marker the new build won't carry
  const appPath = path.join(dir, 'Sorcery Studio.app');
  fs.mkdirSync(path.join(appPath, 'Contents/Resources'), { recursive: true });
  fs.writeFileSync(path.join(appPath, 'Contents/old-marker'), 'old');

  const quit = [];
  const spawned = [];
  const up = createUpdater({
    feedUrl: 'https://fn', currentVersion: '0.3.0', updatesDir: dir,
    fetchImpl: fakeFetch(), log,
    app: {
      isPackaged: true,
      quit: () => quit.push('q'),
      getAppPath: () => path.join(appPath, 'Contents/Resources/app.asar'),
    },
    // fake ditto — "extracts" a bundle without the old marker
    exec: async (_cmd, args) => {
      fs.mkdirSync(path.join(args[3], 'Sorcery Studio.app/Contents'), { recursive: true });
    },
    spawnDetached: (cmd, args) => spawned.push({ cmd, args }),
  });
  const zip = path.join(dir, 'upd.zip');
  fs.writeFileSync(zip, 'fake');
  up.state.file = zip;

  assert.equal(await up.install(), true);
  // new bundle sits at the running path, old one parked as .old
  assert.ok(fs.existsSync(path.join(appPath, 'Contents')));
  assert.ok(!fs.existsSync(path.join(appPath, 'Contents/old-marker')));
  assert.ok(fs.existsSync(path.join(`${appPath}.old`, 'Contents/old-marker')));
  // relaunch goes through the watchdog shell, and the app quits
  assert.equal(spawned[0].cmd, 'sh');
  assert.match(spawned[0].args[1], /kill -0 .*open -n/);
  assert.deepStrictEqual(quit, ['q']);
});

test('install: unpackaged .zip re-execs the dev app on darwin', async (t) => {
  const opened = [];
  const quit = [];
  const spawned = [];
  const dir = tmpdir();
  // fake dev app dir — relaunchSelf stamps the update version here so
  // the restarted shell reports it (dev stand-in for a bundle swap)
  const appDir = path.join(dir, 'electron');
  fs.mkdirSync(appDir);
  fs.writeFileSync(path.join(appDir, 'package.json'),
    JSON.stringify({ name: 'sorcery-desktop', version: '0.3.0' }) + '\n');
  const up = createUpdater({
    feedUrl: 'https://fn', currentVersion: '0.3.0', updatesDir: dir,
    fetchImpl: fakeFetch(), log,
    app: {
      isPackaged: false,
      quit: () => quit.push('q'),
      getAppPath: () => appDir,
    },
    shell: { openPath: (f) => opened.push(f) },
    spawnDetached: (cmd, args) => spawned.push({ cmd, args }),
  });
  const zip = path.join(dir, 'upd.zip');
  fs.writeFileSync(zip, 'fake');
  up.state.file = zip;
  up.state.update = { version: '9.9.9' };
  assert.equal(await up.install(), true);

  if (process.platform === 'darwin') {
    // watchdog re-exec — no installer opened, no fake zip popped
    assert.deepStrictEqual(opened, []);
    assert.equal(spawned[0].cmd, 'sh');
    assert.match(spawned[0].args[1], /kill -0 .*exec/);
    assert.deepStrictEqual(spawned[0].args.at(-1), appDir);
    assert.deepStrictEqual(quit, ['q']);
    // the app dir's package.json now reports the update version
    const pkg = JSON.parse(
      fs.readFileSync(path.join(appDir, 'package.json'), 'utf8'));
    assert.equal(pkg.version, '9.9.9');
    assert.equal(pkg.name, 'sorcery-desktop');
  } else {
    // non-darwin dev keeps the installer-open path
    assert.deepStrictEqual(opened, [zip]);
  }
});
