/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import React, { Component, useEffect, useRef, useState } from 'react';
import { apiBase, authToken } from '@/lib/api';

interface HiGlassViewerProps {
  /** hglib viewconf — treated as read-only input (cloned before any per-run edits). */
  viewconf: Record<string, unknown>; className?: string; height?: number | string
  /** Saved per-view domains — restored as initialXDomain/initialYDomain. */
  viewState?: Record<string, { xDomain?: number[]; yDomain?: number[] }> | null;
  /** Fired (debounced) whenever a view's visible region changes. */
  onViewStateChange?: (state: Record<string, { xDomain?: number[]; yDomain?: number[] }>) => void;
}

declare global { interface Window { hglib?: any; __hg_boot?: Promise<void>; React17?: any; ReactDOM17?: any; PIXI?: any } }

/* Every asset hglib needs is vendored under public/higlass/ — the viewer
 * runs offline and inside packaged Electron builds, so no CDN calls.
 * Pinning matters: hglib 2.2.3's UMD build only works against the
 * React 17 runtime, which is why react/react-dom load into window
 * globals ahead of pixi and the hglib bundle itself. */
const HIGLASS_BUNDLES = [
  { src: "/higlass/react.production.min.js", lib: "react@17.0.2" },
  { src: "/higlass/react-dom.production.min.js", lib: "react-dom@17.0.2" },
  { src: "/higlass/pixi.min.js", lib: "pixi.js@6.5.10" },
  { src: "/higlass/hglib.min.js", lib: "higlass@2.2.3" },
] as const;

/* The <script> tag doubles as the dedup record: the first mount creates
 * it, later mounts attach to it. `data-state="done"` marks a bundle
 * that has already executed. */
function injectBundle(src: string): Promise<void> {
  const prior = document.querySelector<HTMLScriptElement>(`script[src="${src}"]`);
  if (prior?.dataset.state === "done") return Promise.resolve();
  return new Promise<void>((ok, fail) => {
    const el =
      prior ??
      Object.assign(document.createElement("script"), {
        src,
        crossOrigin: "anonymous",
      });
    el.addEventListener("load", () => { el.dataset.state = "done"; ok(); }, { once: true });
    el.addEventListener("error", () => fail(new Error(`vendored bundle failed: ${src}`)), { once: true });
    if (!prior) document.head.appendChild(el);
  });
}

/* hglib binds whichever window.React/window.ReactDOM it finds at load
 * time into its own React 17 tree — the app's React 18 globals would
 * break it. So: park the app's globals, run the bundle chain (React 17
 * installs itself on window and hglib captures it), then put the app's
 * globals back. Runs once per page via the __hg_boot latch. */
function stashReactGlobals(): () => void {
  const w = window as unknown as Record<string, unknown>;
  const keys = ["React", "ReactDOM", "ReactDOMClient"] as const;
  const stashed = keys.map((k) => [k, w[k]] as const);
  return () => { for (const [k, v] of stashed) if (v !== undefined) w[k] = v };
}

function hglibReady(): boolean {
  return Boolean(window.hglib?.viewer);
}

function ensureHglib(): Promise<void> {
  if (hglibReady()) return Promise.resolve();
  window.__hg_boot ??= (async () => {
    const unstash = stashReactGlobals();
    try {
      for (const { src } of HIGLASS_BUNDLES) await injectBundle(src);
    } finally {
      unstash();
    }
    if (!hglibReady()) {
      window.__hg_boot = undefined;
      throw new Error("hglib bundles ran but window.hglib.viewer never appeared");
    }
  })();
  return window.__hg_boot;
}

// Tracks the backend registered with the local tile server carry this
// sentinel as `server` (see backend/app/routes/higlass.py). hglib builds
// tile URLs as `${server}/tileset_info|tiles` with no auth header channel,
// so the session token rides in the path — same credential as the ?token=
// downloads. Remote servers (higlass.io et al.) pass through untouched.
const LOCAL_TILE_SERVER = 'sorcery-tileserver';

