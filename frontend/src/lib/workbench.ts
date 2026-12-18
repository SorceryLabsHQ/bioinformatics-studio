/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Workbench — file-buffer lifecycle. Tab placement/docking lives in
 * the panes store (VS Code split: editorGrid owns geometry, the text
 * model owns content). This store owns: buffers, etag saves, dirty
 * semantics, external-change reconciliation.
 *
 * Semantics (VS Code):
 *  - single-click a file  → preview tab (replaced by next preview)
 *  - double-click / openPinned → keeps the tab
 *  - external change to a clean buffer → silent reload
 *  - external delete of a clean tab → close; dirty tab → keep, mark
 *    `deleted` so saving recreates it knowingly
 */

import { create } from "zustand"
import { toast } from "sonner"
import { api, ApiError, type FsChange } from "@/lib/api"
import { editorKindFor } from "@/lib/editor-kind"
import { merge3 } from "@/lib/merge"
import { diffContents } from "@/lib/diff-contents"
import { subscribeWs, type WsEvent } from "@/lib/ws"
import { standaloneWindow } from "@/lib/standalone"
import { firstLeaf, usePanes, type AreaId, type PaneTab } from "@/stores/panes"

export const fileTabId = (ws: string, path: string) => `file:${ws}:${path}`

type Buffers = Record<
  string,
  {
    content: string
    etag?: string
    encoding?: "utf-8" | "base64"
    /** 413 on open — content is a placeholder; viewers that support
     *  paged reads (TableView) stream it in. Saves are refused. */
    oversized?: boolean
  }
>

function allFileTabs(): PaneTab[] {
  const s = usePanes.getState()
  return Object.values(s.panes).flatMap((p) =>
    p.tabs.filter((t) => t.kind === "file")
  )
}

function fileTab(ws: string, path: string, title: string, preview: boolean): PaneTab {
  return { id: fileTabId(ws, path), kind: "file", title, ws, path, preview }
}

/* Cross-window buffer sync — BroadcastChannel reaches every same-origin
 * window, including detached "Move to New Window" views. Live edits ride
 * `backups` (the unsaved-text slot both editors already render from), so
 * a keystroke in one window mirrors into the same file everywhere —
 * shared-model semantics, like VS Code's multi-window dirty buffers.
 *
 *  edit  {id, text}   — live text; text === baseline clears the backup
 *  saved {id, content, etag} — a save landed here; advance the baseline
 *                       everywhere so a clean window reloads it and a
 *                       dirty window merges on its next save
 *
 * Receivers never re-broadcast (they write state directly, not through
 * noteEdit), so messages can't loop; the one echo that does come back
 * carries identical text and no-ops. */
type FileSyncMsg =
  | { t: "edit"; id: string; text: string }
  | {
      t: "saved"
      id: string
      content: string
      etag?: string
      /** the saver's live text before save-time rewriting — canvas
       *  serialize() stamps a fresh meta.modified, so the saved bytes
       *  never byte-equal the text mirrors received. Without this a
       *  synced window whose model is identical to what was saved
       *  stays dirty forever (never knows it was saved). */
      prevText?: string
    }

const fileSync: BroadcastChannel | null =
  typeof BroadcastChannel !== "undefined"
    ? new BroadcastChannel("sorcery:file-buffers")
    : null

// HMR re-executes this module — the old channel would keep its listener
// alive and stack duplicate receivers (the update-loop bug's dev-mode
// twin). Closing on dispose drops them with the module.
if (import.meta.hot) import.meta.hot.dispose(() => fileSync?.close())

/** fs events + reconnect reconciliation — shared by the main workbench
 *  and standalone file windows so saves in ANY window propagate.
 *  Each subscriber's FIRST ws.open isn't a reconnect: nothing was
 *  missed while it was away, and restoreBuffers already re-read every
 *  restored tab. Reconciling on it re-stats against transient boot
 *  failures — and any readFile error there used to close clean tabs
 *  wholesale. Only a genuine reconnect warrants the sweep.
 *  (Per-subscriber, not module-level: a StrictMode remount's first
 *  open is still a fresh connect, not a reconnect.) */
