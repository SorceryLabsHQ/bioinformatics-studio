/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* node --test scripts/electron/deeplink.test.js
 * Unit coverage for sorcery:// deep-link routing: link parsing
 * (runbook import + package install), navigate-vs-queue decisions,
 * and the queued-link drain — the cold-launch path where open-url
 * beats backend boot. All fakes, no Electron needed (deeplink.js is
 * Electron-free by design). */
'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { parseDeepLink, deepLinkDest, createDeepLinker } = require('./deeplink');

const RUNBOOK = 'https://labs.example.com/api/hub/runbook/hello-world';
const LINK = `sorcery://import?url=${encodeURIComponent(RUNBOOK)}`;
const INSTALL = 'sorcery://install?pkg=rudra%2Fadmet';

function fakeWindow() {
  const calls = { loadURL: [], focus: 0, restore: 0 };
  let minimized = false;
  return {
    calls,
    setMinimized: (v) => { minimized = v; },
    isMinimized: () => minimized,
    restore: () => { minimized = false; calls.restore++; },
    focus: () => { calls.focus++; },
    loadURL: (u) => calls.loadURL.push(u),
  };
}

// --- parseDeepLink ------------------------------------------------

test('parseDeepLink accepts the import shape and returns the action', () => {
  assert.deepEqual(parseDeepLink(LINK), { kind: 'import', url: RUNBOOK });
  assert.deepEqual(
    parseDeepLink('sorcery://import?url=http://127.0.0.1:3000/api/hub/runbook/x'),
    { kind: 'import', url: 'http://127.0.0.1:3000/api/hub/runbook/x' },
  );
});

test('parseDeepLink accepts the install shape (hub "Install in Studio")', () => {
  assert.deepEqual(parseDeepLink(INSTALL), { kind: 'install', pkg: 'rudra/admet' });
  assert.deepEqual(
    parseDeepLink('sorcery://install?pkg=owner/pack.name-2'),
    { kind: 'install', pkg: 'owner/pack.name-2' },
  );
});

test('parseDeepLink rejects everything that is not a sorcery action', () => {
  assert.equal(parseDeepLink('https://import?url=https://x/y'), null);           // wrong scheme
  assert.equal(parseDeepLink('sorcery://other?url=https://x/y'), null);          // wrong host
  assert.equal(parseDeepLink('sorcery://import'), null);                         // no url param
  assert.equal(parseDeepLink('sorcery://import?url='), null);                    // empty
  assert.equal(parseDeepLink('sorcery://import?url=file:///etc/passwd'), null);  // non-http target
  assert.equal(parseDeepLink('sorcery://import?url=javascript:alert(1)'), null);
  assert.equal(parseDeepLink('sorcery://install'), null);                        // no pkg param
  assert.equal(parseDeepLink('sorcery://install?pkg=noslash'), null);            // not owner/name
  assert.equal(parseDeepLink('sorcery://install?pkg=a/b/c'), null);
  assert.equal(parseDeepLink('sorcery://install?pkg=../../etc'), null);
  assert.equal(parseDeepLink('not a url at all'), null);
  assert.equal(parseDeepLink(''), null);
});

// --- deepLinkDest ---------------------------------------------------

test('deepLinkDest renders the workbench import url', () => {
  assert.equal(
    deepLinkDest('http://h:1', { kind: 'import', url: 'https://labs/rb?x=1&y=2' }),
    'http://h:1/?import=https%3A%2F%2Flabs%2Frb%3Fx%3D1%26y%3D2',
  );
});

test('deepLinkDest renders the standalone hub window url for installs', () => {
  assert.equal(
    deepLinkDest('http://h:1', { kind: 'install', pkg: 'rudra/admet' }),
    'http://h:1/?hub-window=1&pack=rudra%2Fadmet',
  );
});

// --- createDeepLinker ----------------------------------------------

test('navigates an existing window once backendUrl is known', () => {
  const win = fakeWindow();
  const linker = createDeepLinker({ getBackendUrl: () => 'http://127.0.0.1:8899' });
  assert.equal(linker.handle(LINK, win), true);
  assert.deepEqual(win.calls.loadURL, [
    `http://127.0.0.1:8899/?import=${encodeURIComponent(RUNBOOK)}`,
  ]);
  assert.equal(win.calls.focus, 1);
  assert.equal(linker.hasPending(), false);
});

