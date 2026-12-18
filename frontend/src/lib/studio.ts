/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* `studio_control` — the agent's hands and eyes on IDE chrome
 * (problems/design/UI_CONTROL.md, FRONTEND_TOOL_SURFACE.md).
 *
 * One dispatch: studioControl(action, target, payload). Surfaces
 * (panels/trays/tabs/dialogs) and controls (named elements worth
 * pointing at — "settings.appearance.theme") register declarations;
 * ops resolve targets through the registry and call the component's
 * own handlers — never synthetic events, never DOM queries by css.
 *
 * See:    list | find | state          — what's on screen
 * Look:   open | focus | reveal | highlight | clear_marks
 * Control:toggle | resize | select | split | move | close
 * Stage:  stage — text into an input, never submits
 *
 * Every op returns {ok, target, result|error, state_after} — the
 * agent never re-reads to verify. */

import { useEffect, useRef } from "react"
import { create } from "zustand"
import { useUi, type SettingsSection } from "@/stores/ui"
import { usePanes, type AreaId } from "@/stores/panes"
import { useWorkbench, fileTabId } from "@/lib/workbench"
import { useExplorer } from "@/stores/explorer"

// ---------------------------------------------------------------- types --

export type ControlKind =
  | "toggle" | "select" | "input" | "button" | "menu" | "textarea"

export interface SurfaceDecl {
  id: string
  kind: "panel" | "activity" | "tray" | "tab" | "dialog" | "palette" | "surface"
  label: string
  keywords?: string[]
  /** opening this auto-opens its parent chain first (reveal inside a
   * collapsed panel just works) */
  parent?: string
  /** element to ring on reveal — surfaces without one can't be
   * spotlighted but can still be driven */
  element?: () => HTMLElement | null
  open?: (payload?: Record<string, unknown>) => void | Promise<void>
  close?: () => void
  focus?: () => void
  toggle?: () => void
  select?: () => void
  resize?: (size: number) => void
  getState?: () => Record<string, unknown> | undefined
  /** domain ops beyond the chrome verbs — call(target, {op, ...args}).
   * Surfaces like viewers expose their own op vocabulary through this
   * single channel; the result is returned to the caller as-is. */
  call?: (op: string, args: Record<string, unknown>) => Promise<unknown>
}

export interface ControlDecl {
  /** dotted locator — "settings.appearance.theme"; a public contract */
  id: string
  label: string
  keywords?: string[]
  kind: ControlKind
  /** owning surface — reveal opens this chain */
  surface: string
  element: () => HTMLElement | null
  /** stage(text) target — fields that accept staged input opt in */
  onStage?: (text: string) => void
}

export type StudioErrorCode =
  | "target_not_found" | "target_unmounted" | "ambiguous"
  | "not_supported" | "bad_payload" | "op_failed"

export interface StudioResult {
  ok: boolean
  target?: string
  result?: unknown
  error?: { code: StudioErrorCode; message: string }
  state_after?: Record<string, unknown>
}

export interface Mark {
  controlId: string
  kind: "pulse" | "persist"
  t0: number
}

// -------------------------------------------------------------- registry --

const surfaces = new Map<string, SurfaceDecl>()
const controls = new Map<string, ControlDecl>()

export function registerSurface(d: SurfaceDecl): () => void {
  surfaces.set(d.id, d)
  return () => {
    if (surfaces.get(d.id) === d) surfaces.delete(d.id)
  }
}

export function registerControl(d: ControlDecl): () => void {
  controls.set(d.id, d)
  return () => {
    if (controls.get(d.id) === d) controls.delete(d.id)
  }
}

/** Read a registered surface's live state blob (e.g. `ngl:<id>` →
 *  structures/camera). Null when unmounted or the surface has none. */
export function surfaceState(id: string): Record<string, unknown> | null {
  return (surfaces.get(id)?.getState?.() ?? null) as Record<string, unknown> | null
}

/** test hook — wipe both indexes */
export function _resetRegistry() {
  surfaces.clear()
  controls.clear()
  editorReveal.clear()
  terminalSinks.clear()
}

// ----------------------------------------------------- marks (spotlight) --

interface StudioState {
  marks: Mark[]
  addMark: (m: Omit<Mark, "t0">) => void
  clearMarks: () => void
}

