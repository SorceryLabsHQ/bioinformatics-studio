/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { beforeEach, describe, expect, it, vi } from "vitest"

const readFile = vi.fn()
const writeFile = vi.fn()
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>()
  return {
    ...actual,
    api: {
      ...actual.api,
      readFile: (...a: unknown[]) => readFile(...a),
      writeFile: (...a: unknown[]) => writeFile(...a),
    },
  }
})

vi.mock("sonner", () => ({
  toast: { warning: vi.fn(), info: vi.fn(), error: vi.fn(), success: vi.fn() },
}))

// capture the ws handler subscribeFileSync registers — tests emit
// files.changed/ws.open through it directly
const wsBox = vi.hoisted(() => ({
  handler: null as null | ((ev: { type: string; data: unknown }) => void),
}))
vi.mock("@/lib/ws", () => ({
  subscribeWs: (h: (ev: { type: string; data: unknown }) => void) => {
    wsBox.handler = h
    return () => {}
  },
}))
import { toast } from "sonner"
import { ApiError } from "@/lib/api"
import { useWorkbench, fileTabId, openDiff, subscribeFileSync } from "./workbench"
import { diffContents } from "@/lib/diff-contents"
import { usePanes } from "@/stores/panes"

const S = () => useWorkbench.getState()
const FILE = { name: "a.py", path: "a.py", type: "file", size: 3, mtime: 0, etag: "e1", content: "x=1", encoding: "utf-8" }

const allTabs = () =>
  Object.values(usePanes.getState().panes).flatMap((p) => p.tabs)
const tab = (id: string) => allTabs().find((t) => t.id === id)

beforeEach(() => {
  useWorkbench.setState({ buffers: {}, backups: {} })
  usePanes.setState({ hydrated: false, areas: { editor: null, bottom: null }, panes: {}, focused: { editor: null, bottom: null }, drag: null })
  usePanes.getState().hydrate(null)
  readFile.mockReset().mockResolvedValue({ ...FILE })
  writeFile.mockReset().mockResolvedValue({ ...FILE, etag: "e2" })
})

describe("openFile — preview vs pinned", () => {
  it("opens a preview tab with the buffer loaded", async () => {
    await S().openFile("w1", "a.py")
    expect(readFile).toHaveBeenCalledWith("w1", "a.py")
    expect(tab(fileTabId("w1", "a.py"))).toMatchObject({ preview: true, title: "a.py" })
    expect(S().buffers[fileTabId("w1", "a.py")]).toMatchObject({ content: "x=1", etag: "e1" })
  })

  it("single-click preview is replaced by the next preview", async () => {
    await S().openFile("w1", "a.py")
    await S().openFile("w1", "b.py")
    expect(allTabs()).toHaveLength(1)
    expect(allTabs()[0].id).toBe(fileTabId("w1", "b.py"))
  })

  it("pinned tabs survive a new preview open", async () => {
    await S().openFile("w1", "a.py", { pinned: true })
    await S().openFile("w1", "b.py")
    expect(allTabs().map((t) => t.id)).toEqual([fileTabId("w1", "a.py"), fileTabId("w1", "b.py")])
  })

  it("reopening an existing tab just activates; pinned re-open pins it", async () => {
    await S().openFile("w1", "a.py")
    await S().openFile("w1", "a.py", { pinned: true })
    expect(allTabs()).toHaveLength(1)
    expect(allTabs()[0].preview).toBe(false)
  })
})