export function subscribeFileSync(): () => void {
  let hadWsConnection = false
  return subscribeWs((ev: WsEvent) => {
    if (ev.type === "files.changed") {
      const d = ev.data as { folder: string; changes: FsChange[] }
      void useWorkbench.getState().onFsEvent(d.folder, d.changes)
    } else if (ev.type === "files.open") {
      // an agent tool birthed a file — surface it in the MAIN window's
      // tab bar; standalone windows are single-view, opening a pane
      // tab there would be invisible anyway
      if (standaloneWindow) return
      const d = ev.data as { ws?: string; path?: string }
      if (d.ws && d.path) {
        void useWorkbench.getState().openFile(d.ws, d.path, { pinned: true })
      }
    } else if (ev.type === "ws.open") {
      // reconnect means we may have missed events — re-stat open files
      if (hadWsConnection) void useWorkbench.getState().reconcileBuffers()
      hadWsConnection = true
    }
  })
}

/** Side-by-side diff tab: what was on disk (left) vs what the save
 *  wrote (right). Contents are ephemeral — registered under the diff
 *  tab's id; a rehydrated tab renders the "expired" empty state. */
export function openDiff(
  sourceTabId: string,
  ws: string,
  path: string,
  original: string,
  modified: string,
  originalLabel: string,
  modifiedLabel: string
) {
  const diffId = `diff:${sourceTabId}`
  diffContents.set(diffId, {
    original,
    modified,
    originalLabel,
    modifiedLabel,
    path,
  })
  usePanes.getState().openTab("editor", {
    id: diffId,
    kind: "diff",
    title: `↔ ${path.split("/").pop()}`,
    ws,
    path,
  })
}

type WorkbenchState = {
  buffers: Buffers
  /** hot-exit backups — unsaved text per dirty tab, persisted to the
   *  DB so a refresh (or another machine) restores the same window,
   *  edits included. Key: tabId → unsaved content. */
  backups: Record<string, string>
  openFile: (
    ws: string,
    path: string,
    opts?: { pinned?: boolean; paneId?: string; area?: AreaId }
  ) => Promise<void>
  /** the focused editor pane's active file tab, if any */
  activeFileTab: () => PaneTab | null
  getTab: (id: string) => PaneTab | null
  pin: (id: string) => void
  /** live model text → dirty flag + hot-exit backup (drives both) */
  noteEdit: (id: string, text: string) => void
  markDirty: (id: string, dirty: boolean) => void
  setBuffer: (
    id: string,
    content: string,
    etag?: string,
    encoding?: "utf-8" | "base64"
  ) => void
  /** placeholder buffer for a file over the read cap — paged viewers
   *  stream it; writes are refused */
  markOversized: (id: string) => void
  saveFile: (id: string, content: string) => Promise<void>
  /** overwrite even though disk changed — uses the conflict etag */
  forceSaveFile: (id: string, content: string) => Promise<void>
  /** discard buffer, reload from disk */
  revertFile: (id: string) => Promise<void>
  /** remove tab + drop its buffer (post close-guard) */
  closeFile: (id: string) => void
  /** open file was renamed on disk — buffers + hot-exit backups follow
   *  the new tab id so dirty state and etags survive the move */
  retargetFile: (oldId: string, newId: string) => void
  /** after pane hydrate — refetch buffers for restored file tabs */
  restoreBuffers: () => Promise<void>
  /** ws reconnected (or missed events suspected) — re-stat open files */
  reconcileBuffers: () => Promise<void>
  /** load persisted backups (called once, post pane hydrate) */
  hydrateBackups: (data: unknown) => void
  onFsEvent: (ws: string, changes: FsChange[]) => Promise<void>
}