export const useStudio = create<StudioState>((set) => ({
  marks: [],
  addMark: (m) =>
    set((s) => ({
      // one mark per target — a spotlight storm collapses to one ring
      marks: [
        ...s.marks.filter((x) => x.controlId !== m.controlId),
        { ...m, t0: Date.now() },
      ].slice(-8),
    })),
  clearMarks: () => set({ marks: [] }),
}))

// ------------------------------------------------- external live channels --

/** editor tabs register a "scroll to line" handler while mounted —
 * reveal("editor", {line}) routes here (never touches DOM itself) */
const editorReveal = new Map<string, (line: number) => void>()
export function registerEditorReveal(
  tabId: string,
  fn: (line: number) => void
): () => void {
  editorReveal.set(tabId, fn)
  return () => {
    if (editorReveal.get(tabId) === fn) editorReveal.delete(tabId)
  }
}

/** live terminals register their WS send — stage("terminal") types at
 * the prompt WITHOUT a newline; the user presses Enter. The sink
 * reports whether the bytes were actually sent — a just-spawned
 * shell's socket is still CONNECTING and would silently drop input. */
const terminalSinks = new Map<string, (text: string) => boolean>()
export function registerTerminalSink(
  sessionId: string,
  send: (text: string) => boolean
): () => void {
  terminalSinks.set(sessionId, send)
  return () => {
    if (terminalSinks.get(sessionId) === send) terminalSinks.delete(sessionId)
  }
}

/** type into a terminal session's pty — the code toolbar's Run/Format
 * go through this. Waits (bounded) for a freshly-opened tab's socket
 * to come up; false if the text never became sendable. */
export async function sendToTerminal(
  sessionId: string,
  text: string,
  timeoutMs = 4000
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (terminalSinks.get(sessionId)?.(text)) return true
    if (Date.now() > deadline) return false
    await new Promise((r) => setTimeout(r, 100))
  }
}

// ---------------------------------------------------------------- errors --

const err = (code: StudioErrorCode, message: string, target?: string): StudioResult => ({
  ok: false,
  target,
  error: { code, message },
})
const ok = (target: string, result?: unknown, state_after?: Record<string, unknown>): StudioResult => ({
  ok: true,
  target,
  result,
  state_after,
})

// ------------------------------------------------------------------ find --

interface Hit {
  id: string
  label: string
  kind: string
  surface?: string
  score: number
}

function score(query: string, hay: string[]): number {
  const q = query.toLowerCase().trim()
  if (!q) return 0
  const tokens = q.split(/\s+/)
  let s = 0
  for (const t of tokens) {
    for (const h of hay) {
      const l = h.toLowerCase()
      if (l === t) s += 2
      else if (l.includes(t)) s += 1
    }
  }
  return s
}

function findHits(query: string): Hit[] {
  const hits: Hit[] = []
  for (const c of controls.values()) {
    const sc = score(query, [c.id, c.label, ...(c.keywords ?? [])])
    if (sc > 0)
      hits.push({ id: c.id, label: c.label, kind: c.kind, surface: c.surface, score: sc })
  }
  for (const s of surfaces.values()) {
    const sc = score(query, [s.id, s.label, ...(s.keywords ?? [])])
    if (sc > 0)
      hits.push({ id: s.id, label: s.label, kind: s.kind, score: sc })
  }
  return hits.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
}

// ----------------------------------------------------------------- state --