describe("openFile — docks to the editor area only", () => {
  const onlyBottomPane = () => {
    const ps = usePanes.getState()
    const edPane = ps.focused.editor!
    ps.openTab("editor", { id: "tmp", kind: "file", title: "tmp" })
    ps.closeTab("editor", edPane, "tmp") // empties + prunes the editor leaf
    ps.newTab("bottom") // a live terminal pane
    return usePanes.getState().focused.bottom!
  }

  it("with only terminals open, an explorer open creates an editor pane", async () => {
    const botPane = onlyBottomPane()
    expect(usePanes.getState().areas.editor).toBeNull()

    await S().openFile("w1", "a.py")

    const st = usePanes.getState()
    expect(st.findTab(fileTabId("w1", "a.py"))?.area).toBe("editor")
    expect(st.panes[botPane].tabs.every((t) => t.kind === "terminal")).toBe(true)
  })

  it("a foreign (bottom) paneId is ignored — still docks in the editor", async () => {
    const ps = usePanes.getState()
    ps.newTab("bottom")
    const botPane = usePanes.getState().focused.bottom!

    await S().openFile("w1", "a.py", { paneId: botPane })

    const st = usePanes.getState()
    expect(st.findTab(fileTabId("w1", "a.py"))?.area).toBe("editor")
    expect(st.panes[botPane].tabs.every((t) => t.kind === "terminal")).toBe(true)
  })

  it("an explicit bottom-area open (drag-drop) docks in the bottom", async () => {
    const ps = usePanes.getState()
    ps.newTab("bottom")
    const botPane = usePanes.getState().focused.bottom!

    await S().openFile("w1", "a.py", { area: "bottom" })

    const st = usePanes.getState()
    expect(st.findTab(fileTabId("w1", "a.py"))).toEqual({
      area: "bottom",
      paneId: botPane,
    })
  })

  it("re-open of a bottom-docked file activates it there — no duplicate", async () => {
    const ps = usePanes.getState()
    ps.newTab("bottom")
    await S().openFile("w1", "a.py", { area: "bottom" })
    readFile.mockClear()

    await S().openFile("w1", "a.py") // explorer-style re-open

    const st = usePanes.getState()
    expect(allTabs().filter((t) => t.id === fileTabId("w1", "a.py"))).toHaveLength(1)
    expect(st.findTab(fileTabId("w1", "a.py"))?.area).toBe("bottom")
    expect(readFile).not.toHaveBeenCalled() // buffer already loaded
  })
})

describe("dirty + save", () => {
  it("typing hardens a preview tab; save clears dirty + keeps new etag", async () => {
    await S().openFile("w1", "a.py")
    const id = fileTabId("w1", "a.py")
    S().markDirty(id, true)
    expect(tab(id)).toMatchObject({ dirty: true, preview: false })
    await S().saveFile(id, "x=2")
    expect(writeFile).toHaveBeenCalledWith("w1", "a.py", "x=2", "e1")
    expect(tab(id)?.dirty).toBe(false)
    expect(S().buffers[id].etag).toBe("e2")
  })

  it("an edit landing mid-save stays dirty — the newer text isn't swept", async () => {
    await S().openFile("w1", "a.py")
    const id = fileTabId("w1", "a.py")
    S().noteEdit(id, "x=2")

    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    writeFile.mockImplementationOnce(async () => {
      await gate
      return { ...FILE, etag: "e2" }
    })
    const saving = S().saveFile(id, "x=2")
    S().noteEdit(id, "x=2\n# typed while saving") // mid-flight edit
    release()
    await saving

    // the baseline advances to the saved bytes, but the newer text
    // stays the live unsaved buffer — close/crash can't lose it
    expect(tab(id)?.dirty).toBe(true)
    expect(S().backups[id]).toBe("x=2\n# typed while saving")
    expect(S().buffers[id]).toMatchObject({ content: "x=2", etag: "e2" })
  })

  it("the saved broadcast carries the PRE-write live text, not a mid-flight edit", async () => {
    await S().openFile("w1", "a.py")
    const id = fileTabId("w1", "a.py")
    S().noteEdit(id, "x=2")
    const seen: { t: string; prevText?: string }[] = []
    const listener = new BroadcastChannel("sorcery:file-buffers")
    listener.addEventListener("message", (e) => seen.push(e.data))
    try {
      let release!: () => void
      const gate = new Promise<void>((r) => (release = r))
      writeFile.mockImplementationOnce(async () => {
        await gate
        return { ...FILE, etag: "e2" }
      })
      const saving = S().saveFile(id, "x=2")
      S().noteEdit(id, "x=3")
      release()
      await saving
      await new Promise((r) => setTimeout(r, 20)) // channel delivery is a macrotask
      const saved = seen.find((m) => m.t === "saved")
      // remote windows holding "x=3" must NOT treat it as saved text
      expect(saved?.prevText).toBe("x=2")
    } finally {
      listener.close()
    }
  })

  it("same guard on forceSaveFile", async () => {
    await S().openFile("w1", "a.py")
    const id = fileTabId("w1", "a.py")
    S().noteEdit(id, "x=2")
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    writeFile.mockImplementationOnce(async () => {
      await gate
      return { ...FILE, etag: "e2" }
    })
    const saving = S().forceSaveFile(id, "x=2")
    S().noteEdit(id, "x=3")
    release()
    await saving
    expect(tab(id)?.dirty).toBe(true)
    expect(S().backups[id]).toBe("x=3")
  })
})