test('passes the parsed action to a custom navigate (install → child window)', () => {
  // the shell routes installs to openDetached — the action must reach
  // navigate intact for that branch
  const win = fakeWindow();
  const seen = [];
  const linker = createDeepLinker({
    getBackendUrl: () => 'http://127.0.0.1:8899',
    navigate: (w, dest, action) => seen.push({ dest, action }),
  });
  assert.equal(linker.handle(INSTALL, win), true);
  assert.deepEqual(seen, [{
    dest: 'http://127.0.0.1:8899/?hub-window=1&pack=rudra%2Fadmet',
    action: { kind: 'install', pkg: 'rudra/admet' },
  }]);
  assert.deepEqual(win.calls.loadURL, []); // workbench untouched
});

test('restores a minimized window before navigating', () => {
  const win = fakeWindow();
  win.setMinimized(true);
  const linker = createDeepLinker({ getBackendUrl: () => 'http://127.0.0.1:8899' });
  linker.handle(LINK, win);
  assert.equal(win.calls.restore, 1);
  assert.equal(win.isMinimized(), false);
});

test('queues when the window does not exist yet, drains after first load', () => {
  let backendUrl = 'http://127.0.0.1:8899';
  const linker = createDeepLinker({ getBackendUrl: () => backendUrl });
  // macOS open-url before createWindow → queued, not navigated
  assert.equal(linker.handle(LINK, undefined), true);
  assert.equal(linker.hasPending(), true);
  const win = fakeWindow();
  linker.drain(win);
  assert.deepEqual(win.calls.loadURL, [
    `http://127.0.0.1:8899/?import=${encodeURIComponent(RUNBOOK)}`,
  ]);
  assert.equal(linker.hasPending(), false);
  linker.drain(win); // second drain is a no-op
  assert.equal(win.calls.loadURL.length, 1);
});

test('cold-launch race: open-url before backendUrl resolves still lands', () => {
  // regression: the old code rendered dest eagerly and stored the
  // literal string "null/?import=…" when backendUrl was not set yet.
  let backendUrl = null;
  const linker = createDeepLinker({ getBackendUrl: () => backendUrl });
  const win = fakeWindow(); // window may even exist already
  linker.handle(LINK, win);
  assert.deepEqual(win.calls.loadURL, []);      // nothing navigated yet
  assert.equal(linker.hasPending(), true);
  backendUrl = 'http://127.0.0.1:8899';          // worker finishes booting
  linker.drain(win);
  assert.deepEqual(win.calls.loadURL, [
    `http://127.0.0.1:8899/?import=${encodeURIComponent(RUNBOOK)}`,
  ]);
});

test('queued install drains through navigate with its action', () => {
  let backendUrl = null;
  const seen = [];
  const linker = createDeepLinker({
    getBackendUrl: () => backendUrl,
    navigate: (w, dest, action) => seen.push({ dest, action }),
  });
  linker.handle(INSTALL, undefined); // cold launch via the scheme
  assert.equal(linker.hasPending(), true);
  backendUrl = 'http://127.0.0.1:8899';
  linker.drain(fakeWindow());
  assert.deepEqual(seen, [{
    dest: 'http://127.0.0.1:8899/?hub-window=1&pack=rudra%2Fadmet',
    action: { kind: 'install', pkg: 'rudra/admet' },
  }]);
});

test('ignores foreign links without queueing or throwing', () => {
  const linker = createDeepLinker({ getBackendUrl: () => 'http://127.0.0.1:8899' });
  const win = fakeWindow();
  assert.equal(linker.handle('sorcery://other?url=https://x/y', win), false);
  assert.equal(linker.handle('sorcery://install?pkg=bad', win), false);
  assert.equal(linker.handle('garbage', win), false);
  assert.deepEqual(win.calls.loadURL, []);
  assert.equal(linker.hasPending(), false);
});

test('latest link wins — a second action replaces the queued one', () => {
  const linker = createDeepLinker({ getBackendUrl: () => 'http://127.0.0.1:8899' });
  linker.handle('sorcery://import?url=https%3A%2F%2Flabs%2Fa');
  linker.handle('sorcery://install?pkg=owner%2Fpack');
  const win = fakeWindow();
  linker.drain(win);
  assert.deepEqual(win.calls.loadURL, [
    'http://127.0.0.1:8899/?hub-window=1&pack=owner%2Fpack',
  ]);
});

test('drain stays queued when the backend never came up', () => {
  const linker = createDeepLinker({ getBackendUrl: () => null });
  linker.handle(LINK, undefined);
  const win = fakeWindow();
  linker.drain(win); // backend dead — keep the link for a later drain
  assert.deepEqual(win.calls.loadURL, []);
  assert.equal(linker.hasPending(), true);
});
