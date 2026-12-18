/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* sorcery:// deep-link routing for the Electron shell.
 *
 *   sorcery://import?url=<runbook-url>   hub's "Open in Studio"
 *   sorcery://install?pkg=<owner/name>   hub's "Install in Studio"
 *
 * The OS delivers links as a macOS 'open-url' event, as argv on
 * Windows/Linux (cold launch AND second-instance), or queued before
 * the window exists. Only these two shapes are accepted — import
 * requires an http(s) target, install an owner/name pack id.
 *
 * A link can arrive while backendUrl is still null (open-url fires
 * before the worker finishes boot) or before mainWindow exists —
 * those are QUEUED as the parsed action and resolved lazily by
 * drain(). Storing a pre-rendered destination instead was the
 * cold-launch bug: it baked "null/?import=…" into pendingDeepLink.
 *
 * Kept Electron-free like updater.js — node --test
 * scripts/electron/deeplink.test.js covers it with fakes. */
'use strict';

/* raw deep link → { kind, ... } action, or null when the link isn't
 * one we should act on (foreign scheme/host, missing or malformed
 * params). Returns the ACTION, never a rendered dest. */
function parseDeepLink(raw) {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'sorcery:') return null;
    if (u.hostname === 'import') {
      const target = u.searchParams.get('url');
      if (!target || !/^https?:\/\//.test(target)) return null;
      return { kind: 'import', url: target };
    }
    if (u.hostname === 'install') {
      const pkg = u.searchParams.get('pkg');
      // pack ids are "owner/name" — anything else can't route to a
      // detail view, so it drops rather than navigating somewhere odd
      if (!pkg || !/^[\w][\w.-]*\/[\w][\w.-]*$/.test(pkg)) return null;
      return { kind: 'install', pkg };
    }
    return null;
  } catch {
    return null;
  }
}

/* Action → the renderer URL. import goes at the workbench's ?import=
 * handler in the SAME window; install is the standalone hub window
 * (?hub-window=1&pack=…) — the shell opens it as a detached child so
 * the workbench underneath is never reloaded. */
function deepLinkDest(backendUrl, action) {
  if (action.kind === 'install') {
    return `${backendUrl}/?hub-window=1&pack=${encodeURIComponent(action.pkg)}`;
  }
  return `${backendUrl}/?import=${encodeURIComponent(action.url)}`;
}

/* Stateful router: getBackendUrl() may return null (worker still
 * booting); navigate(win, url) defaults to win.loadURL(url). */
function createDeepLinker({ getBackendUrl, navigate }) {
  const go = navigate || ((win, url) => win.loadURL(url));
  let pending = null;

  function tryShow(win, action) {
    const base = getBackendUrl();
    if (!win || !base) return false;
    if (win.isMinimized && win.isMinimized()) win.restore();
    if (win.focus) win.focus();
    go(win, deepLinkDest(base, action), action);
    return true;
  }

  return {
    /* feed every delivery channel through here; true when the link was
     * a well-formed action (whether shown now or queued). */
    handle(raw, win) {
      const action = parseDeepLink(raw);
      if (!action) return false;
      if (!tryShow(win, action)) pending = action;
      return true;
    },
    /* call once the window's first load finishes; no-op unless a link
     * arrived early AND the backend url is known by then. */
    drain(win) {
      if (pending === null) return;
      const action = pending;
      if (tryShow(win, action)) pending = null;
    },
    hasPending() {
      return pending !== null;
    },
  };
}

module.exports = { parseDeepLink, deepLinkDest, createDeepLinker };