export function studioState(): Record<string, unknown> {
  const ui = useUi.getState()
  const p = usePanes.getState()

  const panesByArea = (area: AreaId) => {
    const root = p.areas[area]
    const ids: string[] = []
    const walk = (n: typeof root) => {
      if (!n) return
      if (n.t === "leaf") ids.push(n.pane)
      else n.children.forEach(walk)
    }
    walk(root)
    return ids.map((id) => p.panes[id]).filter(Boolean).map((pn) => ({
      id: pn.id,
      active: pn.active,
      tabs: pn.tabs.map((t) => ({
        id: t.id,
        kind: t.kind,
        title: t.title,
        dirty: !!t.dirty,
        preview: !!t.preview,
        ws: t.ws,
        path: t.path,
        agent: !!t.agent,
      })),
    }))
  }

  const terminals = panesByArea("bottom").flatMap((pn) =>
    pn.tabs
      .filter((t) => t.kind === "terminal")
      .map((t) => ({ id: t.id, session: t.id, title: t.title, live: terminalSinks.has(t.id), active: pn.active === t.id }))
  )

  const surfaceState: Record<string, unknown> = {}
  for (const s of surfaces.values())
    if (s.getState) surfaceState[s.id] = s.getState()

  return {
    surfaces: surfaceState,
    panels: {
      left: surfaceState["panel:left"] ?? null,
      right: surfaceState["panel:right"] ?? null,
      bottom: surfaceState["panel:bottom"] ?? null,
    },
    tray: ui.active.right,
    activity: ui.active.left,
    dialogs: {
      settings: { open: ui.settingsOpen, section: ui.settingsSection },
      palette: { open: ui.paletteOpen },
      "node-pack": { open: ui.nodePackOpen },
    },
    areas: {
      editor: { panes: panesByArea("editor"), focused: p.focused.editor },
      bottom: { panes: panesByArea("bottom"), focused: p.focused.bottom },
    },
    terminals,
    controls: [...controls.values()].map((c) => ({
      id: c.id, label: c.label, kind: c.kind, surface: c.surface,
      mounted: !!c.element(),
    })),
    marks: useStudio.getState().marks.map((m) => ({ controlId: m.controlId, kind: m.kind })),
  }
}

// ------------------------------------------------------ id near-matches --

function lev(a: string, b: string): number {
  if (a === b) return 0
  if (Math.abs(a.length - b.length) > 4) return 99 // ids differ wildly
  const m = a.length, n = b.length
  const dp: number[] = Array.from({ length: n + 1 }, (_, j) => j)
  for (let i = 1; i <= m; i++) {
    let prev = dp[0]
    dp[0] = i
    for (let j = 1; j <= n; j++) {
      const t = dp[j]
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1,
        prev + (a[i - 1] === b[j - 1] ? 0 : 1))
      prev = t
    }
  }
  return dp[n]
}

/** When a model typo'd one segment of a long id, token-scored findHits
 * returns nothing — match on shared ':'-segments instead: every segment
 * but the last equal, or a last segment within a small edit distance. */
function nearMissIds(target: string): string[] {
  const segs = target.split(":")
  const last = segs[segs.length - 1]
  return [...surfaces.keys(), ...controls.keys()]
    .map((id) => {
      const isegs = id.split(":")
      let shared = 0
      while (shared < Math.min(segs.length, isegs.length) &&
             segs[shared] === isegs[shared]) shared++
      return {
        id,
        shared,
        d: lev(last, isegs[isegs.length - 1]),
      }
    })
    .filter((c) =>
      c.d <= 2 || (segs.length > 1 && c.shared >= segs.length - 1))
    .sort((a, b) => b.shared - a.shared || a.d - b.d)
    .slice(0, 3)
    .map((c) => c.id)
}

// ----------------------------------------------------------------- open --

/** open a tab without stealing focus — the agent-glyph pattern: the
 * tab exists, marked, and the user's active tab stays put */
async function openBackground(ws: string, path: string): Promise<void> {
  const id = fileTabId(ws, path)
  const p = usePanes.getState()
  const existing = p.findTab(id)
  if (existing) return // already open — nothing to reveal
  const title = path.split("/").pop() ?? path
  const before = p.focused.editor ? p.panes[p.focused.editor]?.active : null
  const beforePane = p.focused.editor
  p.openTab("editor", { id, kind: "file", title, ws, path, agent: true })
  const now = usePanes.getState()
  const loc = now.findTab(id)
  if (loc && before && beforePane) now.activate("editor", beforePane, before)
}

async function openTarget(
  s: SurfaceDecl,
  payload?: Record<string, unknown>
): Promise<StudioResult> {
  // built-in surfaces that don't need a registered decl
  if (s.id === "editor") {
    const ws = payload?.ws as string | undefined
    const path = payload?.path as string | undefined
    if (!ws || !path) return err("bad_payload", "editor open needs {ws, path}", s.id)
    if (payload?.background) await openBackground(ws, path)
    else await useWorkbench.getState().openFile(ws, path)
    return ok(s.id)
  }
  if (s.id === "terminal") {
    const type = payload?.type === "bash" ? "bash" : "tmux"
    usePanes.getState().newTab("bottom", type)
    return ok(s.id)
  }
  if (!s.open) {
    // viewers can't "open" themselves — open means bring into view
    if (s.id.startsWith("ngl:") && s.element) {
      s.element()?.scrollIntoView?.({ block: "nearest" })
      return ok(s.id, undefined, s.getState?.())
    }
    return err("not_supported", `${s.id} declares no open`, s.id)
  }
  await s.open(payload)
  return ok(s.id, undefined, s.getState?.())
}