describe("onFsEvent — external changes", () => {
  it("updated clean buffer → silent reload", async () => {
    await S().openFile("w1", "a.py")
    const id = fileTabId("w1", "a.py")
    readFile.mockResolvedValue({ ...FILE, content: "new", etag: "e3" })
    await S().onFsEvent("w1", [{ type: "updated", path: "a.py" }])
    expect(S().buffers[id].content).toBe("new")
  })

  it("updated dirty buffer → untouched (user wins)", async () => {
    await S().openFile("w1", "a.py")
    const id = fileTabId("w1", "a.py")
    S().markDirty(id, true)
    await S().onFsEvent("w1", [{ type: "updated", path: "a.py" }])
    expect(readFile).toHaveBeenCalledTimes(1) // only the open
  })

  it("deleted clean tab → closes; deleted dirty tab → kept + flagged", async () => {
    await S().openFile("w1", "a.py", { pinned: true })
    await S().onFsEvent("w1", [{ type: "deleted", path: "a.py" }])
    expect(allTabs()).toHaveLength(0)

    await S().openFile("w1", "b.py", { pinned: true })
    const dirty = fileTabId("w1", "b.py")
    S().markDirty(dirty, true)
    await S().onFsEvent("w1", [{ type: "deleted", path: "b.py" }])
    expect(tab(dirty)).toMatchObject({ deleted: true })
  })
})