function prepareViewconf(viewconf: Record<string, unknown>): Record<string, unknown> {
  // Deep-copy so per-run tweaks (initialXDomain etc.) never mutate the
  // caller's spec.
  const cleaned = JSON.parse(JSON.stringify(viewconf));
  const token = authToken.get();
  const views = (cleaned as { views?: Array<{ tracks?: Record<string, unknown[]> }> })?.views;
  if (token && Array.isArray(views)) {
    for (const v of views) {
      for (const list of Object.values(v?.tracks ?? {})) {
        if (!Array.isArray(list)) continue;
        for (const t of list as Array<{ server?: string }>) {
          if (t?.server === LOCAL_TILE_SERVER) {
            t.server = `${apiBase()}/api/higlass/s/${token}`;
          }
        }
      }
    }
  }
  return cleaned;
}

/* Whole-hg38 span — used when neither the spec nor a saved view pins a
 * starting region. */
const FULL_SPAN = [0, 3_099_922_541] as const;

type ConfView = Record<string, any> & { uid?: string };

/* Write saved domains (or the full-span default) onto each view, and
 * strip zoomLimits so nothing clamps the restored region. */
function applySavedDomains(
  conf: { views?: ConfView[] },
  saved: HiGlassViewerProps["viewState"],
): void {
  for (const v of conf.views ?? []) {
    const prior = v?.uid ? saved?.[v.uid] : undefined;
    if (prior?.xDomain) v.initialXDomain = prior.xDomain;
    if (prior?.yDomain) v.initialYDomain = prior.yDomain;
    if (!(v.initialXDomain || v.initialYDomain)) {
      v.initialXDomain = v.initialYDomain = [...FULL_SPAN];
    }
    if ("zoomLimits" in v) delete v.zoomLimits;
  }
}

// Error boundary — catches errors thrown by HiGlass's internal React 17
// render tree (e.g. when fetchTilesetInfo rejects with "Failed to fetch").
class HiGlassErrorBoundary extends Component<
  { children: React.ReactNode; onError: (msg: string) => void },
  { hasError: boolean }
> {
  state = { hasError: false };

  static getDerivedStateFromError() {
    return { hasError: true };
  }

  componentDidCatch(error: Error) {
    this.props.onError(error?.message || String(error));
  }

  render() {
    if (this.state.hasError) return null;
    return this.props.children;
  }
}