// ------------------------------------------------------------- dispatch --

function findTabById(id: string) {
  return usePanes.getState().findTab(id)
}

/** every file tab open in this window's panes — alias resolution walks
 * these to map a runbook path back to its tab id */
function allFileTabs() {
  const s = usePanes.getState()
  return Object.values(s.panes).flatMap((p) => p.tabs)
    .filter((t) => t.kind === "file" && t.path)
}

/** ngl:<runbook_path>#<node_id> — the mention-style alias for a canvas
 * viewer — resolves to the mounted `ngl:<tabId>:<nodeId>` surface in
 * THIS window, or null. Lets an agent say "the node's viewer" without
 * knowing internal tab ids. */
export function resolveNglTarget(target: string): string | null {
  if (typeof target !== "string" || !target.startsWith("ngl:")) return null
  if (surfaces.has(target)) return target
  const rest = target.slice(4)
  const hash = rest.lastIndexOf("#")
  if (hash === -1) return null
  const path = rest.slice(0, hash)
  const node = rest.slice(hash + 1)
  if (!path || !node) return null
  for (const t of allFileTabs()) {
    const id = `ngl:${t.id}:${node}`
    if (t.path === path && surfaces.has(id)) return id
  }
  return null
}

/** slides:<path> | slides:<ws>:<path> | slides:<title> — the natural
 * way to name a deck without knowing `file:<ws>:<path>` tab ids.
 * Resolves to the mounted `slides:<tabId>` surface in THIS window. */
export function resolveSlidesTarget(target: string): string | null {
  if (typeof target !== "string" || !target.startsWith("slides:")) return null
  if (surfaces.has(target)) return target
  /* normalize: slides:file:<ws>:<path> (canonical), slides:<ws>:<path>,
   * slides:<path>, slides:<title> all mean the same deck */
  let rest = target.slice(7)
  if (rest.startsWith("file:")) rest = rest.slice(5)
  if (!rest) return null
  for (const t of allFileTabs()) {
    const id = `slides:${t.id}`
    if (!surfaces.has(id)) continue
    if (t.path === rest || `${t.ws}:${t.path}` === rest ||
        t.title === rest || t.path?.endsWith(`/${rest}`))
      return id
  }
  return null
}

/** how many registered things this window knows — a popout window's
 * registry is near-empty, so it shouldn't race `list`/`state` against
 * a real workspace window */
export function studioRegistrySize(): number {
  return surfaces.size + controls.size
}

/** runbook path inside an ngl target — alias `#` form or the
 * `file:<ws>:<path>:<node>` canonical id; null for other id shapes */
function nglTargetPath(target: string): string | null {
  const rest = target.slice(4)
  const hash = rest.lastIndexOf("#")
  if (hash !== -1) return rest.slice(0, hash) || null
  if (rest.startsWith("file:")) {
    const body = rest.slice(5)
    const first = body.indexOf(":")
    const cut = body.lastIndexOf(":")
    if (first > 0 && cut > first + 1)
      return body.slice(first + 1, cut)
  }
  return null
}

/** is this target live in THIS window — the bridge uses it to decide
 * whether it owns a studio_command (popout viewers live in whichever
 * window mounted them). An ngl target also counts when it's mountable
 * here — its runbook tab is open, the viewer just isn't rendered yet. */
export function studioHasTarget(target: string): boolean {
  if (!target) return false
  if (surfaces.has(target) || controls.has(target)) return true
  if (target.startsWith("tab:")) return !!findTabById(target.slice(4))
  if (target.startsWith("ngl:")) {
    if (resolveNglTarget(target)) return true
    const path = nglTargetPath(target)
    return !!path && allFileTabs().some((t) => t.path === path)
  }
  if (target.startsWith("slides:")) {
    if (resolveSlidesTarget(target)) return true
    /* mountable here when the file's tab can be opened — same rule as
     * ngl: an open file tab for the path means the surface can mount */
    let rest = target.slice(7)
    if (rest.startsWith("file:")) rest = rest.slice(5)
    const path = rest.replace(/^[^:]+:/, "")
    return allFileTabs().some((t) =>
      t.path === path || t.path?.endsWith(`/${path}`))
  }
  return false
}

