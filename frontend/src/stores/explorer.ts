/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* File explorer state — one store, backend-owned truth.

Model: children are cached per (workspace, dir) and lazily fetched on
expand. `files.changed` events invalidate/refetch only the affected
parent dirs — the watcher already tells us exactly what moved, so we
never refetch the whole tree.

Dirs are identified by their path RELATIVE to the workspace root
("" = root). Selection/rename/clipboard keep {ws, path} pairs so
multi-root never collides.
*/

import { create } from "zustand"
import {
  api,
  type FileStat,
  type FsChange,
  type GitInfo,
  type WorkspaceFolder,
} from "@/lib/api"
import { standaloneWindow } from "@/lib/standalone"
import { subscribeWs } from "@/lib/ws"

export const ROOT = ""

export function parentDir(rel: string): string {
  const i = rel.lastIndexOf("/")
  return i === -1 ? ROOT : rel.slice(0, i)
}
export function baseName(rel: string): string {
  const i = rel.lastIndexOf("/")
  return rel.slice(i + 1)
}
export function joinRel(dir: string, name: string): string {
  return dir === ROOT ? name : `${dir}/${name}`
}

/** Absolute fs path for a workspace-relative path ("" = the root
 *  itself). Falls back to the rel path if the workspace isn't loaded. */
export function absPath(ws: string, rel: string): string {
  const root = useExplorer
    .getState()
    .workspaces.find((w) => w.id === ws)?.path
  if (!root) return rel
  return rel ? `${root.replace(/\/+$/, "")}/${rel}` : root
}

export type ExplorerNode = FileStat & { rel: string }

type Clipboard = { ws: string; path: string; op: "copy" | "cut" } | null
type Creating = { ws: string; dir: string; kind: "file" | "dir" } | null
type Renaming = { ws: string; path: string } | null

interface ExplorerState {
  workspaces: WorkspaceFolder[]
  /** ws id -> dir rel-path -> children (present = fetched) */
  dirs: Record<string, Record<string, ExplorerNode[]>>
  expanded: Set<string>
  /** focused item — creationTarget/paste anchor; also inside `selection` */
  selected: { ws: string; path: string } | null
  /** multi-select: "ws path" keys (same key() shape as `expanded`) */
  selection: Set<string>
  /** shift-click range start */
  anchor: { ws: string; path: string } | null
  /** bumped by reveal() — rows scroll the focused item into view on it */
  revealSeq: number
  clipboard: Clipboard
  creating: Creating
  renaming: Renaming
  /* share-as-spell dialog target — set by the tree context menu */
  shareTarget: { ws: string; rel: string } | null
  error: string | null
  /** ws id -> git decorations ({repo:false} once probed & not a repo) */
  git: Record<string, GitInfo>
  showHidden: boolean

  init: () => Promise<void>
  refreshGit: (ws: string) => Promise<void>
  toggleHidden: () => void
  addWorkspace: (path: string, name?: string) => Promise<void>
  /** Adopt a folder object the caller already holds (e.g. the default
   *  workspace the server re-seeded) — same state adoption as
   *  addWorkspace without re-registering. */
  adoptWorkspace: (folder: WorkspaceFolder) => Promise<void>
  removeWorkspace: (ws: string) => Promise<void>
  toggleExpand: (ws: string, dir: string) => Promise<void>
  refresh: (ws: string, dir: string) => Promise<void>
  select: (ws: string, path: string, mods?: { shift?: boolean; meta?: boolean }) => void
  clearSelection: () => void
  reveal: (ws: string, rel: string) => Promise<void>
  onFsEvent: (folder: string, changes: FsChange[]) => void

  startCreate: (ws: string, dir: string, kind: "file" | "dir") => void
  /** Where a toolbar "New File/Folder" lands: inside the selected dir,
   *  next to the selected file, or at the workspace root. Returns the
   *  SELECTED workspace too — selection can be in any folder. */
  creationTarget: (fallbackWs: string) => { ws: string; dir: string }
  commitCreate: (name: string) => Promise<void>
  startRename: (ws: string, path: string) => void
  commitRename: (name: string) => Promise<void>
  cancelEdit: () => void
  startShare: (ws: string, rel: string) => void
  clearShare: () => void
  remove: (ws: string, path: string) => Promise<void>
  removeMany: (ws: string, paths: string[]) => Promise<void>
  copy: (ws: string, path: string, cut?: boolean) => void
  paste: (ws: string, targetDir: string) => Promise<void>
  moveInto: (ws: string, src: string, dstDir: string) => Promise<void>
  dismissError: () => void
}

