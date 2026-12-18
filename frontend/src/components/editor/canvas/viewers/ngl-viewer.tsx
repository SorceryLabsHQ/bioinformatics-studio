/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Info, Loader2, X } from 'lucide-react';
import { api, apiBase, authToken } from '@/lib/api';
import { useResolvedMode } from '@/lib/appearance';
import { PortalContainerProvider } from '@/components/ui/portal-container';
import { SequenceDock } from './ngl/sequence-dock';
import { ViewerPanel } from './ngl/viewer-panel';
import { ViewerToolbar } from './ngl/toolbar';
import { ACCENT, accentValue, sceneBackground, styleStageTooltip, type SceneBg } from './ngl/theme';
import { AUTO_EXTRAS } from './ngl/constants';
import { LOOKS, STAGE_DEFAULTS, isLook, type Look } from './ngl/look';
import { DEFAULT_SITE_TYPES, isSiteSurface, normalizeSiteTypes, siteContactParams } from './ngl/interactions';
import { measureArity, measureParam, type MeasureKind } from './ngl/measure';
import { interfacesToCsv, isValidPdbId, normalizePdbId, seqSeleString } from './ngl/model';
import { interfaceRows, rowToHit } from './ngl/contacts';
import { nglViewerCall, nglViewerState, type NglAgentDeps } from './ngl/agent';
import { LigNetwork } from './ngl/lig-network';
import { addContactShape, itemForSele, parseAnnotations, type ProlifAnnotations } from './ngl/prolif';
import { useSurface } from '@/lib/studio';
import type {
  CustomSelection,
  InterfaceHit,
  Measurement,
  NGLStructureEntry,
  NglController,
  PanelTab,
  SeqResidue,
  SeqSel,
  ViewerItem,
} from './ngl/types';

/** file_path → fetchable URL. The default resolver serves
 *  workspace-relative paths through the files API's raw endpoint;
 *  a caller that knows the workspace id injects a bound one. */
export type FileUrlResolver = (path: string) => string | null;

/* Node output spec: a `structures` list, or the older flat shape where
 * one structure sits on the top-level fields. Everything else passes
 * through. */
interface NGLSpec {
  [field: string]: unknown; structures?: NGLStructureEntry[]
  file_url?: string; file_type?: string; representations?: string[];
}

/** Persisted view: camera + per-structure display state + scene settings. */
export interface NGLViewState {
  orientation?: number[];
  items?: (Pick<NGLStructureEntry, 'name' | 'representation' | 'color_scheme' | 'visible' | 'sites_on' | 'site_compound' | 'site_types' | 'site_surface' | 'filter_sele' | 'auto_extras'>)[];
  scene_bg?: string;
  clip?: number;
  look?: string;
}

interface NGLViewerProps {
  spec: NGLSpec; className?: string; height?: number | string
  title?: string; // e.g. "pipeline.flow — NGL Viewer", used for the standalone window
  /** Saved camera orientation (Matrix4 elements) — restored after load. */
  viewState?: NGLViewState | null;
  /** Fired whenever the camera or display state changes — persist into block attrs. */
  onViewStateChange?: (state: NGLViewState) => void;
  /** workspace file_path → URL; default: files API raw endpoint for
   *  the workspace the caller binds (node layer supplies it). */
  resolveFileUrl?: FileUrlResolver;
  /** workspace id — resolves file_path entries; also carried into the
   *  pop-out window so it can resolve them without the opener. */
  ws?: string;
  /** stable id for the agent surface (`ngl:<viewerId>`); callers that
   *  know a node/block id pass it so ops address the right viewer.
   *  Omitted → an auto id discoverable via studioControl("list"). */
  viewerId?: string;
}

declare global { interface Window { NGL?: any } }

/* NGL ships as a fully bundled UMD in public/ — one script tag, zero
 * CDN. `nglBoot` latches the load so concurrent mounts share it. */
const NGL_BUNDLE_SRC = '/ngl.umd.js';

let nglInstanceSeq = 0;
let nglBoot: Promise<void> | null = null;

const nglReady = (): boolean => Boolean(window.NGL?.Stage);

function injectNglBundle(): Promise<void> {
  let tag = document.querySelector<HTMLScriptElement>(`script[src="${NGL_BUNDLE_SRC}"]`);
  if (tag?.dataset.ready === '1') return Promise.resolve();
  // a tag that already errored is dead weight — its events fired once
  // and never will again, so attaching listeners to it hangs forever
  if (tag?.dataset.failed === '1') { tag.remove(); tag = null; }
  tag ??= document.head.appendChild(
    Object.assign(document.createElement('script'), { src: NGL_BUNDLE_SRC })
  );
  return new Promise<void>((ok, fail) => {
    tag.addEventListener('load', () => { tag.dataset.ready = '1'; ok(); }, { once: true });
    tag.addEventListener('error', () => {
      tag.dataset.failed = '1';
      fail(new Error(`NGL bundle failed: ${NGL_BUNDLE_SRC}`));
    }, { once: true });
  });
}

function ensureNGL(): Promise<void> {
  if (nglReady()) return Promise.resolve();
  if (!nglBoot) {
    nglBoot = injectNglBundle().then(() => {
      if (!nglReady()) throw new Error('NGL bundle executed without defining window.NGL.Stage');
    });
    // never latch a rejection — one transient failure at first mount
    // (backend still booting, window opened during a restart) would
    // otherwise fail EVERY viewer for the life of this window, since
    // the shared promise stays rejected. dropping the latch lets the
    // next mount re-inject and retry.
    nglBoot.catch(() => { nglBoot = null; });
  }
  return nglBoot;
}

/* Normalize the spec into a list of entries: `structures` wins, then
 * the legacy flat file_url shape, else nothing to load. */
function specToEntries(spec: NGLSpec): NGLStructureEntry[] {
  if (spec?.structures?.length) return spec.structures;
  if (!spec?.file_url) return [];
  return [{
    file_url: spec.file_url,
    file_type: spec.file_type,
    representation: spec.representations?.[0] || 'cartoon',
  }];
}

// Resolve an entry to a fetchable URL:
//  1. file_url   — already a URL (rcsb/http or a pre-registered link)
//  2. file_path  — workspace-relative path; served via the files API
//                  raw endpoint (caller binds the workspace id)
//  3. pdb_id     — fetch straight from RCSB
/** NGL `ext` hint — 'auto'/missing means "infer it": the source path's
 * suffix wins (workspace raw URLs hide the filename in a query param,
 * so NGL can't sniff it off the fetch URL). */