describe("save conflicts — merge, not banner", () => {
  it("412 → disjoint disk edit merges cleanly and lands", async () => {
    const { ApiError } = await import("@/lib/api")
    // base is 3 lines — ours edits line 1, disk appends a line
    readFile.mockResolvedValue({ ...FILE, content: "x=1\ny=1\nz=1", etag: "e1" })
    await S().openFile("w1", "a.py")
    const id = fileTabId("w1", "a.py")
    S().markDirty(id, true)

    readFile.mockResolvedValue({
      ...FILE,
      content: "x=1\ny=1\nz=1\n# theirs",
      etag: "disk-v2",
    })
    writeFile
      .mockRejectedValueOnce(new ApiError(412, { detail: "etag mismatch", etag: "disk-v2" }))
      .mockResolvedValueOnce({ ...FILE, etag: "e4" })

    await S().saveFile(id, "x=2\ny=1\nz=1")
    // merged text written with the disk etag — check+replace stays atomic
    expect(writeFile).toHaveBeenLastCalledWith(
      "w1", "a.py", "x=2\ny=1\nz=1\n# theirs", "disk-v2"
    )
    expect(tab(id)).toMatchObject({ dirty: false, conflictEtag: undefined })
    expect(S().buffers[id].content).toBe("x=2\ny=1\nz=1\n# theirs")
  })

  it("overlapping conflict → ours wins, save still lands", async () => {
    const { ApiError } = await import("@/lib/api")
    await S().openFile("w1", "a.py")
    const id = fileTabId("w1", "a.py")
    S().markDirty(id, true)

    readFile.mockResolvedValue({ ...FILE, content: "x=99", etag: "disk-v2" })
    writeFile
      .mockRejectedValueOnce(new ApiError(412, { detail: "etag mismatch", etag: "disk-v2" }))
      .mockResolvedValueOnce({ ...FILE, etag: "e4" })

    await S().saveFile(id, "x=2")
    expect(writeFile).toHaveBeenLastCalledWith("w1", "a.py", "x=2", "disk-v2")
    expect(tab(id)?.dirty).toBe(false)
  })

  it("conflict toast carries a Compare action that opens the diff tab", async () => {
    const { ApiError } = await import("@/lib/api")
    await S().openFile("w1", "a.py")
    const id = fileTabId("w1", "a.py")
    S().markDirty(id, true)

    readFile.mockResolvedValue({ ...FILE, content: "x=99", etag: "disk-v2" })
    writeFile
      .mockRejectedValueOnce(new ApiError(412, { detail: "m", etag: "disk-v2" }))
      .mockResolvedValueOnce({ ...FILE, etag: "e4" })

    await S().saveFile(id, "x=2")
    const call = vi.mocked(toast.warning).mock.calls.at(-1)
    const action = (call?.[1] as { action?: { label: string; onClick: () => void } })
      ?.action
    expect(action?.label).toBe("Compare")
    action!.onClick()
    const d = tab(`diff:${id}`)
    expect(d).toMatchObject({ kind: "diff" })
    // left = what was on disk, right = what was written
    expect(diffContents.get(`diff:${id}`)).toMatchObject({
      original: "x=99",
      modified: "x=2",
    })
  })

  it("disk churning under the save → refetches etag each round and converges", async () => {
    const { ApiError } = await import("@/lib/api")
    await S().openFile("w1", "a.py")
    const id = fileTabId("w1", "a.py")
    S().markDirty(id, true)

    readFile
      .mockResolvedValueOnce({ ...FILE, content: "x=1\nA", etag: "e-a" })
      .mockResolvedValueOnce({ ...FILE, content: "x=1\nA\nB", etag: "e-b" })
    writeFile
      .mockRejectedValueOnce(new ApiError(412, { detail: "m", etag: "e-a" }))
      .mockRejectedValueOnce(new ApiError(412, { detail: "m", etag: "e-b" }))
      .mockResolvedValueOnce({ ...FILE, etag: "e5" })
    await S().saveFile(id, "x=1")
    // ours identical to base at round 1 → merged text gains both appends
    expect(writeFile).toHaveBeenLastCalledWith("w1", "a.py", "x=1\nA\nB", "e-b")
    expect(writeFile).toHaveBeenCalledTimes(3)
    expect(tab(id)?.dirty).toBe(false)
  })

  it("forceSaveFile overwrites — retries ride the server's current etag", async () => {
    await S().openFile("w1", "a.py")
    const id = fileTabId("w1", "a.py")
    S().markDirty(id, true)
    usePanes.getState().patchTab(id, { conflictEtag: "disk-v2" })

    writeFile.mockResolvedValueOnce({ ...FILE, etag: "e4" })
    await S().forceSaveFile(id, "mine")
    expect(writeFile).toHaveBeenLastCalledWith("w1", "a.py", "mine", "disk-v2")
    expect(tab(id)).toMatchObject({ dirty: false, conflictEtag: undefined })
  })

  it("revertFile reloads disk and clears every flag", async () => {
    await S().openFile("w1", "a.py")
    const id = fileTabId("w1", "a.py")
    S().markDirty(id, true)
    usePanes.getState().patchTab(id, { deleted: true, conflictEtag: "x" })

    readFile.mockResolvedValue({ ...FILE, content: "on-disk", etag: "e9" })
    await S().revertFile(id)
    expect(tab(id)).toMatchObject({ dirty: false, deleted: false, conflictEtag: undefined })
    expect(S().buffers[id]).toMatchObject({ content: "on-disk", etag: "e9" })
  })
})