/** `open` on an unmounted ngl viewer — the runbook tab carries it, so
 * opening the file mounts the node's viewer. Polls the registry until
 * the surface registers (component mount is async). */
async function openNglTarget(target: string): Promise<string | null> {
  const rest = target.slice(4)
  const hash = rest.lastIndexOf("#")
  try {
    // alias form: resolve the tab through its path
    if (hash !== -1) {
      const path = rest.slice(0, hash)
      const tab = allFileTabs().find((t) => t.path === path)
      if (tab?.ws && tab.path) {
        await useWorkbench.getState().openFile(tab.ws, tab.path)
      } else {
        // tab not open — hunt the file across registered workspaces;
        // openFile swallows misses, so a landed tab marks success
        let opened = false
        for (const w of useExplorer.getState().workspaces) {
          await useWorkbench.getState().openFile(w.id, path)
          if (usePanes.getState().findTab(fileTabId(w.id, path))) {
            opened = true
            break
          }
        }
        if (!opened) return null
      }
    } else if (rest.startsWith("file:")) {
      // ngl:file:<ws>:<path>:<node> — ws+path is everything before :<node>
      const body = rest.slice(5)
      const cut = body.lastIndexOf(":")
      if (cut <= 0) return null
      const ws = body.slice(0, body.indexOf(":"))
      const path = body.slice(body.indexOf(":") + 1, cut)
      if (!ws || !path) return null
      await useWorkbench.getState().openFile(ws, path)
    } else return null
  } catch {
    // file missing / unreadable → the miss stays a miss (target_not_found
    // with near-miss hints answers below, unchanged)
    return null
  }
  for (let i = 0; i < 20; i++) {
    const id = resolveNglTarget(target)
    if (id) return id
    await new Promise((r) => setTimeout(r, 200))
  }
  return null
}

/** `open`/`call` on an unmounted deck — its file tab mounts the
 * SlidesView which registers the surface. Path can be bare
 * (searched across workspaces) or `ws:path`. */
async function openSlidesTarget(target: string): Promise<string | null> {
  let rest = target.slice(7)
  if (rest.startsWith("file:")) rest = rest.slice(5)
  try {
    const tab = allFileTabs().find((t) =>
      t.path === rest || `${t.ws}:${t.path}` === rest ||
      t.path?.endsWith(`/${rest}`) || t.title === rest)
    if (tab?.ws && tab.path) {
      await useWorkbench.getState().openFile(tab.ws, tab.path)
    } else {
      /* not open — resolve ws:path when prefixed, else hunt across
       * workspaces like openNglTarget does */
      let opened = false
      const split = rest.match(/^([^:]+):(.+)$/)
      const candidates = split && useExplorer.getState().workspaces
          .some((w) => w.id === split[1])
        ? [{ ws: split[1], path: split[2] }]
        : useExplorer.getState().workspaces.map((w) => ({ ws: w.id, path: rest }))
      for (const c of candidates) {
        await useWorkbench.getState().openFile(c.ws, c.path)
        if (usePanes.getState().findTab(fileTabId(c.ws, c.path))) {
          opened = true
          break
        }
      }
      if (!opened) return null
    }
  } catch {
    return null
  }
  for (let i = 0; i < 20; i++) {
    const id = resolveSlidesTarget(target)
    if (id) return id
    await new Promise((r) => setTimeout(r, 200))
  }
  return null
}