const key = (ws: string, path: string) => `${ws} ${path}`
const unkey = (k: string) => {
  const i = k.indexOf(" ")
  return { ws: k.slice(0, i), path: k.slice(i + 1) }
}

/** Flattened row order as rendered — the shift-click range domain.
 *  Collapsed/unloaded dirs contribute nothing: invisible rows can't
 *  be inside a range. */
const visiblePaths = (s: ExplorerState, ws: string): string[] => {
  const out: string[] = []
  const walk = (dir: string) => {
    for (const n of s.dirs[ws]?.[dir] ?? []) {
      if (!s.showHidden && n.name.startsWith(".")) continue
      out.push(n.rel)
      if (n.type === "directory" && s.expanded.has(key(ws, n.rel)))
        walk(n.rel)
    }
  }
  walk(ROOT)
  return out
}

/** Short human-readable error text from an api req() failure. */
let inited = false
/* reopened-state gate — the write-through subscriber below stays
 * silent until init has restored the persisted tree shape, so a boot
 * can't echo an empty/partial `expanded` over the saved one */
let explorerHydrated = false

const errText = (e: unknown): string =>
  e instanceof Error ? e.message : String(e)

export const useExplorer = create<ExplorerState>((set, get) => {
  /* git status is expensive vs a single fs event — coalesce bursts
   * (save dialogs, checkouts) into one refresh per workspace */
  const gitTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const scheduleGit = (ws: string) => {
    clearTimeout(gitTimers.get(ws))
    gitTimers.set(
      ws,
      setTimeout(() => {
        gitTimers.delete(ws)
        void get().refreshGit(ws)
      }, 400)
    )
  }

  /** Refetch every loaded dir that contains `rel` — a no-op for dirs
   *  never fetched (lazy tree: unloaded children don't exist to us). */
  const invalidateParents = async (ws: string, dirs: Set<string>) => {
    const loaded = get().dirs[ws] ?? {}
    await Promise.all(
      [...dirs].filter((d) => d in loaded).map((d) => get().refresh(ws, d))
    )
  }

  /** Mutating ops route failures here — the explorer surfaces `error`
   *  instead of swallowing rejects; a success clears it. Callers check
   *  the boolean, never a payload. */
  const run = async (fn: () => Promise<unknown>): Promise<boolean> => {
    try {
      await fn()
      if (get().error) set({ error: null })
      return true
    } catch (e) {
      set({ error: errText(e) })
      return false
    }
  }

  const purgeSubtree = (ws: string, dir: string) => {
    set((s) => {
      const wsDirs = { ...(s.dirs[ws] ?? {}) }
      const prefix = dir === ROOT ? "" : dir + "/"
      for (const k of Object.keys(wsDirs))
        if (k === dir || k.startsWith(prefix)) delete wsDirs[k]
      const expanded = new Set(
        [...s.expanded].filter(
          (k) => !k.startsWith(key(ws, dir + "/")) && k !== key(ws, dir)
        )
      )
      /* gone paths can't stay selected — a stale key would highlight
       * nothing but still feed removeMany/multi-drag */
      const gone = (p: string) =>
        dir === ROOT || p === dir || p.startsWith(dir + "/")
      const selection = new Set(
        [...s.selection].filter(
          (k) => !(k.startsWith(ws + " ") && gone(k.slice(ws.length + 1)))
        )
      )
      return {
        dirs: { ...s.dirs, [ws]: wsDirs },
        expanded,
        selection,
        selected:
          s.selected?.ws === ws && gone(s.selected.path)
            ? null
            : s.selected,
        anchor:
          s.anchor?.ws === ws && gone(s.anchor.path) ? null : s.anchor,
      }
    })
  }

  return {
    workspaces: [],
    dirs: {},
    expanded: new Set(),
    selected: null,
    selection: new Set(),
    anchor: null,
    revealSeq: 0,
    clipboard: null,
    creating: null,
    renaming: null,
    shareTarget: null,
    error: null,
    git: {},
    showHidden: (() => {
      try {
        return localStorage.getItem("sorcery.explorer.showHidden") === "1"
      } catch {
        return false
      }
    })(),

    init: async () => {
      /* palette/standalone windows can init before FileExplorer mounts —
       * one-shot so a second caller can't double-subscribe the ws feed */
      if (inited) return
      inited = true
      subscribeWs((ev) => {
        if (ev.type === "files.changed") {
          const d = ev.data as { folder: string; changes: FsChange[] }
          get().onFsEvent(d.folder, d.changes)
        } else if (
          /* the root vanished/returned or its watch died — the folder
           * badge (missing line-through) must reflect that live */
          ev.type === "files.workspace_missing" ||
          ev.type === "files.watch_started" ||
          ev.type === "files.watcher_failed"
        ) {
          void api
            .workspaces()
            .then((workspaces) => set({ workspaces }))
            .catch(() => {})
        }
      })
      const workspaces = await api.workspaces()
      set({ workspaces })
      for (const w of workspaces) {
        if (!w.missing) await get().refresh(w.id, ROOT)
        void get().refreshGit(w.id)
      }
      /* reopen-state — expanded dirs + the focused row are backend-
       * owned (workspace scope, same contract as ui.panes), so a
       * refresh or a different window restores the same tree shape */
      try {
        const s = await api.settings("workspace")
        const saved = s[EXPLORER_KEY] as
          | {
              expanded?: string[]
              selected?: { ws: string; path: string } | null
            }
          | undefined
        const liveWs = new Set(workspaces.map((w) => w.id))
        const expanded = new Set(
          (saved?.expanded ?? []).filter((k) => liveWs.has(unkey(k).ws))
        )
        set({
          expanded,
          selected:
            saved?.selected && liveWs.has(saved.selected.ws)
              ? saved.selected
              : null,
        })
        /* fetch children for every open dir — parents and leaves are
         * independent listDir calls, depth-sorted only for tidiness */
        const missing = new Set(
          workspaces.filter((w) => w.missing).map((w) => w.id)
        )
        const byDepth = [...expanded]
          .map(unkey)
          .filter(({ ws }) => !missing.has(ws))
          .sort(
            (a, b) =>
              a.path.split("/").length - b.path.split("/").length
          )
        await Promise.all(
          byDepth.map(({ ws, path }) =>
            get().refresh(ws, path).catch(() => {})
          )
        )
        /* scroll the restored selection into view once the rows that
         * could contain it are loaded */
        if (get().selected) set((s2) => ({ revealSeq: s2.revealSeq + 1 }))
      } catch {
        /* settings unreachable — the tree stays collapsed, harmless */
      }
      explorerHydrated = true
    },

    refreshGit: async (ws) => {
      try {
        const info = await api.gitStatus(ws)
        set((s) => ({ git: { ...s.git, [ws]: info } }))
      } catch {
        /* endpoint down / git absent — decorations just don't render */
      }
    },

    toggleHidden: () =>
      set((s) => {
        const showHidden = !s.showHidden
        try {
          localStorage.setItem(
            "sorcery.explorer.showHidden",
            showHidden ? "1" : "0"
          )
        } catch { /* private mode — session-only toggle */ }
        return { showHidden }
      }),

    addWorkspace: async (path, name) => {
      const folder = await api.addWorkspace(path, name)
      await get().adoptWorkspace(folder)
    },

    adoptWorkspace: async (folder) => {
      set((s) => ({
        workspaces: s.workspaces.some((w) => w.id === folder.id)
          ? s.workspaces
          : [...s.workspaces, folder],
      }))
      await get().refresh(folder.id, ROOT)
      void get().refreshGit(folder.id)
    },

    removeWorkspace: async (ws) => {
      await api.removeWorkspace(ws)
      set((s) => {
        const dirs = { ...s.dirs }
        delete dirs[ws]
        const git = { ...s.git }
        delete git[ws]
        return {
          workspaces: s.workspaces.filter((w) => w.id !== ws),
          dirs,
          git,
          expanded: new Set([...s.expanded].filter((k) => !k.startsWith(ws))),
          selected: s.selected?.ws === ws ? null : s.selected,
          selection: new Set(
            [...s.selection].filter((k) => !k.startsWith(ws + " "))
          ),
          anchor: s.anchor?.ws === ws ? null : s.anchor,
        }
      })
    },

    toggleExpand: async (ws, dir) => {
      const k = key(ws, dir)
      const isOpen = get().expanded.has(k)
      set((s) => {
        const expanded = new Set(s.expanded)
        if (isOpen) expanded.delete(k)
        else expanded.add(k)
        return { expanded }
      })
      if (!isOpen && !(dir in (get().dirs[ws] ?? {}))) {
        await get().refresh(ws, dir)
      }
    },

    refresh: async (ws, dir) => {
      const raw = await api.listDir(ws, dir)
      const children: ExplorerNode[] = raw.map((c) => ({
        ...c,
        rel: joinRel(dir, c.name),
      }))
      set((s) => ({
        dirs: { ...s.dirs, [ws]: { ...(s.dirs[ws] ?? {}), [dir]: children } },
      }))
    },

    select: (ws, path, mods) => {
      const k = key(ws, path)
      /* shift+click: replace the selection with the anchor→target
       * range over the VISIBLE order — matches list-view semantics */
      if (mods?.shift && get().anchor?.ws === ws) {
        const order = visiblePaths(get(), ws)
        const a = order.indexOf(get().anchor!.path)
        const b = order.indexOf(path)
        if (a !== -1 && b !== -1) {
          const [lo, hi] = a < b ? [a, b] : [b, a]
          set({
            selection: new Set(
              order.slice(lo, hi + 1).map((p) => key(ws, p))
            ),
            selected: { ws, path },
          })
          return
        }
      }
      /* cmd/ctrl+click toggles one row in/out of the selection */
      if (mods?.meta) {
        set((s) => {
          const selection = new Set(s.selection)
          if (selection.has(k)) selection.delete(k)
          else selection.add(k)
          return { selection, selected: { ws, path }, anchor: { ws, path } }
        })
        return
      }
      set({
        selected: { ws, path },
        anchor: { ws, path },
        selection: new Set([k]),
      })
    },

    clearSelection: () =>
      set({ selected: null, anchor: null, selection: new Set() }),

    reveal: async (ws, rel) => {
      // Expand every ancestor dir so the node becomes visible.
      const parts = rel.split("/")
      let dir = ROOT
      for (let i = 0; i < parts.length - 1; i++) {
        dir = joinRel(dir, parts[i])
        const k = key(ws, dir)
        if (!get().expanded.has(k)) {
          await get().toggleExpand(ws, dir)
        } else if (!(dir in (get().dirs[ws] ?? {}))) {
          await get().refresh(ws, dir)
        }
      }
      get().select(ws, rel)
      set((s) => ({ revealSeq: s.revealSeq + 1 }))
    },

    onFsEvent: (ws, changes) => {
      const parents = new Set<string>()
      const purges: string[] = []
      for (const c of changes) {
        if (c.type === "deleted") {
          purges.push(c.path)
          parents.add(parentDir(c.path))
        } else {
          parents.add(parentDir(c.path))
          if (c.type === "updated") parents.add(c.path) // may be a dir
        }
      }
      for (const p of purges) purgeSubtree(ws, p)
      void invalidateParents(ws, parents)
      scheduleGit(ws)
    },

    startCreate: (ws, dir, kind) => {
      set({ creating: { ws, dir, kind }, renaming: null })
      if (dir !== ROOT && !get().expanded.has(key(ws, dir))) {
        void get().toggleExpand(ws, dir)
      }
    },

    creationTarget: (fallbackWs) => {
      const sel = get().selected
      if (!sel) return { ws: fallbackWs, dir: ROOT }
      const ws = sel.ws
      const dirs = get().dirs[ws] ?? {}
      const listed = dirs[parentDir(sel.path)]?.find(
        (n) => n.rel === sel.path
      )
      // a dir is either typed "directory" in its parent's listing, or
      // it's a loaded key in the dir cache (only dirs get cached)
      const isDir =
        listed?.type === "directory" || (!listed && sel.path in dirs)
      return { ws, dir: isDir ? sel.path : parentDir(sel.path) }
    },

    commitCreate: async (name) => {
      const c = get().creating
      if (!c || !name.trim()) return set({ creating: null })
      const path = joinRel(c.dir, name.trim())
      const ok = await run(async () => {
        if (c.kind === "file") await api.writeFile(c.ws, path, "")
        else await api.mkdir(c.ws, path)
      })
      if (!ok) return // keep the input open so the name isn't lost
      set({ creating: null, selected: { ws: c.ws, path } })
      await get().refresh(c.ws, c.dir)
    },

    startRename: (ws, path) => set({ renaming: { ws, path }, creating: null }),

    commitRename: async (name) => {
      const r = get().renaming
      if (!r || !name.trim()) return set({ renaming: null })
      const dir = parentDir(r.path)
      const dst = joinRel(dir, name.trim())
      if (dst !== r.path) {
        const ok = await run(() => api.movePath(r.ws, r.path, dst))
        if (!ok) return // keep the rename input open
        purgeSubtree(r.ws, r.path)
        await invalidateParents(r.ws, new Set([dir]))
      }
      set({ renaming: null, selected: { ws: r.ws, path: dst } })
    },

    cancelEdit: () => set({ creating: null, renaming: null }),

    startShare: (ws, rel) => set({ shareTarget: { ws, rel } }),
    clearShare: () => set({ shareTarget: null }),

    remove: async (ws, path) => {
      /* dir-ness comes from the parent's listing OR the dir cache —
       * a collapsed non-empty dir has no loaded children, and passing
       * recursive=false would 409 silently */
      const isDir =
        path in (get().dirs[ws] ?? {}) ||
        get().dirs[ws]?.[parentDir(path)]?.find(
          (n) => n.rel === path
        )?.type === "directory"
      const ok = await run(() => api.deletePath(ws, path, isDir))
      if (!ok) return
      purgeSubtree(ws, path)
      const dir = parentDir(path)
      set((s) => ({
        selected: s.selected?.path === path ? null : s.selected,
      }))
      await get().refresh(ws, dir)
    },

    /* sequential: a failure stops the batch with `error` surfaced;
     * each remove() runs purgeSubtree which drops the stale keys */
    removeMany: async (ws, paths) => {
      for (const p of paths) await get().remove(ws, p)
    },

    copy: (ws, path, cut = false) =>
      set({ clipboard: { ws, path, op: cut ? "cut" : "copy" } }),

    paste: async (ws, targetDir) => {
      const cb = get().clipboard
      if (!cb) return
      /* move/copy resolve BOTH paths under one folder — a clipboard
       * from another workspace would land inside the SOURCE tree at a
       * bogus path. Cross-folder copy isn't supported; say so instead
       * of silently misplacing files. */
      if (cb.ws !== ws) {
        set({ error: "Paste works within one workspace folder only" })
        return
      }
      const dst = joinRel(targetDir, baseName(cb.path))
      const ok = await run(async () => {
        if (cb.op === "cut") {
          await api.movePath(cb.ws, cb.path, dst)
          purgeSubtree(cb.ws, cb.path)
          set({ clipboard: null })
        } else {
          await api.copyPath(cb.ws, cb.path, dst)
        }
      })
      if (!ok) return
      /* refresh BOTH the target dir and the source parent — the
       * watcher eventually covers this, but not with watch=false */
      await invalidateParents(ws, new Set([targetDir, parentDir(cb.path)]))
    },

    /* drag-to-move inside the tree — same guards as the backend plus
     * same-workspace (ops are single-folder) */
    moveInto: async (ws, src, dstDir) => {
      if (dstDir === src || dstDir.startsWith(src + "/")) {
        set({ error: "can't move a folder into itself" })
        return
      }
      if (parentDir(src) === dstDir) return // already there — no-op
      const dst = joinRel(dstDir, baseName(src))
      const ok = await run(() => api.movePath(ws, src, dst))
      if (!ok) return
      purgeSubtree(ws, src)
      await invalidateParents(ws, new Set([parentDir(src), dstDir]))
      set({ selected: { ws, path: dst } })
    },

    dismissError: () => set({ error: null }),
  }
})

/* explorer reopen-state rides the same backend settings contract as
 * ui.panes — debounced write-through on every expand/select change,
 * hydrate on init. Standalone Move-to-New-Window views never write:
 * the main window's tree is truth. */
const EXPLORER_KEY = "ui.explorer"
let explorerSaveT: ReturnType<typeof setTimeout> | undefined
useExplorer.subscribe((s, prev) => {
  if (!explorerHydrated || standaloneWindow) return
  if (s.expanded === prev.expanded && s.selected === prev.selected) return
  clearTimeout(explorerSaveT)
  explorerSaveT = setTimeout(
    () =>
      api
        .setSetting(
          EXPLORER_KEY,
          { expanded: [...s.expanded], selected: s.selected },
          "workspace"
        )
        .catch(() => {}),
    400
  )
})