describe("hot-exit backups", () => {
  it("noteEdit drives dirty + backup; returning to disk text clears both", async () => {
    await S().openFile("w1", "a.py")
    const id = fileTabId("w1", "a.py")
    S().noteEdit(id, "x=1\n# unsaved")
    expect(tab(id)?.dirty).toBe(true)
    expect(S().backups[id]).toBe("x=1\n# unsaved")
    S().noteEdit(id, "x=1") // back to disk content
    expect(tab(id)?.dirty).toBe(false)
    expect(S().backups[id]).toBeUndefined()
  })

  it("hydrateBackups + restoreBuffers → buffer holds disk content, backup holds edits", async () => {
    await S().openFile("w1", "a.py")
    const id = fileTabId("w1", "a.py")
    // simulate persisted state from another session
    useWorkbench.setState({ buffers: {}, backups: {} })
    S().hydrateBackups({ [id]: "restored-edit" })
    readFile.mockResolvedValue({ ...FILE, content: "disk-v2", etag: "e7" })
    await S().restoreBuffers()
    expect(S().buffers[id].content).toBe("disk-v2") // baseline stays disk
    expect(S().backups[id]).toBe("restored-edit")  // edits sit in backup
  })

  it("save + revert + close all drop the backup", async () => {
    await S().openFile("w1", "a.py")
    const id = fileTabId("w1", "a.py")
    S().noteEdit(id, "unsaved")
    await S().saveFile(id, "unsaved")
    expect(S().backups[id]).toBeUndefined()

    S().noteEdit(id, "again")
    await S().revertFile(id)
    expect(S().backups[id]).toBeUndefined()

    S().noteEdit(id, "once more")
    S().closeFile(id)
    expect(S().backups[id]).toBeUndefined()
    expect(S().buffers[id]).toBeUndefined()
  })
})