export async function studioControl(
  action: string,
  target?: string,
  payload?: Record<string, unknown>
): Promise<StudioResult> {
  const st = useStudio.getState()

  // -- see ---------------------------------------------------------------
  if (action === "list")
    return ok("studio", {
      surfaces: [...surfaces.values()].map((s) => ({
        id: s.id, label: s.label, kind: s.kind,
        caps: (["open", "close", "focus", "toggle", "select", "resize", "call"] as const)
          .filter((c) => s[c]),
        // domain ops a surface advertises via getState (e.g. the ngl
        // viewer's snapshot/contacts/set_repr) — listable so agents
        // don't have to error-guess the call vocabulary
        ops: (s.getState?.()?.ops as string[] | undefined),
      })),
      controls: [...controls.values()].map((c) => ({
        id: c.id, label: c.label, kind: c.kind, surface: c.surface,
        mounted: !!c.element(), stage: !!c.onStage,
      })),
    })
  if (action === "find") {
    const q = (payload?.query as string) ?? (target ?? "")
    if (!q.trim()) return err("bad_payload", "find needs a query")
    const hits = findHits(q)
    if (!hits.length) return err("target_not_found", `nothing matches "${q}"`)
    return ok("find", hits)
  }
  if (action === "state") return ok("state", studioState())
  if (action === "clear_marks") {
    st.clearMarks()
    return ok("marks")
  }

  if (!target) return err("bad_payload", `${action} needs a target`)

  // -- targets that aren't registry entries ------------------------------
  if (target.startsWith("tab:")) {
    const id = target.slice(4)
    const loc = findTabById(id)
    if (!loc) return err("target_not_found", `no tab ${id}`, target)
    if (action === "focus") usePanes.getState().activate(loc.area, loc.paneId, id)
    else if (action === "close") usePanes.getState().closeTab(loc.area, loc.paneId, id)
    else if (action === "move") {
      const dest = payload?.pane as string | undefined
      if (!dest || !usePanes.getState().panes[dest])
        return err("bad_payload", "move needs {pane} of a live pane", target)
      const t = usePanes.getState().panes[loc.paneId].tabs.find((t) => t.id === id)!
      usePanes.getState().beginDrag(loc.area, loc.paneId, t)
      usePanes.getState().dropTab(loc.area, dest, "center")
      usePanes.getState().endDrag()
    } else if (action === "split") {
      const dir = payload?.direction as string | undefined
      const zone =
        dir === "left" || dir === "right" || dir === "up" || dir === "down"
          ? dir
          : "right"
      const t = usePanes.getState().panes[loc.paneId].tabs.find((t) => t.id === id)!
      usePanes.getState().beginDrag(loc.area, loc.paneId, t)
      usePanes.getState().dropTab(loc.area, loc.paneId, zone)
      usePanes.getState().endDrag()
    } else return err("not_supported", `tabs don't take ${action}`, target)
    return ok(target, undefined, studioState() as Record<string, unknown>)
  }

  let surface = surfaces.get(target)
  const control = controls.get(target)
  // mention-style aliases (ngl:<runbook>#<node>, slides:<path>) →
  // mounted surface ids — the model names files, not tab ids
  if (!surface && !control) {
    const alias = resolveNglTarget(target) ?? resolveSlidesTarget(target)
    if (alias) {
      target = alias
      surface = surfaces.get(alias)
    }
  }
  // `open`/`call` on an unmounted viewer/deck mounts it via its file
  // tab — the agent says "touch the file" and we make it exist
  if (!surface && !control &&
      (action === "open" || action === "call") &&
      (target.startsWith("ngl:") || target.startsWith("slides:"))) {
    const mounted = target.startsWith("ngl:")
      ? await openNglTarget(target)
      : await openSlidesTarget(target)
    if (mounted) {
      target = mounted
      surface = surfaces.get(mounted)
    }
  }
  if (!surface && !control) {
    // maybe the caller had a fuzzy name — offer the nearest matches;
    // long ids (ngl:file:<ws>:<path>:<node>) typo inside a segment, so
    // fall back to segment-prefix + edit-distance when tokens miss
    const hits = findHits(target).slice(0, 3)
    const near = hits.length
      ? hits.map((h) => h.id)
      : nearMissIds(target)
    return err(
      "target_not_found",
      `no target "${target}"${near.length ? ` — did you mean ${near.join(", ")}?` : ""}`,
      target
    )
  }

  // -- look --------------------------------------------------------------
  if (action === "open") {
    if (surface) return openTarget(surface, payload)
    // opening a control = open its surface then focus the element
    const owner = surfaces.get(control!.surface)
    if (owner) {
      const r = await openTarget(owner, { section: control!.id.split(".")[1] })
      if (!r.ok) return r
    }
    const el = control!.element()
    if (!el) return err("target_unmounted", `${control!.id} isn't mounted`, target)
    el.focus?.()
    return ok(target)
  }
  if (action === "focus") {
    if (control) {
      const el = control.element()
      if (!el) return err("target_unmounted", `${control.id} isn't mounted`, target)
      await ensureOpen(control.surface)
      el.focus?.()
      return ok(target)
    }
    if (surface!.focus) surface!.focus()
    else if (surface!.select) surface!.select()
    else if (surface!.open) await surface!.open(payload)
    else return err("not_supported", `${target} can't take focus`, target)
    return ok(target, undefined, surface!.getState?.())
  }
  if (action === "reveal" || action === "highlight") {
    // editor surface + {line}: scroll the code — separate live channel
    if (surface?.id === "editor" && payload?.line != null) {
      const tabId = payload.tabId as string | undefined
      const ws = payload.ws as string | undefined
      const path = payload.path as string | undefined
      const id = tabId ?? (ws && path ? fileTabId(ws, path) : undefined)
      const fn = id ? editorReveal.get(id) : undefined
      if (!id || !fn)
        return err("target_unmounted", "no mounted editor for that file", target)
      fn(payload.line as number)
      return ok(target)
    }
    const el = control?.element() ?? surface?.element?.() ?? null
    if (!el) return err("target_unmounted", `${target} isn't on screen`, target)
    await ensureOpen(control?.surface ?? surface?.id)
    st.addMark({ controlId: target, kind: action === "reveal" ? "pulse" : "persist" })
    return ok(target)
  }
  // -- control -----------------------------------------------------------
  if (action === "toggle") {
    if (!surface?.toggle) return err("not_supported", `${target} can't toggle`, target)
    surface.toggle()
    return ok(target, undefined, surface.getState?.())
  }
  if (action === "resize") {
    if (!surface?.resize) return err("not_supported", `${target} can't resize`, target)
    const size = payload?.size as number | undefined
    if (typeof size !== "number") return err("bad_payload", "resize needs {size:number}", target)
    surface.resize(size)
    return ok(target, undefined, surface.getState?.())
  }
  if (action === "select") {
    if (!surface?.select) return err("not_supported", `${target} isn't selectable`, target)
    surface.select()
    return ok(target, undefined, surface.getState?.())
  }
  if (action === "close") {
    if (!surface?.close) return err("not_supported", `${target} can't close`, target)
    surface.close()
    return ok(target, undefined, surface.getState?.())
  }

  // -- domain ops ---------------------------------------------------------
  if (action === "call") {
    if (!surface?.call) return err("not_supported", `${target} takes no call ops`, target)
    const op = payload?.op as string | undefined
    if (!op || typeof op !== "string") {
      /* the surface knows its own vocabulary — hand it back so the
       * retry carries a real op instead of another guess */
      const ops = surface.getState?.()?.ops as string[] | undefined
      return err("bad_payload",
        "call needs {op}" +
          (ops?.length ? ` — ops: ${ops.join(", ")}` : ` e.g. {op:'describe'}`),
        target)
    }
    const { op: _op, ...args } = payload ?? {}
    try {
      const result = await surface.call(op, args)
      return ok(target, result, surface.getState?.())
    } catch (e) {
      return err("op_failed", e instanceof Error ? e.message : String(e), target)
    }
  }

  // -- stage --------------------------------------------------------------
  if (action === "stage") {
    const text = payload?.text as string | undefined
    if (typeof text !== "string") return err("bad_payload", "stage needs {text}", target)
    if (target === "terminal") {
      const sess = (payload?.session as string) ?? activeTerminal()
      if (!sess) return err("target_not_found", "no open terminal to stage into", target)
      const sink = terminalSinks.get(sess)
      if (!sink) return err("target_unmounted", `terminal ${sess} isn't connected`, target)
      sink(text)
      return ok(target, { session: sess })
    }
    if (!control?.onStage) return err("not_supported", `${target} doesn't take staged input`, target)
    control.onStage(text)
    return ok(target)
  }

  return err("not_supported", `unknown action "${action}"`, target)
}