export const useWorkbench = create<WorkbenchState>((set, get) => ({
  buffers: {},
  backups: {},

  openFile: async (ws, path, opts) => {
    const id = fileTabId(ws, path)
    const existing = usePanes.getState().findTab(id)
    if (existing) {
      usePanes.getState().activate(existing.area, existing.paneId, id)
      if (opts?.pinned) usePanes.getState().patchTab(id, { preview: false })
      // tab may exist without a buffer (drag-drop creates the tab first)
      if (!get().buffers[id] && editorKindFor(path) !== "spatial") {
        try {
          const read = await api.readFile(ws, path)
          get().setBuffer(id, read.content, read.etag, read.encoding)
        } catch (e) {
          if (!(e instanceof ApiError && e.status === 413
                && editorKindFor(path) === "table")) {
            toast.error(
              `Couldn't open ${path}: ${e instanceof Error ? e.message : String(e)}`
            )
          } else {
            get().markOversized(id)
          }
        }
      }
      return
    }
    /* path-only kinds never need the buffer — the spatial pane converts
     * server-side via /api/spatial/prepare, so a multi-GB .h5/.h5ad must
     * open without ever hitting the 32 MB read cap */
    const pathOnly = editorKindFor(path) === "spatial"
    let read: Awaited<ReturnType<typeof api.readFile>> | undefined
    if (!pathOnly) {
      try {
        read = await api.readFile(ws, path)
      } catch (e) {
        // over the read cap — table files still open: TableView pages
        // them in via ranged reads. Other kinds keep the old refusal
        if (!(e instanceof ApiError && e.status === 413
              && editorKindFor(path) === "table")) {
          toast.error(
            `Couldn't open ${path}: ${e instanceof Error ? e.message : String(e)}`
          )
          return
        }
      }
    }

    // a preview open replaces the current preview tab in the target pane
    const panes = usePanes.getState()
    // default dock is the editor area — explorer/palette opens never
    // land in the terminal panel; `opts.area` exists only for explicit
    // file-drag drops onto a bottom pane/empty area
    const area = opts?.area ?? "editor"
    const root = panes.areas[area]
    const targetPane =
      opts?.paneId ?? panes.focused[area] ?? (root ? firstLeaf(root) : null)
    if (!opts?.pinned && targetPane) {
      const preview = panes.panes[targetPane]?.tabs.find(
        (t) => t.preview && t.kind === "file"
      )
      if (preview) get().closeFile(preview.id)
    }

    panes.openTab(
      area,
      fileTab(ws, path, read?.name ?? path.split("/").pop() ?? path,
              !opts?.pinned),
      opts?.pinned ? undefined : (targetPane ?? undefined)
    )
    if (read) {
      get().setBuffer(id, read.content, read.etag, read.encoding)
    } else if (!pathOnly) {
      get().markOversized(id)
    }
  },

  activeFileTab: () => {
    const s = usePanes.getState()
    const pane = s.focused.editor ? s.panes[s.focused.editor] : undefined
    const active = pane?.tabs.find((t) => t.id === pane.active)
    return active?.kind === "file" ? active : null
  },

  getTab: (id) => allFileTabs().find((t) => t.id === id) ?? null,

  pin: (id) => usePanes.getState().patchTab(id, { preview: false }),

  noteEdit: (id, text) => {
    const base = get().buffers[id]?.content
    if (text === base) {
      if (id in get().backups) {
        set((s) => {
          const { [id]: _gone, ...backups } = s.backups
          return { backups }
        })
      }
      usePanes.getState().patchTab(id, { dirty: false })
    } else {
      set((s) => ({ backups: { ...s.backups, [id]: text } }))
      // typed text hardens a preview tab — it must not be swapped out
      usePanes.getState().patchTab(id, { dirty: true, preview: false })
    }
    // mirror the live text into every other window holding this file
    fileSync?.postMessage({ t: "edit", id, text } satisfies FileSyncMsg)
  },

  markDirty: (id, dirty) => {
    if (!dirty) {
      set((s) => {
        const { [id]: _gone, ...backups } = s.backups
        return { backups }
      })
      usePanes.getState().patchTab(id, { dirty: false })
    } else {
      usePanes.getState().patchTab(id, { dirty: true, preview: false })
    }
  },

  setBuffer: (id, content, etag, encoding) =>
    set((s) => ({
      buffers: {
        ...s.buffers,
        [id]: {
          content,
          etag: etag ?? s.buffers[id]?.etag,
          encoding: encoding ?? s.buffers[id]?.encoding,
          // a real read only ever lands here — an oversized marker is
          // written by markOversized and a later under-cap read clears it
          oversized: false,
        },
      },
    })),

  markOversized: (id) =>
    set((s) => ({
      buffers: {
        ...s.buffers,
        [id]: { content: "", oversized: true },
      },
    })),

  /* Save = atomic etag-guarded write; on conflict, 3-way merge
   * (base = last-known buffer, ours = editor text, theirs = disk) and
   * retry with the fresh etag — the server's per-path lock makes each
   * check+replace atomic, so the loop converges under churn. Overlapping
   * edits resolve ours-wins; the save always lands, and a toast reports
   * what happened instead of a blocking banner. */
  saveFile: async (id, content) => {
    const tab = get().getTab(id)
    if (!tab || !tab.ws || !tab.path) return
    if (get().buffers[id]?.oversized) {
      toast.error(`${tab.title} is open read-only — too large to edit`)
      return
    }
    let base = get().buffers[id]?.content ?? ""
    let text = content
    let etag = get().buffers[id]?.etag
    let mergedClean = false
    let mergedConflict = false
    let theirs: string | null = null
    let stat: Awaited<ReturnType<typeof api.writeFile>> | null = null
    // a base64 buffer means the file is binary — send it back as base64
    // so a save never rewrites bytes as utf-8 text
    const enc = get().buffers[id]?.encoding === "base64" ? "base64" : undefined
    // the saver's live text BEFORE the write goes out — captured now,
    // not after: an edit landing mid-write must not be broadcast as
    // "pre-save" text (remote windows holding it would mark clean) nor
    // swept away by the post-save cleanup below
    const prevText = get().backups[id]
    for (let attempt = 0; attempt < 4 && !stat; attempt++) {
      try {
        stat = await (enc
          ? api.writeFile(tab.ws, tab.path, text, etag, enc)
          : api.writeFile(tab.ws, tab.path, text, etag))
      } catch (e) {
        if (!(e instanceof ApiError && e.status === 412)) throw e
        const disk = await api.readFile(tab.ws, tab.path)
        theirs = disk.encoding === "utf-8" ? disk.content : null
        if (disk.encoding !== "utf-8" || enc === "base64") {
          // nothing to merge — either side binary makes a text merge
          // meaningless (a base64/utf-8 merge would write back corrupt)
          etag = disk.etag
          mergedConflict = true
          continue
        }
        // base advances to the disk we just merged — each retry diffs
        // incrementally, so already-merged lines aren't re-conflicted
        const m = merge3(base, text, disk.content)
        base = disk.content
        text = m.text
        etag = disk.etag
        if (m.clean) mergedClean = true
        else mergedConflict = true
      }
    }
    if (!stat) {
      toast.error("Couldn't save — file keeps changing on disk")
      return
    }
    // someone typed while the write was in flight — the backup now holds
    // text newer than the saved bytes. It stays the unsaved buffer: drop
    // neither it nor the dirty flag, or a close/crash loses the edit
    const editedDuringSave = get().backups[id] !== prevText
    usePanes
      .getState()
      .patchTab(id, {
        ...(editedDuringSave ? {} : { dirty: false }),
        deleted: false,
        conflictEtag: undefined,
      })
    set((s) => {
      const { [id]: _gone, ...backups } = s.backups
      return {
        backups: editedDuringSave ? s.backups : backups,
        buffers: {
          ...s.buffers,
          [id]: {
            content: text,
            etag: stat!.etag,
            encoding: s.buffers[id]?.encoding,
          },
        },
      }
    })
    // other windows holding this file advance their baseline to the
    // saved bytes (dirty windows keep their text, merge on next save)
    fileSync?.postMessage({
      t: "saved",
      id,
      content: text,
      etag: stat.etag,
      prevText,
    } satisfies FileSyncMsg)
    const compare =
      theirs !== null
        ? {
            action: {
              label: "Compare",
              onClick: () =>
                openDiff(id, tab.ws!, tab.path!, theirs, text,
                  "on disk", "saved"),
            },
          }
        : {}
    if (mergedConflict)
      toast.warning(`${tab.title}: overwrote concurrent edits on disk`, compare)
    else if (mergedClean)
      toast.info(`${tab.title}: merged with changes on disk`, compare)
  },

  forceSaveFile: async (id, content) => {
    const tab = get().getTab(id)
    if (!tab || !tab.ws || !tab.path) return
    // last-write-wins: refetch the etag on each 412 so churn can't
    // strand the write — every attempt stays atomic under the lock
    let etag = tab.conflictEtag || get().buffers[id]?.etag
    const enc = get().buffers[id]?.encoding === "base64" ? "base64" : undefined
    // same mid-write rule as saveFile — see above
    const prevText = get().backups[id]
    let stat: Awaited<ReturnType<typeof api.writeFile>> | null = null
    for (let attempt = 0; attempt < 4 && !stat; attempt++) {
      try {
        stat = await (enc
          ? api.writeFile(tab.ws, tab.path, content, etag, enc)
          : api.writeFile(tab.ws, tab.path, content, etag))
      } catch (e) {
        if (!(e instanceof ApiError && e.status === 412)) throw e
        etag = typeof e.data.etag === "string" ? e.data.etag : undefined
      }
    }
    if (!stat) {
      toast.error("Couldn't save — file keeps changing on disk")
      return
    }
    const editedDuringSave = get().backups[id] !== prevText
    usePanes
      .getState()
      .patchTab(id, {
        ...(editedDuringSave ? {} : { dirty: false }),
        deleted: false,
        conflictEtag: undefined,
      })
    set((s) => {
      const { [id]: _gone, ...backups } = s.backups
      return {
        backups: editedDuringSave ? s.backups : backups,
        buffers: {
          ...s.buffers,
          [id]: { content, etag: stat!.etag, encoding: s.buffers[id]?.encoding },
        },
      }
    })
    fileSync?.postMessage({
      t: "saved",
      id,
      content,
      etag: stat.etag,
      prevText,
    } satisfies FileSyncMsg)
  },

  revertFile: async (id) => {
    const tab = get().getTab(id)
    if (!tab || !tab.ws || !tab.path) return
    if (get().buffers[id]?.oversized) {
      // nothing to revert to — just restart the paged stream
      usePanes
        .getState()
        .patchTab(id, { dirty: false, deleted: false, conflictEtag: undefined })
      get().markOversized(id)
      return
    }
    const read = await api.readFile(tab.ws, tab.path)
    // clearing dirty + deleted + conflict in the same update lets the
    // editor's buffer-watch apply model.setValue exactly once
    usePanes
      .getState()
      .patchTab(id, { dirty: false, deleted: false, conflictEtag: undefined })
    set((s) => {
      const { [id]: _gone, ...backups } = s.backups
      return {
        backups,
        buffers: {
          ...s.buffers,
          [id]: {
            content: read.content,
            etag: read.etag,
            encoding: read.encoding,
          },
        },
      }
    })
  },

  closeFile: (id) => {
    const loc = usePanes.getState().findTab(id)
    if (loc) usePanes.getState().closeTab(loc.area, loc.paneId, id)
    set((s) => {
      const { [id]: _buf, ...buffers } = s.buffers
      const { [id]: _bak, ...backups } = s.backups
      return { buffers, backups }
    })
  },

  retargetFile: (oldId, newId) =>
    set((s) => {
      if (oldId === newId) return s
      const buffers = { ...s.buffers }
      const backups = { ...s.backups }
      if (oldId in buffers) {
        buffers[newId] = buffers[oldId]
        delete buffers[oldId]
      }
      if (oldId in backups) {
        backups[newId] = backups[oldId]
        delete backups[oldId]
      }
      return { buffers, backups }
    }),

  hydrateBackups: (data) => {
    if (data && typeof data === "object" && !Array.isArray(data)) {
      set({ backups: data as Record<string, string> })
    }
  },

  restoreBuffers: async () => {
    for (const t of allFileTabs()) {
      if (!t.ws || !t.path || get().buffers[t.id]) continue
      if (editorKindFor(t.path) === "spatial") continue
      try {
        const read = await api.readFile(t.ws, t.path)
        get().setBuffer(t.id, read.content, read.etag, read.encoding)
      } catch (e) {
        // file vanished between sessions — keep the tab but flag it so
        // the editor shows the deleted banner instead of a blank
        // buffer; a non-404 error (transient) leaves it untouched
        if (e instanceof ApiError && e.status === 404)
          usePanes.getState().patchTab(t.id, { deleted: true })
        else if (
          e instanceof ApiError && e.status === 413 &&
          editorKindFor(t.path) === "table"
        )
          get().markOversized(t.id)
      }
    }
  },

  onFsEvent: async (ws, changes) => {
    const byPath = new Map(
      allFileTabs()
        .filter((t) => t.ws === ws && t.path)
        .map((t) => [t.path!, t])
    )
    for (const c of changes) {
      const tab = byPath.get(c.path)
      if (!tab) continue
      if (c.type === "deleted") {
        if (tab.dirty) {
          usePanes.getState().patchTab(tab.id, { deleted: true })
        } else {
          get().closeFile(tab.id)
        }
      } else if ((c.type === "updated" || c.type === "added") && !tab.dirty) {
        // clean buffer — track the file silently. "added" covers the
        // delete→recreate case (checkout, agent rewrite): the tab may
        // still carry a stale `deleted` mark — clear it on reload
        if (get().buffers[tab.id]?.oversized) {
          // paged viewer — a fresh oversized marker restarts the stream
          if (tab.deleted)
            usePanes.getState().patchTab(tab.id, { deleted: false })
          get().markOversized(tab.id)
          continue
        }
        try {
          const read = await api.readFile(ws, c.path)
          if (tab.deleted)
            usePanes.getState().patchTab(tab.id, { deleted: false })
          get().setBuffer(tab.id, read.content, read.etag, read.encoding)
        } catch {
          /* raced with a delete — next event settles it */
        }
      }
    }
  },

  /* ws reconnect / missed events: live events are at-most-once — a drop
   * means open buffers silently diverged from disk. Re-stat every open
   * file tab; clean ones reload, dirty ones surface on save via etag. */
  reconcileBuffers: async () => {
    for (const t of allFileTabs()) {
      if (!t.ws || !t.path) continue
      if (get().buffers[t.id]?.oversized) {
        // no full read for the cap-sized file — re-mark so the paged
        // viewer restarts its stream against the new bytes
        get().markOversized(t.id)
        continue
      }
      try {
        const read = await api.readFile(t.ws, t.path)
        const cur = get().buffers[t.id]
        if (cur && cur.etag !== read.etag) {
          if (!t.dirty) {
            if (t.deleted) usePanes.getState().patchTab(t.id, { deleted: false })
            get().setBuffer(t.id, read.content, read.etag, read.encoding)
          }
        }
      } catch (e) {
        // 404 = the file (or workspace) is definitively gone — treat it
        // like a live delete event. Anything else (socket mid-reconnect,
        // 5xx, abort) is transient: closing tabs on it would wipe the
        // workbench on every network blip.
        if (!(e instanceof ApiError) || e.status !== 404) continue
        if (!t.dirty) get().closeFile(t.id)
        else usePanes.getState().patchTab(t.id, { deleted: true })
      }
    }
  },
}))