export const HiGlassViewer: React.FC<HiGlassViewerProps> = ({ viewconf, className, height = 400, viewState, onViewStateChange }) => {
  const hostRef = useRef<HTMLDivElement>(null);
  const mountRef = useRef<HTMLDivElement | null>(null);
  const hgRef = useRef<any>(null);
  const [busy, setBusy] = useState(true);
  const [err, setErr] = useState<string | null>(null);

  /* Rebuild the scene only when the viewconf's *content* changes —
   * keying on the prop object itself would tear down and recreate the
   * PIXI scene on every parent re-render. */
  const confKey = JSON.stringify(viewconf);

  useEffect(() => {
    const host = hostRef.current;
    if (!host || !viewconf) return;

    let stale = false;
    const teardowns: Array<() => void> = [];

    /* hglib's inner React 17 tree calls fetchTilesetInfo() during
     * render; when the tile server is down that rejection reaches the
     * app as an unhandledrejection and crashes the surrounding render.
     * Trap it here and surface a normal error state instead. */
    const trapTileRejection = (e: PromiseRejectionEvent) => {
      const msg = e?.reason?.message || String(e?.reason || '');
      if (!/Failed to fetch|NetworkError|tileset_info/.test(msg)) return;
      e.preventDefault();
      if (!stale) {
        setErr('The tile server is unreachable, so HiGlass cannot fetch tracks — is the backend running?');
        setBusy(false);
      }
    };
    window.addEventListener('unhandledrejection', trapTileRejection);
    teardowns.push(() => window.removeEventListener('unhandledrejection', trapTileRejection));

    void (async () => {
      try {
        await ensureHglib();
        if (stale || !hostRef.current || !window.hglib) return;

        const conf = prepareViewconf(viewconf) as { views?: ConfView[] };
        applySavedDomains(conf, viewState);

        /* hglib renders into a plain div we own — give it an explicit
         * fill plus a floor so it can't collapse inside a flex node */
        const mountEl = document.createElement('div');
        Object.assign(mountEl.style, {
          width: "100%",
          height: "100%",
          minWidth: "300px",
          minHeight: "200px",
        });
        host.appendChild(mountEl);
        mountRef.current = mountEl;
        teardowns.push(() => mountEl.parentNode?.removeChild(mountEl));

        const hg = await window.hglib.viewer(mountEl, conf, { bounded: true });
        hgRef.current = hg;

        /* persist the focused region (debounced) so a reopened view
         * restores where the user left it */
        if (onViewStateChange && hg?.on) {
          let debounce: ReturnType<typeof setTimeout> | undefined;
          const report = () => {
            clearTimeout(debounce);
            debounce = setTimeout(() => {
              try {
                const loc = hg.getLocation?.();
                if (!loc) return;
                const patch: Record<string, { xDomain?: number[]; yDomain?: number[] }> = {};
                for (const [uid, pos] of Object.entries<any>(loc)) {
                  patch[uid] = { xDomain: pos?.xDomain, yDomain: pos?.yDomain };
                }
                onViewStateChange(patch);
              } catch { /* transient while a view is mid-removal */ }
            }, 600);
          };
          try {
            const uids = (conf.views ?? []).map((v) => v?.uid).filter(Boolean) as string[];
            if (uids.length) uids.forEach((u) => hg.on('location', report, u));
            else hg.on('location', report);
          } catch { /* hglib without view-scoped location events */ }
        }

        /* wheel/contextmenu must stay inside the viewer — they would
         * otherwise bubble up and pan or zoom the node canvas */
        const input = new AbortController();
        host.addEventListener('contextmenu', (e) => e.stopPropagation(), { signal: input.signal });
        host.addEventListener('wheel', (e) => { e.preventDefault(); e.stopPropagation(); }, { signal: input.signal, passive: false });
        teardowns.push(() => input.abort());

        /* hglib doesn't watch its own box — poke it to relayout when
         * the container changes size */
        const ro = new ResizeObserver(() => hgRef.current?.refresh?.());
        ro.observe(host);
        teardowns.push(() => ro.disconnect());

        setBusy(false);
      } catch (e) {
        console.error('[higlass-viewer] mount failed:', e);
        if (!stale) {
          setErr(e instanceof Error ? e.message : String(e));
          setBusy(false);
        }
      }
    })();

    return function teardown() {
      stale = true;
      for (const t of teardowns) { try { t(); } catch {} }
      try { hgRef.current?.destroy?.(); } catch {}
      hgRef.current = mountRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- confKey stands in for the viewconf content
  }, [confKey]);

  if (err) {
    return (
      <div className={`p-3 rounded-md border-destructive/20 bg-destructive/5 text-xs text-destructive border ${className || ''}`}>
        HiGlass could not start: {err}
      </div>
    );
  }

  const frameStyle: React.CSSProperties = {
    position: "relative",
    overflow: "hidden",
    width: "100%",
    height: typeof height === "string" ? height : `${height}px`,
    minHeight: 200,
  };

  return (
    <div className={`relative border border-border bg-background rounded-md ${className || ''}`} style={frameStyle}>
      {busy && (
        <div className="z-10 absolute inset-0 flex items-center justify-center text-muted-foreground text-xs">
          Preparing HiGlass…
        </div>
      )}
      <HiGlassErrorBoundary onError={(msg) => { setErr(msg); setBusy(false); }}>
        <div ref={hostRef} style={{ width: '100%', height: '100%', overflow: 'hidden' }} />
      </HiGlassErrorBoundary>
    </div>
  );
};

export default HiGlassViewer;