/** reveal/focus inside a collapsed surface opens its chain first */
async function ensureOpen(surfaceId?: string) {
  let cur = surfaceId ? surfaces.get(surfaceId) : undefined
  const seen = new Set<string>()
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id)
    const st = cur.getState?.()
    if (st && st.expanded === false) {
      if (cur.open) await cur.open()
      else if (cur.toggle) cur.toggle()
    }
    cur = cur.parent ? surfaces.get(cur.parent) : undefined
  }
}

/** element a mark should ring — control first, then surface */
export function studioElement(id: string): HTMLElement | null {
  return controls.get(id)?.element() ?? surfaces.get(id)?.element?.() ?? null
}

function activeTerminal(): string | null {
  const p = usePanes.getState()
  for (const pn of Object.values(p.panes)) {
    const terms = pn.tabs.filter((t) => t.kind === "terminal")
    if (!terms.length) continue
    const act = terms.find((t) => t.id === pn.active) ?? terms[0]
    return act.id
  }
  return null
}

// ------------------------------------------------------------ react glue --

/** Component opt-in: `ref={useControl("settings.appearance.theme", meta)}`
 * registers the element while mounted. */
export function useControl(
  id: string,
  meta: Omit<ControlDecl, "id" | "element">
) {
  const elRef = useRef<HTMLElement | null>(null)
  const metaRef = useRef(meta)
  metaRef.current = meta
  useEffect(() => {
    const un = registerControl({
      ...metaRef.current,
      id,
      element: () => elRef.current,
    })
    return un
  }, [id])
  return (el: HTMLElement | null) => {
    elRef.current = el
  }
}