/* Remote edits/saves from other windows land as direct buffer/backup
 * writes — deliberately NOT through noteEdit/saveFile, so they can never
 * echo back onto the channel. The editors already render
 * `backups[id] ?? buffers[id].content` as live text, so a mirrored edit
 * paints itself (code: model.setValue in the buffer effect; canvas:
 * liveText → ingest). */
fileSync?.addEventListener("message", (e) => {
  const m = e.data as FileSyncMsg
  const wb = useWorkbench.getState()
  if (!(m.id in wb.buffers)) return // file isn't open in this window

  if (m.t === "edit") {
    if (m.text === wb.buffers[m.id]?.content) {
      // remote returned to the saved baseline — drop our mirror
      if (m.id in wb.backups) {
        useWorkbench.setState((s) => {
          const { [m.id]: _gone, ...backups } = s.backups
          return { backups }
        })
        usePanes.getState().patchTab(m.id, { dirty: false })
      }
      return
    }
    if (wb.backups[m.id] === m.text) return // already mirrored
    useWorkbench.setState((s) => ({
      backups: { ...s.backups, [m.id]: m.text },
    }))
    usePanes.getState().patchTab(m.id, { dirty: true, preview: false })
    return
  }

  // "saved": advance the baseline everywhere this file is open. A mirror
  // backup equal to the saved bytes — or to the saver's pre-stamp live
  // text (canvas serialize rewrites meta.modified at save, so identical
  // graphs produce different bytes) — means this window is now clean
  // too; a divergent backup stays dirty and merges via the etag path
  // on its own save — remote saves never silently discard local edits.
  const b = wb.backups[m.id]
  const clean =
    b === undefined || b === m.content || (m.prevText !== undefined && b === m.prevText)
  useWorkbench.setState((s) => {
    const { [m.id]: _gone, ...rest } = s.backups
    return {
      buffers: {
        ...s.buffers,
        [m.id]: {
          content: m.content,
          etag: m.etag ?? s.buffers[m.id]?.etag,
          encoding: s.buffers[m.id]?.encoding,
        },
      },
      backups: clean ? rest : s.backups,
    }
  })
  if (clean) usePanes.getState().patchTab(m.id, { dirty: false })
})

// Drop diffContents entries for closed diff tabs — the map is
// unbounded otherwise.
usePanes.subscribe((s, prev) => {
  if (s.panes === prev.panes || diffContents.size === 0) return
  const open = new Set(
    Object.values(s.panes).flatMap((p) => p.tabs.map((t) => t.id))
  )
  for (const id of diffContents.keys()) if (!open.has(id)) diffContents.delete(id)
})

// Hot-exit backups are backend-owned (workspace scope) — unsaved edits
// survive refresh and follow the workspace to another machine.
const BACKUPS_KEY = "ui.editor-backups"
let backupT: ReturnType<typeof setTimeout> | undefined
useWorkbench.subscribe((s, prev) => {
  if (s.backups === prev.backups) return
  clearTimeout(backupT)
  backupT = setTimeout(
    () =>
      api.setSetting(BACKUPS_KEY, s.backups, "workspace").catch(() => {}),
    800
  )
})