function entryExt(st: NGLStructureEntry, url: string): string | undefined {
  if (st.file_type && st.file_type !== 'auto') return st.file_type;
  const src = st.file_path || st.file_url || url;
  const m = /\.([A-Za-z0-9]+)(?:[?#]|$)/.exec(src);
  return m ? m[1].toLowerCase() : undefined;
}

function resolveEntryUrl(entry: NGLStructureEntry, resolveFile?: FileUrlResolver): string | null {
  if (entry.file_url) return entry.file_url;
  if (entry.file_path) {
    return resolveFile?.(entry.file_path) ?? null;
  }
  if (entry.pdb_id) {
    return `https://files.rcsb.org/download/${entry.pdb_id.toUpperCase()}.pdb`;
  }
  return null;
}

/** The node layer binds its workspace — one function so the standalone
 *  window can reuse the same mapping. */
export function workspaceFileUrl(ws: string): FileUrlResolver {
  return (p) =>
    `${apiBase()}/api/files/${encodeURIComponent(ws)}/raw?path=${encodeURIComponent(p)}`;
}

/** /raw requires a bearer token NGL's own fetch never sends — pull
 *  same-origin files-api URLs ourselves and hand NGL a Blob. Public
 *  URLs (rcsb etc.) go straight through. */
async function authAwareSource(url: string): Promise<string | Blob> {
  if (!url.startsWith(`${apiBase()}/`)) return url;
  const token = authToken.get();
  const res = await fetch(url, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (!res.ok) throw new Error(`fetch failed (${res.status})`);
  return res.blob();
}

function reprParams(entry: NGLStructureEntry, colorScheme: string, filterSele?: string, material?: Record<string, unknown>): Record<string, unknown> {
  // the look's material is a floor, not an override: explicit spec
  // options and the picked color scheme still win over it
  const params: Record<string, unknown> = { ...material, ...(entry.options || {}) };
  if (colorScheme && colorScheme !== 'default') params.colorScheme = colorScheme;
  if (filterSele) params.sele = filterSele;
  return params;
}

export const NGLViewer: React.FC<NGLViewerProps> = ({ spec, className, height = 400, title, viewState, onViewStateChange, resolveFileUrl: resolveFileUrlProp, ws, viewerId }) => {
  const resolveFileUrl = useMemo(() => resolveFileUrlProp ?? (ws ? workspaceFileUrl(ws) : undefined), [resolveFileUrlProp, ws]);
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const [wrapperEl, setWrapperEl] = useState<HTMLDivElement | null>(null);
  const setWrapper = useCallback((el: HTMLDivElement | null) => {
    wrapperRef.current = el;
    setWrapperEl(el);
  }, []);
  const stageHostRef = useRef<HTMLDivElement>(null);
  const stageBox = useRef<any>(null);
  const itemsRef = useRef<ViewerItem[]>([]);
  const keyCounter = useRef(0);
  const customsRef = useRef<CustomSelection[]>([]);
  const customId = useRef(0);
  const measurementsRef = useRef<Measurement[]>([]);
  const measureSeq = useRef(0);
  const measureRef = useRef<{ on: boolean; kind: MeasureKind; picks: { item: ViewerItem; index: number }[] }>({ on: false, kind: 'distance', picks: [] });
  const interfacesRef = useRef<InterfaceHit[]>([]);
  /* ProLIF annotation state — the Shape component holding all 3D
   * contact cylinders, the residue-highlight reprs for the current
   * selection, and the selected residue label (badge ↔ 3D sync) */
  const annShapeRef = useRef<any>(null);
  const annReprsRef = useRef<{ item: ViewerItem; repr: any }[]>([]);
  const [selRes, setSelRes] = useState<string | null>(null);
  const selResRef = useRef<string | null>(null);
  selResRef.current = selRes;

  const [busy, setBusy] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [, setTick] = useState(0);
  const [panelOpen, setPanelOpen] = useState(false);
  const [tab, setTab] = useState<PanelTab>('scene');
  const [seqOpen, setSeqOpen] = useState(false);
  const [activeKey, setActiveKey] = useState<number | null>(null);
  const [interfacesSearched, setInterfacesSearched] = useState(false);
  const [spinOn, setSpinOn] = useState(false);
  const spinRef = useRef(spinOn);
  spinRef.current = spinOn;
  const [rockOn, setRockOn] = useState(false);
  const rockRef = useRef(rockOn);
  rockRef.current = rockOn;
  // the app's own resolved light/dark (Settings → Appearance, incl. "system")
  const appDark = useResolvedMode() === 'dark';
  const appDarkRef = useRef(appDark);
  appDarkRef.current = appDark;
  const [sceneBg, setSceneBg] = useState<SceneBg>(() => (viewState?.scene_bg as SceneBg) || 'theme');
  const sceneBgRef = useRef(sceneBg);
  sceneBgRef.current = sceneBg;
  // saved view state wins over the spec's own look; neither → flat
  const [look, setLookState] = useState<Look>(() =>
    isLook(viewState?.look) ? viewState.look : isLook(spec?.look) ? spec.look : 'flat');
  const lookRef = useRef(look);
  lookRef.current = look;
  const [measureOn, setMeasureOn] = useState(false);
  const [measureKind, setMeasureKindState] = useState<MeasureKind>('distance');
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [globalRepr, setGlobalRepr] = useState('cartoon');
  const [globalColor, setGlobalColor] = useState('default');
  const [pdbLoading, setPdbLoading] = useState(false);
  const [clip, setClip] = useState(viewState?.clip ?? 0);
  const vsRef = useRef<NGLViewState>(viewState || {});
  const onVsRef = useRef(onViewStateChange);
  onVsRef.current = onViewStateChange;
  const settledRef = useRef(false);
  const baselineRef = useRef<string | null>(null);
  const emitView = (patch: NGLViewState) => {
    vsRef.current = { ...vsRef.current, ...patch };
    onVsRef.current?.(vsRef.current);
  };
  const [finding, setFinding] = useState(false);

  const bump = () => setTick((t) => t + 1);
  const flash = (msg: string) => {
    setNotice(msg);
    window.setTimeout(() => setNotice((n) => (n === msg ? null : n)), 5000);
  };

  // Structure nodes emit a `structures` list; older specs carry a single
  // flat file_url — normalize both into entries.
  const structures: NGLStructureEntry[] = specToEntries(spec);

  const annotations: ProlifAnnotations | null = useMemo(
    () => parseAnnotations(spec?.annotations),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the serialized payload, not the object
    [JSON.stringify(spec?.annotations ?? null)]
  );
  const annRef = useRef(annotations);
  annRef.current = annotations;
  const [netOpen, setNetOpen] = useState(false);
  const netOpenRef = useRef(netOpen);
  netOpenRef.current = netOpen;
  /* the backend's inline fingerprint degrades to a note instead of
   * failing the scene — surface it once (missing prolif env, no
   * interactions found, …) */
  const annError = typeof spec?.annotations_error === "string" ? spec.annotations_error : null;
  const annErrorRef = useRef<string | null>(null);
  useEffect(() => {
    if (annError && annError !== annErrorRef.current) {
      annErrorRef.current = annError;
      flash(annError);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- flash once per distinct annotation error
  }, [annError]);

  const structuresKey = JSON.stringify({ structures, ann: spec?.annotations ?? null });

  /** atoms matched by a sele — 0 also on a syntax error */
  const countSele = (component: any, sele: string): number => {
    try {
      return component?.structure
        ? component.structure.getAtomSet(new window.NGL.Selection(sele)).toArray().length
        : 0;
    } catch {
      return 0;
    }
  };

  /** badge/pick → 3D: clear the previous residue highlight, add a
   *  ball+stick repr on the annotated selection, and center it.
   *  res null = clear only. */
  const selectAnnRes = (res: string | null, sele: string | null) => {
    for (const { repr } of annReprsRef.current) {
      try { repr.dispose?.(); } catch {}
    }
    annReprsRef.current = [];
    setSelRes(res);
    if (!res || !sele) return;
    const item = itemForSele(itemsRef.current, sele, countSele) as ViewerItem | null;
    if (!item) {
      flash(`${res} isn't in the loaded structures — is the same protein loaded?`);
      return;
    }
    try {
      const repr = item.component.addRepresentation('ball+stick', {
        sele,
        ...LOOKS[lookRef.current].material,
      });
      if (repr) annReprsRef.current.push({ item, repr });
      item.component.autoView?.(sele);
    } catch {}
  };

  /** the auto preset's non-polymer reprs (AUTO_EXTRAS), rebuilt on a
   *  look change so they pick up the current material */
  const applyAutoExtras = (item: ViewerItem) => {
    item.extraReprs = AUTO_EXTRAS
      .filter((e) => countSele(item.component, e.sele) > 0)
      .map((e) => {
        try {
          return item.component.addRepresentation(e.repr, { sele: e.sele, ...LOOKS[lookRef.current].material });
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  };

  const addItem = (component: any, entry: NGLStructureEntry, fallbackName: string) => {
    const item: ViewerItem = {
      key: ++keyCounter.current,
      name: entry.name || entry.pdb_id || fallbackName,
      entry,
      component,
      mainRepr: null,
      siteReprs: [],
      extraReprs: [],
      autoExtras: false,
      visible: entry.visible !== false,
      representation: entry.representation || 'cartoon',
      colorScheme: entry.color_scheme || 'default',
      sitesOn: false,
      siteCompound: entry.site_compound || '',
      siteTypes: normalizeSiteTypes(entry.site_types) ?? [...DEFAULT_SITE_TYPES],
      siteSurface: isSiteSurface(entry.site_surface) ? entry.site_surface : 'hydrophobicity',
      compounds: [],
      chains: [],
      seqSel: null,
      seqReprs: [],
      filterSele: '',
      contactAtoms: new Set<number>(),
      assemblies: [],
      assembly: 'AU',
    };
    // Available biological assemblies (AU, BU1, BU2, UNITCELL, ...)
    try {
      const dict = component.structure.biomolDict || {};
      item.assemblies = Object.keys(dict);
      item.assembly = component.parameters?.defaultAssembly || 'AU';
      if (entry.assembly && item.assemblies.includes(entry.assembly)) {
        item.assembly = entry.assembly;
        component.setDefaultAssembly(entry.assembly);
      }
    } catch {}
    // Enumerate ligand compounds so the panel can scope the binding-site
    // view to a specific one. A ligand residue is uniquely identified by
    // resno+chain (resno + `ligand` keyword when there is no chain).
    try {
      component.structure.eachResidue((r: any) => {
        const chain = r.chainname || '';
        const sele = chain ? `${r.resno}:${chain}` : `${r.resno} and ligand`;
        item.compounds.push({ label: r.qualifiedName(), sele });
      }, new window.NGL.Selection('ligand'));
    } catch {}
    computeContacts(item);
    buildSequenceData(item);
    item.mainRepr = component.addRepresentation(item.representation, reprParams(entry, item.colorScheme, undefined, LOOKS[lookRef.current].material));
    // auto preset: saved view state says whether extras were on screen;
    // a fresh spec gets them when it names no representation itself
    // `auto_preset: true` forces the extras even beside an explicit
    // representation — the node spec always carries one
    item.autoExtras = entry.auto_extras ??
      (entry.auto_preset === true || (entry.auto_preset !== false && !entry.representation));
    if (item.autoExtras) applyAutoExtras(item);
    itemsRef.current = [...itemsRef.current, item];
    return item;
  };

  // Atoms within 5 Å of the active ligand(s) — drives the sequence contact markers.
  const computeContacts = (item: ViewerItem) => {
    try {
      const ligSele = item.siteCompound || 'ligand';
      const bits = item.component.structure.getAtomSetWithinSelection(new window.NGL.Selection(ligSele), 5);
      item.contactAtoms = new Set<number>(bits ? bits.toArray() : []);
    } catch {
      item.contactAtoms = new Set();
    }
  };

  // Polymer residues grouped by chain (deduped across models), with a
  // per-residue flag for ligand contact and a 1-letter code for display.
  const buildSequenceData = (item: ViewerItem) => {
    const struct = item.component.structure;
    const seen = new Set<string>();
    const chainsMap = new Map<string, SeqResidue[]>();
    try {
      struct.eachResidue((r: any) => {
        if (!r.isPolymer()) return;
        const chain = r.chainname || '';
        const key = `${chain}:${r.resno}`;
        if (seen.has(key)) return;
        seen.add(key);
        const letter = r.isProtein()
          ? (r.getResname1 ? r.getResname1() : 'X')
          : (r.resname && r.resname.length > 1 ? r.resname.slice(-1) : (r.resname || 'N'));
        let contact = false;
        for (let ai = r.atomOffset; ai < r.atomOffset + r.atomCount; ai++) {
          if (item.contactAtoms.has(ai)) { contact = true; break; }
        }
        const arr = chainsMap.get(chain) || [];
        arr.push({ resno: r.resno, chain, letter, contact });
        chainsMap.set(chain, arr);
      });
    } catch {}
    item.chains = [...chainsMap.entries()].map(([name, residues]) => ({ name, residues }));
  };

  useEffect(() => {
    const host = stageHostRef.current;
    if (!host) return;
    if (!structures.length) {
      setErr('spec has no structures — wire Structure nodes into this node and re-run');
      return;
    }

    let stale = false;

    const fitStage = () => {
      try { stageBox.current?.handleResize?.() } catch {}
    };
    const sizeWatcher = new ResizeObserver(fitStage);

    void (async () => {
      try {
        await ensureNGL();
        if (stale || !stageHostRef.current || !window.NGL) return;

        const stage = new window.NGL.Stage(host, {
          backgroundColor: sceneBackground(LOOKS[lookRef.current].sceneBg ?? sceneBgRef.current, appDarkRef.current),
        });
        stageBox.current = stage;
        // stage-level look params (fog, lighting, sampling) — flat's
        // empty table leaves every NGL default untouched
        const stageParams = LOOKS[lookRef.current].stage;
        if (Object.keys(stageParams).length) stage.setParameters?.(stageParams);
        sizeWatcher.observe(host);

        /* The hover tooltip is absolutely positioned inside the stage
         * element — but a React Flow node puts a transformed ancestor
         * above it, so absolute coordinates land far off the cursor.
         * Fixed positioning anchors the tooltip to the viewport, where
         * the clientX/clientY NGL reads already point. */
        const tipEl = stage.tooltip as unknown as HTMLElement | undefined;
        if (tipEl != null) {
          styleStageTooltip(tipEl);
          tipEl.style.position = 'fixed';
          tipEl.style.zIndex = '9999';
        }

        // Measurement: in measure mode, clicks accumulate atoms until
        // the active kind's arity — distance 2, angle 3, dihedral 4 —
        // then draw one representation. All atoms must sit on the same
        // structure and be distinct.
        stage.signals.clicked.add((pickingProxy: any) => {
          const m = measureRef.current;
          if (m.on && pickingProxy?.atom) {
            const comp = pickingProxy.component;
            const item = itemsRef.current.find((it) => it.component === comp);
            if (!item) return;
            // a click on a different structure or a repeat atom restarts
            // the pick sequence rather than silently mixing structures
            if (m.picks.some((p) => p.item !== item) || m.picks.some((p) => p.index === pickingProxy.atom.index))
              m.picks = [];
            m.picks.push({ item, index: pickingProxy.atom.index });
            if (m.picks.length >= measureArity(m.kind)) {
              addMeasureRepr(item, m.kind, m.picks.map((p) => p.index));
              m.picks = [];
            }
            bump();
            return;
          }
          // annotation pick sync — clicking an annotated residue's atom
          // in 3D selects its badge in the 2D diagram; empty space clears
          const ann = annRef.current;
          if (!ann || m.on) return;
          const atom = pickingProxy?.atom;
          if (!atom) {
            if (selResRef.current) selectAnnRes(null, null);
            return;
          }
          const label = `${atom.resname ?? ''}${atom.resno ?? ''}${atom.chainname ?? ''}`;
          const row = ann.rows.find((r) => r.residue === label);
          if (row && row.residue !== selResRef.current) {
            selectAnnRes(row.residue, row.sele);
          }
        });

        settledRef.current = false;
        baselineRef.current = null;
        if (clip) stage.setParameters?.({ clipNear: clip });
        let nLoaded = 0;
        for (const raw of structures) {
          const src = resolveEntryUrl(raw, resolveFileUrl);
          if (!src) continue;
          try {
            const component = await stage.loadFile(await authAwareSource(src), {
              ext: entryExt(raw, src) || 'pdb',
            });
            if (stale) return;
            const base = (raw.file_path || raw.file_url || 'structure').split('/').pop() || 'structure';
            const saved = viewState?.items?.find((x) => x.name === (raw.name || raw.pdb_id || base));
            const st = saved ? { ...raw, ...saved } : raw;
            const item = addItem(component, st, base);
            // replay display state carried by a snapshot spec — a
            // send-to-notebook copy reproduces the exact view (sites,
            // filters, hidden structures) the user had on screen
            if (st.filter_sele) {
              item.filterSele = st.filter_sele;
              applyFilter(item, item.filterSele);
            }
            if (st.sites_on) toggleSites(item);
            if (item.visible === false) component.setVisibility(false);
            nLoaded += 1;
          } catch (loadErr) {
            console.warn('[NGLViewer] structure failed:', raw.file_path || raw.file_url, loadErr);
          }
        }

        if (!nLoaded) {
          throw new Error("every structure in the spec failed to load — check the file paths and formats");
        }
        stage.autoView?.();
        // ProLIF annotations → 3D contact cylinders (one Shape component
        // — disposing it clears the layer). The 2D diagram sidebar opens
        // itself when the payload carries a network.
        if (annotations) {
          annShapeRef.current = addContactShape(stage, annotations.rows);
          if (annotations.network) setNetOpen(true);
        }
        // Restore saved camera orientation (focused region/zoom/rotation)
        const restoreOrientation = () => {
          if (viewState?.orientation?.length !== 16) return;
          try {
            const m = stage.viewerControls.getOrientation();
            m.fromArray(viewState.orientation);
            stage.viewerControls.orient(m);
          } catch {}
        };
        restoreOrientation();
        // Persist camera moves (debounced) so reopened views keep focus.
        // Moves caused by load/layout settling are ignored (settledRef) so
        // reopening a notebook can't drift the saved view.
        if (onVsRef.current) {
          let t: any = null;
          stage.viewerControls.signals.changed.add(() => {
            if (!settledRef.current) return;
            clearTimeout(t);
            t = setTimeout(() => {
              try {
                const o = stage.viewerControls.getOrientation();
                emitView({ orientation: Array.from(o.elements) });
              } catch {}
            }, 600);
          });
        }
        if (!stale) {
          setBusy(false);
          bump();
          // The node/panel layout can keep settling after the canvas is
          // created — re-measure once frames have run so the canvas fills
          // the final container size.
          requestAnimationFrame(() => {
            try { if (!stale) stage.handleResize?.(); } catch {}
            setTimeout(() => {
              try { if (!stale) stage.handleResize?.(); } catch {}
              if (!stale) restoreOrientation();
              setTimeout(() => { settledRef.current = true; }, 400);
            }, 250);
          });
        }
      } catch (exc) {
        console.error('[NGLViewer] stage mount failed:', exc);
        if (!stale) {
          setErr(exc instanceof Error ? exc.message : String(exc));
          setBusy(false);
        }
      }
    })();

    return function teardown() {
      stale = true;
      sizeWatcher.disconnect();
      itemsRef.current = [];
      customsRef.current = [];
      measurementsRef.current = [];
      measureRef.current = { on: false, kind: 'distance', picks: [] };
      annReprsRef.current = [];
      annShapeRef.current = null;
      setSelRes(null);
      const gone = stageBox.current;
      stageBox.current = null;
      try { gone?.dispose?.() } catch { /* WebGL context may already be lost */ }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- structuresKey is the spec-content fingerprint
  }, [structuresKey]);

  // Persist display state (representation, colour, binding site, filters,
  // visibility, background, clip). The first post-load snapshot is the
  // baseline, so merely opening a notebook never marks it modified.
  useEffect(() => {
    if (busy || !onVsRef.current) return;
    const snap = JSON.stringify({
      items: itemsRef.current.map((it) => ({
        name: it.name,
        representation: it.representation,
        color_scheme: it.colorScheme,
        visible: it.visible,
        sites_on: it.sitesOn,
        site_compound: it.siteCompound,
        site_types: it.siteTypes,
        site_surface: it.siteSurface,
        filter_sele: it.filterSele,
        auto_extras: it.autoExtras,
      })),
      scene_bg: sceneBg,
      clip,
      look,
    });
    if (baselineRef.current === null) { baselineRef.current = snap; return; }
    if (snap === baselineRef.current) return;
    baselineRef.current = snap;
    emitView(JSON.parse(snap));
  });

  useEffect(() => {
    const onFsChange = () => {
      setIsFullscreen(!!document.fullscreenElement);
      setTimeout(() => { try { stageBox.current?.handleResize(); } catch {} }, 50);
    };
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  /* The canvas needs a relayout whenever its box changes (node resize,
   * fullscreen) — coalesce bursts to one handleResize per frame. */
  useEffect(() => {
    const el = stageHostRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    let raf = 0;
    const nudge = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        try { stageBox.current?.handleResize?.() } catch {}
      });
    };
    const ro = new ResizeObserver(nudge);
    ro.observe(el);
    return () => { cancelAnimationFrame(raf); ro.disconnect(); };
  }, []);

  /* ─── actions ─── */

  const setItemRepresentation = (item: ViewerItem, repr: string) => {
    try {
      if (item.mainRepr) item.component.removeRepresentation(item.mainRepr);
      item.mainRepr = item.component.addRepresentation(repr, reprParams(item.entry, item.colorScheme, item.filterSele, LOOKS[lookRef.current].material));
      item.representation = repr;
    } catch (ex) {
      console.warn('[NGLViewer] representation failed:', ex);
      flash(`Representation "${repr}" failed for ${item.name}`);
    }
    bump();
  };

  const setItemColor = (item: ViewerItem, color: string) => {
    item.colorScheme = color;
    if (item.mainRepr) {
      item.mainRepr.setParameters({ colorScheme: color === 'default' ? undefined : color });
    }
    bump();
  };

  const applyReprAll = (repr: string) => {
    setGlobalRepr(repr);
    itemsRef.current.forEach((it) => setItemRepresentation(it, repr));
  };

  const applyColorAll = (color: string) => {
    setGlobalColor(color);
    itemsRef.current.forEach((it) => setItemColor(it, color));
  };

  const toggleVisible = (item: ViewerItem) => {
    item.visible = !item.visible;
    item.component.setVisibility(item.visible);
    bump();
  };

  const removeItem = (item: ViewerItem) => {
    try { stageBox.current?.removeComponent(item.component); } catch {}
    itemsRef.current = itemsRef.current.filter((it) => it !== item);
    bump();
  };

  // Binding-site / pocket view: atoms within 5 Å of any ligand define the
  // pocket; ligand is drawn ball+stick, the enabled interaction types are
  // shown as contacts, and the pocket surface wraps the pocket residues.
  // null when the structure has no ligands — the caller flashes a notice.
  const buildSiteReprs = (item: ViewerItem): { reprs: any[]; siteSele: string } | null => {
    const NGL = window.NGL;
    const ligSele = item.siteCompound || 'ligand';
    const ligBits = item.component.structure.getAtomSetWithinSelection(new NGL.Selection(ligSele), 5);
    if (!ligBits || ligBits.getSize() === 0) return null;
    const siteSele = ligBits.toSeleString();
    const reprs = [item.component.addRepresentation('ball+stick', { sele: ligSele })];
    if (item.siteTypes.length)
      reprs.push(item.component.addRepresentation('contact', siteContactParams(siteSele, item.siteTypes)));
    if (item.siteSurface !== 'off') {
      reprs.push(item.component.addRepresentation('surface', {
        sele: `${siteSele} and polymer`,
        surfaceType: 'av',
        // gold reads the pocket as a solid patch; hydrophobicity tints it
        ...(item.siteSurface === 'gold'
          ? { colorValue: accentValue(ACCENT.gold, appDarkRef.current), opacity: 0.45 }
          : { colorScheme: 'hydrophobicity', opacity: 0.35 }),
      }));
    }
    return { reprs, siteSele };
  };

  // rebuild the pocket reprs after a type/surface change — off stays off
  const rebuildSiteReprs = (item: ViewerItem) => {
    item.siteReprs.forEach((r) => { try { item.component.removeRepresentation(r); } catch {} });
    item.siteReprs = item.sitesOn ? (buildSiteReprs(item)?.reprs ?? []) : [];
  };

  const toggleSites = (item: ViewerItem) => {
    const NGL = window.NGL;
    if (!item || !NGL) return;
    if (item.sitesOn) {
      item.siteReprs.forEach((r) => { try { item.component.removeRepresentation(r); } catch {} });
      item.siteReprs = [];
      item.sitesOn = false;
      bump();
      return;
    }
    try {
      const built = buildSiteReprs(item);
      if (!built) {
        flash(`No ligands detected in ${item.name} — no binding site to show.`);
        return;
      }
      item.siteReprs = built.reprs;
      item.sitesOn = true;
      item.component.autoView(built.siteSele);
      bump();
    } catch (ex) {
      console.warn('[NGLViewer] binding sites failed:', ex);
      flash(`Could not compute binding sites for ${item.name}`);
    }
  };

  const toggleSiteType = (item: ViewerItem, key: string) => {
    item.siteTypes = item.siteTypes.includes(key)
      ? item.siteTypes.filter((t) => t !== key)
      : [...item.siteTypes, key];
    try { rebuildSiteReprs(item); } catch {}
    bump();
  };

  const setSiteSurface = (item: ViewerItem, s: ViewerItem['siteSurface']) => {
    item.siteSurface = s;
    try { rebuildSiteReprs(item); } catch {}
    bump();
  };

  const setSiteTypes = (item: ViewerItem, types: string[]) => {
    item.siteTypes = normalizeSiteTypes(types) ?? item.siteTypes;
    try { rebuildSiteReprs(item); } catch {}
    bump();
  };

  /* ─── sequence strip ─── */

  const seleOf = (item: ViewerItem): string => seqSeleString(item.seqSel);

  const applyFilter = (item: ViewerItem, sele: string) => {
    try { item.mainRepr?.setSelection(sele); } catch {
      try { item.mainRepr?.setSelection(sele || 'all'); } catch {}
    }
  };

  const seqIsolate = (item: ViewerItem) => {
    const sele = seleOf(item);
    if (!sele) return;
    item.filterSele = sele;
    applyFilter(item, sele);
    bump();
  };

  const seqHighlight = (item: ViewerItem) => {
    const sele = seleOf(item);
    if (!sele) return;
    try {
      item.seqReprs.push(item.component.addRepresentation('spacefill', { sele, colorValue: accentValue(ACCENT.amber, appDarkRef.current) }));
      bump();
    } catch {}
  };

  const seqHide = (item: ViewerItem) => {
    const sele = seleOf(item);
    if (!sele) return;
    item.filterSele = `not (${sele})`;
    applyFilter(item, item.filterSele);
    bump();
  };

  const seqZoom = (item: ViewerItem) => {
    const sele = seleOf(item);
    if (sele) item.component.autoView(sele);
  };

  const seqReset = (item: ViewerItem) => {
    item.filterSele = '';
    applyFilter(item, '');
    item.seqReprs.forEach((r) => { try { item.component.removeRepresentation(r); } catch {} });
    item.seqReprs = [];
    item.seqSel = null;
    bump();
  };

  /* ─── interfaces ─── */

  const findInterfaces = () => {
    setFinding(true);
    let hits: InterfaceHit[] = [];
    try {
      hits = interfaceRows(itemsRef.current, 4.5).map(rowToHit);
    } catch (ex) {
      console.warn('[NGLViewer] interface detection failed:', ex);
    }
    interfacesRef.current = hits;
    setInterfacesSearched(true);
    setFinding(false);
    bump();
    flash(hits.length ? `Found ${hits.length} interface${hits.length > 1 ? 's' : ''}` : 'No interfaces found within 4.5 Å');
  };

  const toggleInterface = (hit: InterfaceHit) => {
    if (hit.shown) {
      hit.reprs.forEach(({ item, repr }) => { try { item.component.removeRepresentation(repr); } catch {} });
      hit.reprs = [];
      hit.shown = false;
    } else {
      try {
        hit.reprs = [
          { item: hit.aItem, repr: hit.aItem.component.addRepresentation('ball+stick', { sele: hit.aSele, colorValue: accentValue(ACCENT.orange, appDarkRef.current) }) },
          { item: hit.bItem, repr: hit.bItem.component.addRepresentation('ball+stick', { sele: hit.bSele, colorValue: accentValue(ACCENT.cyan, appDarkRef.current) }) },
        ];
        hit.shown = true;
        hit.aItem.component.autoView(hit.aSele);
      } catch (ex) {
        console.warn('[NGLViewer] interface display failed:', ex);
      }
    }
    bump();
  };

  const setClipDepth = (v: number) => {
    setClip(v);
    stageBox.current?.setParameters?.({ clipNear: v });
  };

  /* A look is stage params + a material floor under every repr.
   * setParameters only writes the keys it's given, so switching back
   * to flat must write NGL's defaults explicitly — studio's fog would
   * otherwise stay on. Materials reset for free: every main repr and
   * auto extra is rebuilt, so an absent material means stock NGL. */
  const setLook = (next: Look) => {
    if (next === lookRef.current) return;
    lookRef.current = next;
    setLookState(next);
    stageBox.current?.setParameters?.({ ...STAGE_DEFAULTS, ...LOOKS[next].stage });
    itemsRef.current.forEach((it) => {
      setItemRepresentation(it, it.representation);
      it.extraReprs.forEach((r) => { try { it.component.removeRepresentation(r); } catch {} });
      it.extraReprs = [];
      if (it.autoExtras) applyAutoExtras(it);
    });
  };

  const exportInterfacesCsv = () => {
    const hits = interfacesRef.current;
    if (!hits.length) return;
    const blob = new Blob([interfacesToCsv(hits)], { type: 'text/csv' });
    if (window.NGL?.download) {
      window.NGL.download(blob, 'ngl-interfaces.csv');
    } else {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'ngl-interfaces.csv';
      a.click();
      URL.revokeObjectURL(a.href);
    }
    flash(`Exported ${hits.length} interface${hits.length > 1 ? 's' : ''} to CSV`);
  };

  /* ─── superposition ─── */

  // Cα coordinates of the polymer, for RMSD after superposition
  const caRmsd = (sA: any, sB: any): number | null => {
    try {
      const coords = (s: any): number[] => {
        const out: number[] = [];
        s.getView(new window.NGL.Selection('polymer and .CA')).eachAtom((a: any) => {
          out.push(a.x, a.y, a.z);
        });
        return out;
      };
      const a = coords(sA);
      const b = coords(sB);
      const n = Math.min(a.length, b.length);
      if (!n) return null;
      let sum = 0;
      for (let i = 0; i < n; i++) {
        const d = a[i] - b[i];
        sum += d * d;
      }
      return Math.sqrt(sum / (n / 3));
    } catch {
      return null;
    }
  };

  const superposeItems = (aKey: string, bKey: string, alignSeq: boolean) => {
    const a = itemsRef.current.find((i) => String(i.key) === aKey);
    const b = itemsRef.current.find((i) => String(i.key) === bKey);
    if (!a || !b || a === b) {
      flash('Pick two different structures to superpose');
      return;
    }
    const report = () => {
      const rmsd = caRmsd(a.component.structure, b.component.structure);
      flash(
        `Superposed ${a.name} onto ${b.name}` +
        (rmsd != null ? ` · Cα RMSD ≈ ${rmsd.toFixed(2)} Å` : '') +
        ' (re-run node to restore)'
      );
    };
    try {
      a.component.superpose(b.component, alignSeq, '', '');
      report();
    } catch (ex) {
      console.warn('[NGLViewer] sequence-guided superpose failed, retrying CA-only:', ex);
      try {
        a.component.superpose(b.component, false, '', '');
        report();
      } catch (e2) {
        console.warn('[NGLViewer] superpose failed:', e2);
        flash('Superposition failed');
      }
    }
    bump();
  };

  const setItemAssembly = (item: ViewerItem, name: string) => {
    item.assembly = name;
    try {
      item.component.setDefaultAssembly(name);
      item.component.autoView();
    } catch (ex) {
      console.warn('[NGLViewer] set assembly failed:', ex);
    }
    bump();
  };

  const addCustomRepr = (rawSele: string, seleRepr: string): boolean => {
    const sele = rawSele.trim();
    if (!sele) return false;
    const reprs: CustomSelection['reprs'] = [];
    let matched = 0;
    for (const it of itemsRef.current) {
      try {
        // a syntactically-valid sele can still match ZERO atoms —
        // addRepresentation won't throw, so count matches first or the
        // op reports success while highlighting nothing
        const n = it.component?.structure
          ? it.component.structure
              .getAtomSet(new window.NGL.Selection(sele)).toArray().length
          : 0;
        if (!n) continue;
        reprs.push({ item: it, repr: it.component.addRepresentation(seleRepr, { sele }) });
        matched += n;
      } catch (ex) {
        console.warn(`[NGLViewer] sele "${sele}" failed on ${it.name}:`, ex);
      }
    }
    if (matched === 0) {
      flash(`Selection "${sele}" matched nothing or is invalid.`);
      return false;
    }
    customsRef.current = [...customsRef.current, { id: ++customId.current, sele, repr: seleRepr, reprs }];
    bump();
    return true;
  };

  const dropCustomReprs = (c: CustomSelection) =>
    c.reprs.forEach(({ item, repr }) => {
      try { item.component.removeRepresentation(repr); } catch {}
    });

  const removeCustom = (id: number) => {
    const c = customsRef.current.find((x) => x.id === id);
    if (!c) return;
    dropCustomReprs(c);
    customsRef.current = customsRef.current.filter((x) => x.id !== id);
    bump();
  };

  const clearCustomReprs = () => {
    customsRef.current.forEach(dropCustomReprs);
    customsRef.current = [];
    bump();
  };

  /* One repr per measurement — each row in the Analyze list can be
   * deleted on its own. */
  const addMeasureRepr = (item: ViewerItem, kind: MeasureKind, atoms: number[]) => {
    try {
      const repr = item.component.addRepresentation(kind, {
        [measureParam(kind)]: [atoms],
        colorValue: accentValue(ACCENT.sky, appDarkRef.current),
        labelUnit: 'angstrom',
        labelSize: 2.0,
      });
      measurementsRef.current.push({ id: ++measureSeq.current, kind, atoms, item, repr });
    } catch (ex) {
      console.warn('[NGLViewer] measurement failed:', ex);
    }
  };

  const removeMeasurement = (id: number) => {
    const m = measurementsRef.current.find((x) => x.id === id);
    if (!m) return;
    try { m.item.component.removeRepresentation(m.repr); } catch {}
    measurementsRef.current = measurementsRef.current.filter((x) => x.id !== id);
    bump();
  };

  const clearMeasurements = () => {
    measurementsRef.current.forEach(({ item, repr }) => {
      try { item.component.removeRepresentation(repr); } catch {}
    });
    measurementsRef.current = [];
    measureRef.current.picks = [];
    bump();
  };

  const setMeasureKind = (k: MeasureKind) => {
    measureRef.current.kind = k;
    measureRef.current.picks = [];
    setMeasureKindState(k);
    bump();
  };

  const toggleMeasure = () => {
    const next = !measureOn;
    setMeasureOn(next);
    measureRef.current.on = next;
    measureRef.current.picks = [];
    if (next) flash(`Measure mode: click ${measureArity(measureRef.current.kind)} atoms on a structure.`);
  };

  const addPdb = async (rawId: string): Promise<boolean> => {
    const id = normalizePdbId(rawId);
    const stage = stageBox.current;
    if (!id || !stage || !window.NGL) return false;
    if (!isValidPdbId(id)) {
      flash('Invalid PDB ID — expected 4 characters like 1CRN.');
      return false;
    }
    setPdbLoading(true);
    try {
      const component = await stage.loadFile(
        `https://files.rcsb.org/download/${id}.cif`,
        { ext: 'cif' }
      );
      const item = addItem(component, { pdb_id: id, name: id }, id);
      setActiveKey(item.key);
      component.autoView();
      bump();
      return true;
    } catch (ex) {
      console.warn('[NGLViewer] PDB fetch failed:', ex);
      flash(`Could not fetch PDB ${id} from RCSB.`);
      return false;
    } finally {
      setPdbLoading(false);
    }
  };

  const screenshot = async () => {
    const stage = stageBox.current;
    if (!stage) return;
    try {
      const blob: Blob = await stage.makeImage({ factor: 2, antialias: true, trim: true });
      if (window.NGL?.download) {
        window.NGL.download(blob, 'ngl-structure.png');
      } else {
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'ngl-structure.png';
        a.click();
        URL.revokeObjectURL(url);
      }
    } catch (ex) {
      console.warn('[NGLViewer] screenshot failed:', ex);
    }
  };

  const toggleFullscreen = () => {
    if (!document.fullscreenElement) {
      wrapperRef.current?.requestFullscreen?.();
    } else {
      document.exitFullscreen?.();
    }
  };

  // Pop out — hands the node's whole output spec to a standalone window
  // (?ngl-window=<key>) that renders this same component, so the pop-out
  // has the node's exact toolbar/panels/layout. The workspace id rides
  // along so file_path entries resolve there too; auth is the shared
  // same-origin token.
  const openInNewWindow = () => {
    const key = `ngl-window-spec:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
    try { localStorage.setItem(key, JSON.stringify({ spec, ws, viewerId })); } catch {}
    const winTitle = title || (spec?.title as string) || 'NGL Viewer';
    const url = `${location.origin}/?ngl-window=${encodeURIComponent(key)}&title=${encodeURIComponent(winTitle)}`;
    const api = (window as unknown as { electronAPI?: { openWindow?: (u: string, o?: object) => void } }).electronAPI;
    if (api?.openWindow) api.openWindow(url, { width: 1100, height: 750 });
    else window.open(url, '_blank', 'width=1100,height=750');
  };

  const toggleSpin = () => {
    stageBox.current?.toggleSpin?.();
    setSpinOn((s) => !s);
  };

  const toggleRock = () => {
    stageBox.current?.toggleRock?.();
    setRockOn((s) => !s);
  };

  // The stage background follows the app theme (Settings → Appearance)
  // live; only an explicit "Light"/"Dark" scene override — or a look
  // that pins one, like publication — breaks away.
  useEffect(() => {
    stageBox.current?.setParameters?.({ backgroundColor: sceneBackground(LOOKS[look].sceneBg ?? sceneBg, appDark) });
  }, [appDark, sceneBg, look]);

  const resetView = () => {
    stageBox.current?.autoView?.();
  };

  /* ─── controller + render ─── */

  const setSiteCompound = (it: ViewerItem, sele: string) => {
    it.siteCompound = sele;
    computeContacts(it);
    buildSequenceData(it);
    if (it.sitesOn) {
      // recompute the pocket for the newly picked compound
      it.siteReprs.forEach((r) => { try { it.component.removeRepresentation(r); } catch {} });
      it.siteReprs = [];
      it.sitesOn = false;
      toggleSites(it);
    }
    bump();
  };

  const setSeqSel = (item: ViewerItem, sel: SeqSel | null) => {
    item.seqSel = sel;
    bump();
  };

  const showSequence = (item: ViewerItem) => {
    setActiveKey(item.key);
    setSeqOpen(true);
  };

  /* ─── agent surface (studio_control "call" ops) ─── */

  // one ops adapter per mount; every dep is a live ref getter so the
  // registered surface never sees a stale closure
  const setSpinForAgent = (on: boolean) => {
    if (on === spinRef.current) return;
    stageBox.current?.toggleSpin?.();
    spinRef.current = on;
    setSpinOn(on);
  };
  const setRockForAgent = (on: boolean) => {
    if (on === rockRef.current) return;
    stageBox.current?.toggleRock?.();
    rockRef.current = on;
    setRockOn(on);
  };
  /* the 2D ProLIF diagram is SVG — rasterize it to a PNG blob so the
   * snapshot artifact pipeline can carry it to a vision model */
  const networkPng = async (): Promise<Blob> => {
    const svg = wrapperRef.current?.querySelector<SVGSVGElement>(
      'section[aria-label="Protein–ligand interaction diagram"] svg');
    if (!svg)
      throw new Error(
        '2D ligand network not open — call {op:"panel", open:"network"} first');
    const xml = new XMLSerializer().serializeToString(svg);
    const img = new Image();
    await new Promise<void>((res, rej) => {
      img.onload = () => res();
      img.onerror = () => rej(new Error('network svg rasterize failed'));
      img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(xml)}`;
    });
    const vb = svg.viewBox?.baseVal;
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(vb?.width || svg.clientWidth || 800));
    canvas.height = Math.max(1, Math.round(vb?.height || svg.clientHeight || 600));
    const g = canvas.getContext('2d');
    if (!g) throw new Error('canvas unavailable');
    g.fillStyle = getComputedStyle(wrapperRef.current ?? document.body)
      .backgroundColor || '#ffffff';
    g.fillRect(0, 0, canvas.width, canvas.height);
    g.drawImage(img, 0, 0);
    return await new Promise<Blob>((res, rej) =>
      canvas.toBlob((b) => b ? res(b) : rej(new Error('toBlob failed')),
        'image/png'));
  };
  const uploadSnapshot = async (blob: Blob, name: string) => {
    const att = await api.agentUpload(
      new File([blob], name, { type: 'image/png' }));
    const path = att?.path as string | undefined;
    if (!path) throw new Error('snapshot upload returned no path');
    return { path };
  };
  const addMeasureForAgent = (item: ViewerItem, kind: MeasureKind, groups: number[][]) => {
    groups.forEach((atoms) => addMeasureRepr(item, kind, atoms));
    bump();
  };
  const agentDeps = (): NglAgentDeps => ({
    meta: () => ({
      viewer_id: surfaceId,
      ws,
      title: title || (spec?.title as string) || undefined,
    }),
    stage: () => stageBox.current,
    items: () => itemsRef.current,
    customs: () => customsRef.current,
    interfaces: () => interfacesRef.current,
    sceneBg: () => sceneBgRef.current,
    addCustom: addCustomRepr,
    clearCustoms: clearCustomReprs,
    setFilterSele: (it, sele) => {
      it.filterSele = sele;
      applyFilter(it, sele);
      bump();
    },
    setSpin: setSpinForAgent,
    setRepresentation: setItemRepresentation,
    setColor: setItemColor,
    setVisible: (it, on) => { if (it.visible !== on) toggleVisible(it) },
    setSites: (it, on) => { if (it.sitesOn !== on) toggleSites(it) },
    setSiteCompound,
    setSiteTypes,
    setSiteSurface,
    look: () => lookRef.current,
    setLook,
    addMeasure: addMeasureForAgent,
    clearMeasurements,
    measurementCount: () => measurementsRef.current.length,
    measurements: () => measurementsRef.current,
    annotations: () => annRef.current,
    annotationsError: () => annError,
    setRock: setRockForAgent,
    rocking: () => rockRef.current,
    netOpen: () => netOpenRef.current,
    setNetOpen: (on) => setNetOpen(on),
    networkPng,
    uploadImage: uploadSnapshot,
  });
  const surfaceId = useMemo(
    () => `ngl:${viewerId ?? `viewer-${++nglInstanceSeq}`}`,
    [viewerId]
  );
  useSurface({
    id: surfaceId,
    kind: 'surface',
    label: title || (spec?.title as string) || 'NGL Viewer',
    keywords: ['ngl', 'molecule', 'structure', 'protein', 'viewer', '3d'],
    element: () => wrapperRef.current,
    getState: () => nglViewerState(agentDeps()),
    call: (op, args) => nglViewerCall(agentDeps(), op, args),
  });

  if (err) {
    return (
      <div role="alert" className={`p-3 rounded-md border-destructive/20 bg-destructive/5 text-xs text-destructive border ${className || ''}`}>
        NGL viewer failed: {err}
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

  const items = itemsRef.current;
  const activeItem = items.find((i) => i.key === activeKey) ?? items[0] ?? null;

  const ctl: NglController = {
    items,
    activeKey: activeItem?.key ?? null,
    setActive: setActiveKey,
    addPdb,
    pdbLoading,
    toggleVisible,
    zoomTo: (item) => item.component.autoView(),
    removeItem,
    setRepresentation: setItemRepresentation,
    setColor: setItemColor,
    setAssembly: setItemAssembly,
    setSiteCompound,
    toggleSites,
    toggleSiteType,
    setSiteSurface,
    look,
    setLook,
    globalRepr,
    globalColor,
    applyReprAll,
    applyColorAll,
    clip,
    setClip: setClipDepth,
    customs: customsRef.current,
    addCustom: addCustomRepr,
    removeCustom,
    clearCustoms: clearCustomReprs,
    measureOn,
    toggleMeasure,
    measureKind,
    setMeasureKind,
    measurementCount: measurementsRef.current.length,
    measurements: measurementsRef.current,
    removeMeasurement,
    clearMeasurements,
    superpose: superposeItems,
    finding,
    findInterfaces,
    interfacesSearched,
    interfaces: interfacesRef.current,
    toggleInterface,
    exportInterfacesCsv,
    setSeqSel,
    seqIsolate,
    seqHighlight,
    seqHide,
    seqZoom,
    seqReset,
  };

  return (
    <div
      ref={setWrapper}
      className={`relative rounded-md border border-border bg-background ${className || ''}`}
      style={frameStyle}
    >
      {/* popups portal into this element only while fullscreen — the
          Fullscreen API paints nothing outside it. Otherwise they go to
          <body>: inside a React Flow node a `fixed` popup would be
          positioned against the canvas transform. */}
      <PortalContainerProvider container={isFullscreen ? wrapperEl : null}>
        <div ref={stageHostRef} className="absolute inset-0 min-w-0" />

        {busy && (
          <div
            role="status"
            className="absolute inset-0 z-10 flex items-center justify-center gap-2 bg-background/70 text-xs text-muted-foreground"
          >
            <Loader2 className="size-4 animate-spin" />
            Preparing structure{structures.length > 1 ? `s (${structures.length})` : ''}…
          </div>
        )}

        {!busy && (
          <>
            <ViewerToolbar
              panelOpen={panelOpen}
              onTogglePanel={() => setPanelOpen((v) => !v)}
              sequenceOpen={seqOpen}
              sequenceDisabled={!items.some((i) => i.chains.length > 0)}
              onToggleSequence={() => setSeqOpen((v) => !v)}
              networkOpen={netOpen}
              networkDisabled={!annotations?.network}
              onToggleNetwork={() => setNetOpen((v) => !v)}
              onResetView={resetView}
              spinOn={spinOn}
              onToggleSpin={toggleSpin}
              measureOn={measureOn}
              onToggleMeasure={toggleMeasure}
              rockOn={rockOn}
              onToggleRock={toggleRock}
              sceneBg={sceneBg}
              onSceneBgChange={setSceneBg}
              onScreenshot={screenshot}
              isFullscreen={isFullscreen}
              onToggleFullscreen={toggleFullscreen}
              onPopOut={openInNewWindow}
            />

            {notice && (
              <div
                role="status"
                aria-live="polite"
                className="nodrag absolute top-12 left-2 z-40 flex max-w-[calc(100%-1rem)] items-start gap-1.5 rounded-lg border border-border bg-background/95 px-2.5 py-1.5 text-xs text-foreground shadow-md backdrop-blur"
              >
                <Info className="mt-px size-3.5 shrink-0 text-muted-foreground" />
                <span className="min-w-0">{notice}</span>
              </div>
            )}

            {/* ProLIF 2D interaction diagram — badge click highlights
             * + zooms the residue in 3D; picking an annotated residue
             * in 3D selects its badge here */}
            {netOpen && annotations?.network && (
              <section
                aria-label="Protein–ligand interaction diagram"
                className="nodrag nopan nowheel absolute bottom-2 left-2 z-20 flex flex-col overflow-hidden rounded-lg border border-border bg-background/95 shadow-lg backdrop-blur"
                style={{
                  // content-sized: the diagram's own aspect — cap against
                  // the stage so a wide viewBox can't cover the scene
                  width: `min(${Math.round(annotations.network.viewBox[2])}px, 340px, 48%)`,
                }}
                onKeyDown={(e) => e.stopPropagation()}
              >
                <header className="flex shrink-0 items-center justify-between gap-2 border-b border-border/70 px-3 py-1.5">
                  <h2 className="text-xs font-semibold">
                    Interactions
                    <span className="ml-1.5 font-normal text-muted-foreground">
                      {annotations.rows.length} contacts · {annotations.network.badges.length} residues
                    </span>
                  </h2>
                  <button
                    type="button"
                    aria-label="Close interaction diagram"
                    className="text-muted-foreground hover:text-foreground"
                    onClick={() => setNetOpen(false)}
                  >
                    <X className="size-3.5" />
                  </button>
                </header>
                <LigNetwork
                  network={annotations.network}
                  selected={selRes}
                  onSelect={selectAnnRes}
                />
              </section>
            )}

            {seqOpen && activeItem && activeItem.chains.length > 0 && (
              <SequenceDock
                ctl={ctl}
                item={activeItem}
                panelOpen={panelOpen}
                onClose={() => setSeqOpen(false)}
              />
            )}

            {panelOpen && (
              <ViewerPanel
                ctl={ctl}
                tab={tab}
                onTabChange={setTab}
                onClose={() => setPanelOpen(false)}
                onShowSequence={showSequence}
              />
            )}
          </>
        )}
      </PortalContainerProvider>
    </div>
  );
};

export default NGLViewer;