describe("cross-window sync — fileSync receivers", () => {
  const bc = () => new BroadcastChannel("sorcery:file-buffers")
  const post = (m: unknown) => bc().postMessage(m)
  const flush = () => new Promise((r) => setTimeout(r, 20))

  it("remote edit mirrors into backups and marks the tab dirty", async () => {
    await S().openFile("w1", "a.py")
    const id = fileTabId("w1", "a.py")
    post({ t: "edit", id, text: "x=1\n# remote" })
    await flush()
    expect(S().backups[id]).toBe("x=1\n# remote")
    expect(tab(id)?.dirty).toBe(true)
  })

  it("remote save clears the mirror when the texts match (one saved — both saved)", async () => {
    await S().openFile("w1", "a.py")
    const id = fileTabId("w1", "a.py")
    // another window edits then saves — messages arrive in order
    post({ t: "edit", id, text: "x=2" })
    post({ t: "saved", id, content: "x=2", etag: "e9" })
    await flush()
    expect(S().buffers[id]).toMatchObject({ content: "x=2", etag: "e9" })
    expect(S().backups[id]).toBeUndefined()
    expect(tab(id)?.dirty).toBe(false)
  })

  it("remote save clears the mirror even when the saver stamped the bytes (runbook meta.modified)", async () => {
    await S().openFile("w1", "a.py")
    const id = fileTabId("w1", "a.py")
    // canvas ops broadcast the pre-stamp text; serialize() then rewrites
    // meta.modified → saved bytes differ from the mirrored edit text
    post({ t: "edit", id, text: "pre-stamp-bytes" })
    await flush()
    post({ t: "saved", id, content: "stamped-bytes", etag: "e9", prevText: "pre-stamp-bytes" })
    await flush()
    expect(S().buffers[id].content).toBe("stamped-bytes")
    expect(S().backups[id]).toBeUndefined()
    expect(tab(id)?.dirty).toBe(false)
  })

  it("remote save with prevText still protects a divergent dirty buffer", async () => {
    await S().openFile("w1", "a.py")
    const id = fileTabId("w1", "a.py")
    S().noteEdit(id, "mine") // local edit — not the saver's text
    post({ t: "saved", id, content: "stamped", etag: "e9", prevText: "pre-stamp" })
    await flush()
    expect(S().buffers[id].content).toBe("stamped")
    expect(S().backups[id]).toBe("mine")
    expect(tab(id)?.dirty).toBe(true)
  })

  it("remote save keeps a divergent dirty buffer — ours still merges later", async () => {
    await S().openFile("w1", "a.py")
    const id = fileTabId("w1", "a.py")
    S().noteEdit(id, "mine") // local divergent edit
    post({ t: "saved", id, content: "theirs", etag: "e9" })
    await flush()
    expect(S().buffers[id].content).toBe("theirs") // baseline advanced
    expect(S().backups[id]).toBe("mine")          // our text preserved
    expect(tab(id)?.dirty).toBe(true)             // honestly still dirty
  })

  it("edits in the divergent window after a remote save don't loop", async () => {
    await S().openFile("w1", "a.py")
    const id = fileTabId("w1", "a.py")
    S().noteEdit(id, "mine")
    post({ t: "saved", id, content: "theirs", etag: "e9" })
    await flush()
    // typing in the still-dirty window — must not re-enter a loop
    S().noteEdit(id, "mine v2")
    await flush()
    expect(S().backups[id]).toBe("mine v2")
    expect(tab(id)?.dirty).toBe(true)
  })

  it("a receiver never processes a message for a file it doesn't have open", async () => {
    post({ t: "edit", id: fileTabId("w1", "closed.py"), text: "x" })
    post({ t: "saved", id: fileTabId("w1", "closed.py"), content: "x" })
    await flush()
    expect(S().buffers[fileTabId("w1", "closed.py")]).toBeUndefined()
    expect(S().backups[fileTabId("w1", "closed.py")]).toBeUndefined()
  })
})

describe("openDiff — conflict review tab", () => {
  it("opens a diff tab and registers contents under its id", async () => {
    await S().openFile("w1", "a.py")
    const id = fileTabId("w1", "a.py")
    openDiff(id, "w1", "a.py", "disk-text", "saved-text", "on disk", "saved")
    const d = tab(`diff:${id}`)
    expect(d).toMatchObject({ kind: "diff", ws: "w1", path: "a.py" })
    expect(diffContents.get(`diff:${id}`)).toMatchObject({
      original: "disk-text",
      modified: "saved-text",
      originalLabel: "on disk",
    })
  })

  it("closing the diff tab drops its contents", async () => {
    await S().openFile("w1", "a.py")
    const id = fileTabId("w1", "a.py")
    openDiff(id, "w1", "a.py", "a", "b", "l", "r")
    const loc = usePanes.getState().findTab(`diff:${id}`)!
    usePanes.getState().closeTab(loc.area, loc.paneId, `diff:${id}`)
    expect(diffContents.has(`diff:${id}`)).toBe(false)
  })
})