/** Surface opt-in for components: registers decl while mounted. The
 * registered object proxies every method through a live ref so re-
 * renders never leave stale closures in the registry. */
export function useSurface(d: SurfaceDecl) {
  const dRef = useRef(d)
  dRef.current = d
  useEffect(() => {
    const proxy: SurfaceDecl = {
      ...dRef.current,
      open: (p) => dRef.current.open?.(p),
      close: () => dRef.current.close?.(),
      focus: () => dRef.current.focus?.(),
      toggle: () => dRef.current.toggle?.(),
      select: () => dRef.current.select?.(),
      resize: (s) => dRef.current.resize?.(s),
      element: () => dRef.current.element?.() ?? null,
      getState: () => dRef.current.getState?.(),
      call: (op, args) => dRef.current.call?.(op, args) ?? Promise.reject(new Error("no call handler")),
    }
    return registerSurface(proxy)
  }, [d.id])
}

// --------------------------------------------------- built-in surfaces --

/** Chrome surfaces every deployment has — dialogs, palette, trays.
 * Panel/activity surfaces register from app-layout (their handlers
 * live behind panel refs). Called once at app mount. */
export function registerBuiltinSurfaces(): () => void {
  const unsubs = [
    registerSurface({
      id: "settings",
      kind: "dialog",
      label: "Settings",
      keywords: ["preferences", "config", "appearance", "dark mode", "theme"],
      open: (p) =>
        useUi.getState().setSettingsOpen(true, p?.section as SettingsSection),
      close: () => useUi.getState().setSettingsOpen(false),
      select: () => useUi.getState().setSettingsOpen(true),
      getState: () => ({
        open: useUi.getState().settingsOpen,
        section: useUi.getState().settingsSection,
      }),
    }),
    registerSurface({
      id: "palette",
      kind: "palette",
      label: "Command Palette",
      keywords: ["commands", "quick open", "search", "goto"],
      open: (p) => {
        if (typeof p?.query === "string") useUi.getState().setPaletteQuery(p.query)
        useUi.getState().setPaletteOpen(true)
      },
      close: () => useUi.getState().setPaletteOpen(false),
      getState: () => ({ open: useUi.getState().paletteOpen }),
    }),
    registerSurface({
      id: "dialog:node-pack",
      kind: "dialog",
      label: "Install Node Pack",
      keywords: ["upload", "custom nodes", "pack", "install"],
      open: () => useUi.getState().setNodePackOpen(true),
      close: () => useUi.getState().setNodePackOpen(false),
      getState: () => ({ open: useUi.getState().nodePackOpen }),
    }),
    registerSurface({
      id: "editor",
      kind: "surface",
      label: "Editor",
      keywords: ["file", "tab", "code"],
    }),
    registerSurface({
      id: "terminal",
      kind: "surface",
      label: "Terminal",
      keywords: ["shell", "console", "command", "bash", "tmux"],
    }),
  ]
  return () => unsubs.forEach((u) => u())
}