describe("refresh persistence — the tab-wipe regression", () => {
  const flush = () => new Promise((r) => setTimeout(r, 0))

  it("the first ws.open does NOT reconcile (restoreBuffers owns boot state)", async () => {
    await S().openFile("w1", "a.py")
    subscribeFileSync()
    expect(wsBox.handler).toBeTruthy()
    const spy = vi.spyOn(useWorkbench.getState(), "reconcileBuffers")
    wsBox.handler!({ type: "ws.open", data: null }) // initial connect
    await flush()
    expect(spy).not.toHaveBeenCalled()
    wsBox.handler!({ type: "ws.open", data: null }) // a real reconnect
    await flush()
    expect(spy).toHaveBeenCalledTimes(1)
  })

  it("restoreBuffers keeps a 404'd tab but marks it deleted", async () => {
    await S().openFile("w1", "a.py")
    // simulate a refresh: buffers gone, tab restored, file now 404s
    useWorkbench.setState({ buffers: {} })
    readFile.mockRejectedValue(new ApiError(404, { detail: "nope" }))
    await S().restoreBuffers()
    expect(tab(fileTabId("w1", "a.py"))).toMatchObject({ deleted: true })
  })

  it("restoreBuffers leaves a transiently-failed tab untouched", async () => {
    await S().openFile("w1", "a.py")
    useWorkbench.setState({ buffers: {} })
    readFile.mockRejectedValue(new Error("network down"))
    await S().restoreBuffers()
    const t = tab(fileTabId("w1", "a.py"))
    expect(t).toBeTruthy()
    expect(t!.deleted).toBeUndefined()
  })

  it("reconcile closes clean tabs only on 404 — transient errors survive", async () => {
    await S().openFile("w1", "a.py")
    await S().openFile("w1", "b.py", { pinned: true })
    readFile.mockImplementation((_ws: string, path: string) =>
      path === "a.py"
        ? Promise.reject(new ApiError(404, { detail: "gone" }))
        : Promise.reject(new Error("socket blip"))
    )
    await S().reconcileBuffers()
    expect(tab(fileTabId("w1", "a.py"))).toBeUndefined()   // truly deleted
    expect(tab(fileTabId("w1", "b.py"))).toBeTruthy()      // transient — kept
  })

  it("reconcile marks a dirty 404'd tab deleted instead of closing it", async () => {
    await S().openFile("w1", "a.py")
    const id = fileTabId("w1", "a.py")
    S().noteEdit(id, "unsaved work")
    readFile.mockRejectedValue(new ApiError(404, { detail: "gone" }))
    await S().reconcileBuffers()
    expect(tab(id)).toMatchObject({ deleted: true, dirty: true })
  })
})

describe("files.open — agent file births open a tab", () => {
  const flush = () => new Promise((r) => setTimeout(r, 0))

  it("opens a pinned tab + loads the buffer", async () => {
    subscribeFileSync()
    wsBox.handler!({ type: "files.open", data: { ws: "w1", path: "new.txt" } })
    await flush()
    const t = tab(fileTabId("w1", "new.txt"))
    expect(t).toMatchObject({ kind: "file", preview: false })
    expect(readFile).toHaveBeenCalledWith("w1", "new.txt")
    expect(S().buffers[fileTabId("w1", "new.txt")]).toMatchObject({ content: "x=1" })
  })

  it("a second birth doesn't clobber the first tab", async () => {
    subscribeFileSync()
    wsBox.handler!({ type: "files.open", data: { ws: "w1", path: "a.txt" } })
    wsBox.handler!({ type: "files.open", data: { ws: "w1", path: "b.txt" } })
    await flush()
    expect(tab(fileTabId("w1", "a.txt"))).toBeTruthy()
    expect(tab(fileTabId("w1", "b.txt"))).toBeTruthy()
  })

  it("a missing file errors quietly — no tab, no throw", async () => {
    subscribeFileSync()
    readFile.mockRejectedValue(new ApiError(404, { detail: "gone" }))
    wsBox.handler!({ type: "files.open", data: { ws: "w1", path: "ghost.txt" } })
    await flush()
    expect(tab(fileTabId("w1", "ghost.txt"))).toBeUndefined()
    expect(toast.error).toHaveBeenCalled()
  })

  it("malformed payloads are ignored", async () => {
    subscribeFileSync()
    wsBox.handler!({ type: "files.open", data: {} })
    wsBox.handler!({ type: "files.open", data: { ws: "w1" } })
    await flush()
    expect(allTabs()).toHaveLength(0)
  })
})
