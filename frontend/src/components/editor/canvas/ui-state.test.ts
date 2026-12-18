/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Persisted node view state — collapse + Output open/closed ride in the
 * .runbook (`ui.collapsed` / `ui.output_open`). A toggle on a clean file
 * is written silently (tab never goes dirty); on a dirty file it joins
 * the unsaved text; a failed write falls back to dirty. Everything here
 * runs against a fake disk so "close and reopen" is a real round trip. */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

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
      setSetting: vi.fn().mockResolvedValue(undefined),
      orchRunsFor: vi.fn().mockResolvedValue({ runs: [] }),
    },
  }
})

import { ApiError } from "@/lib/api"
import { useCanvas } from "./store"
import { useWorkbench, fileTabId } from "@/lib/workbench"
import { usePanes } from "@/stores/panes"
import { emptyRunbook, parseRunbook, serializeRunbook, type Runbook } from "./model/types"
import { setNodeUi, toggleCollapse, uiSaveSettled } from "./ui-state"
import { toggleNodeLogs } from "./run"
import "./bridge" // registers the canvas save handler the silent save uses

const TAB = fileTabId("w1", "pipe.runbook")

const dataNode = (id: string, ref = "sys:data:bool"): Runbook["nodes"][number] => ({
  id,
  kind: "tool",
  ref,
  params: { value: false },
  in: [],
  out: [{ id: "value", dtype: "bool" }],
  ui: { x: 0, y: 0 },
})
const scriptNode = (id: string): Runbook["nodes"][number] => ({
  id,
  kind: "script",
  ref: "sys:script:python",
  params: { code: "@node\ndef f():\n    return {}\n" },
  in: [],
  out: [{ id: "x", dtype: "any" }],
  ui: { x: 200, y: 0 },
})

const seedText = () =>
  serializeRunbook({
    ...emptyRunbook("v"),
    nodes: [dataNode("a"), dataNode("b", "sys:data:int"), scriptNode("c")],
  })

/* gates held by in-flight-write tests — always released on cleanup so a
 * failing assertion can't leave a write hanging for the next test */
const gates: (() => void)[] = []
const gate = () => {
  let release!: () => void
  const p = new Promise<void>((r) => (release = r))
  gates.push(release)
  return { p, release }
}
afterEach(async () => {
  gates.splice(0).forEach((r) => r())
  await uiSaveSettled(TAB)
})

/* fake disk — etag-guarded like the real endpoint */
let disk: { content: string; etag: string; n: number }
let writes: string[]

const wire = () => {
  readFile.mockReset().mockImplementation(async () => ({
    name: "pipe.runbook",
    path: "pipe.runbook",
    type: "file",
    size: disk.content.length,
    mtime: 0,
    etag: disk.etag,
    content: disk.content,
    encoding: "utf-8",
  }))
  writeFile.mockReset().mockImplementation(async (_w, _p, text: string, etag?: string) => {
    if (etag !== disk.etag) throw new ApiError(412, { detail: "stale", etag: disk.etag })
    disk.content = text
    disk.etag = `e${++disk.n}`
    writes.push(text)
    return { etag: disk.etag }
  })
}

const open = async () => {
  await useWorkbench.getState().openFile("w1", "pipe.runbook")
  useCanvas.getState().ingest(TAB, useWorkbench.getState().buffers[TAB].content)
}
/** close the tab entirely, then reopen from whatever is on disk */
const reopen = async () => {
  useWorkbench.getState().closeFile(TAB)
  useCanvas.getState().dispose(TAB)
  await open()
}

const doc = () => useCanvas.getState().docs[TAB]
const tab = () => useWorkbench.getState().getTab(TAB)
const dirty = () => tab()?.dirty === true || TAB in useWorkbench.getState().backups
const collapsedIds = (text: string) =>
  parseRunbook(text).nodes.filter((n) => n.ui.collapsed).map((n) => n.id)
const modelCollapsed = () =>
  doc().model.nodes.filter((n) => n.ui.collapsed).map((n) => n.id)

beforeEach(async () => {
  useCanvas.setState({ docs: {} })
  useWorkbench.setState({ buffers: {}, backups: {} })
  usePanes.setState({
    hydrated: false,
    areas: { editor: null, bottom: null },
    panes: {},
    focused: { editor: null, bottom: null },
    drag: null,
  })
  usePanes.getState().hydrate(null)
  disk = { content: seedText(), etag: "e1", n: 1 }
  writes = []
  wire()
  await open()
})

describe("collapse persistence — the reported bug", () => {
  it("two collapsed nodes are still collapsed after closing and reopening the file", async () => {
    toggleCollapse(TAB, "a")
    toggleCollapse(TAB, "b")
    await uiSaveSettled(TAB)

    expect(collapsedIds(disk.content).sort()).toEqual(["a", "b"])
    await reopen()
    expect(modelCollapsed().sort()).toEqual(["a", "b"])
  })

  it("never marks the tab modified", async () => {
    toggleCollapse(TAB, "a")
    expect(dirty()).toBe(false) // not even transiently
    await uiSaveSettled(TAB)
    expect(dirty()).toBe(false)
  })

  it("expanding again removes the key — default state leaves no trace in the file", async () => {
    toggleCollapse(TAB, "a")
    await uiSaveSettled(TAB)
    toggleCollapse(TAB, "a")
    await uiSaveSettled(TAB)
    expect(JSON.parse(disk.content).nodes[0].ui).not.toHaveProperty("collapsed")
    expect(collapsedIds(disk.content)).toEqual([])
  })

  it("the editor's text and the saved bytes agree afterwards (no phantom reparse)", async () => {
    toggleCollapse(TAB, "a")
    await uiSaveSettled(TAB)
    const d = doc()
    expect(useWorkbench.getState().buffers[TAB].content).toBe(disk.content)
    useCanvas.getState().ingest(TAB, disk.content)
    expect(useCanvas.getState().docs[TAB]).toBe(d) // identity — not rebuilt
  })
})

describe("write coalescing", () => {
  it("a burst of toggles ends consistent and never writes more than leading+trailing", async () => {
    for (let i = 0; i < 7; i++) toggleCollapse(TAB, "a") // odd → collapsed
    await uiSaveSettled(TAB)
    expect(writes.length).toBeLessThanOrEqual(2)
    expect(collapsedIds(disk.content)).toEqual(["a"])
    expect(modelCollapsed()).toEqual(["a"])
  })

  it("toggles made while a write is in flight are not lost", async () => {
    const g = gate()
    const release = g.release
    const real = writeFile.getMockImplementation()!
    writeFile.mockImplementationOnce(async (...a: unknown[]) => {
      await g.p
      return real(...a)
    })
    toggleCollapse(TAB, "a")
    toggleCollapse(TAB, "b") // lands mid-flight
    release()
    await uiSaveSettled(TAB)
    expect(collapsedIds(disk.content).sort()).toEqual(["a", "b"])
  })

  it("a stale buffer re-ingested mid-flight (tab remount) can't undo the toggle", async () => {
    const g = gate()
    const release = g.release
    const real = writeFile.getMockImplementation()!
    writeFile.mockImplementationOnce(async (...a: unknown[]) => {
      await g.p
      return real(...a)
    })
    const baseline = useWorkbench.getState().buffers[TAB].content
    toggleCollapse(TAB, "a")
    useCanvas.getState().ingest(TAB, baseline) // what a remount does
    expect(modelCollapsed()).toEqual(["a"])
    release()
    await uiSaveSettled(TAB)
    expect(collapsedIds(disk.content)).toEqual(["a"])
  })
})

describe("lagging editor effect", () => {
  it("the first write's text re-ingested while the trailing write is in flight can't undo the second toggle", async () => {
    // React's ingest effect runs after the store flips, i.e. possibly
    // after the trailing write has already started
    const real = writeFile.getMockImplementation()!
    const g1 = gate()
    const g2 = gate()
    const release1 = g1.release
    const release2 = g2.release
    writeFile
      .mockImplementationOnce(async (...a: unknown[]) => { await g1.p; return real(...a) })
      .mockImplementationOnce(async (...a: unknown[]) => { await g2.p; return real(...a) })
    toggleCollapse(TAB, "a")
    toggleCollapse(TAB, "b") // trailing
    release1()
    await vi.waitFor(() => expect(writeFile).toHaveBeenCalledTimes(2))
    const t1 = writes[0]
    expect(collapsedIds(t1)).toEqual(["a"])
    useCanvas.getState().ingest(TAB, t1) // the lagging effect
    expect(modelCollapsed().sort()).toEqual(["a", "b"])
    release2()
    await uiSaveSettled(TAB)
    expect(collapsedIds(disk.content).sort()).toEqual(["a", "b"])
  })
})

describe("with unsaved edits", () => {
  it("does not save on the user's behalf — the toggle rides the unsaved text", async () => {
    useCanvas.getState().apply(TAB, [{ op: "move_node", id: "a", x: 9, y: 9 }])
    expect(dirty()).toBe(true)
    toggleCollapse(TAB, "a")
    await uiSaveSettled(TAB)

    expect(writes).toEqual([]) // nothing written behind the user's back
    expect(collapsedIds(useWorkbench.getState().backups[TAB])).toEqual(["a"])

    await useWorkbench.getState().saveFile(TAB, useCanvas.getState().serialize(TAB)!)
    expect(collapsedIds(disk.content)).toEqual(["a"])
    expect(parseRunbook(disk.content).nodes[0].ui.x).toBe(9)
  })

  it("an edit after a toggle keeps the collapse (text is built from the model)", async () => {
    toggleCollapse(TAB, "a")
    await uiSaveSettled(TAB)
    useCanvas.getState().apply(TAB, [{ op: "move_node", id: "b", x: 5, y: 5 }])
    expect(collapsedIds(useWorkbench.getState().backups[TAB])).toEqual(["a"])
  })

  it("undoing an unrelated edit doesn't touch the collapse", async () => {
    toggleCollapse(TAB, "a")
    await uiSaveSettled(TAB)
    useCanvas.getState().apply(TAB, [{ op: "move_node", id: "b", x: 5, y: 5 }])
    useCanvas.getState().undo(TAB)
    expect(modelCollapsed()).toEqual(["a"])
  })
})

describe("structural ops", () => {
  it("deleting a collapsed node and undoing it brings it back still collapsed", async () => {
    toggleCollapse(TAB, "a")
    await uiSaveSettled(TAB)
    useCanvas.getState().apply(TAB, [{ op: "remove_node", id: "a" }])
    useCanvas.getState().undo(TAB)
    expect(modelCollapsed()).toEqual(["a"])
  })
})

describe("failure handling", () => {
  it("a rejected write falls back to the normal modified state — nothing lost", async () => {
    writeFile.mockReset().mockRejectedValue(new ApiError(403, { detail: "read-only" }))
    toggleCollapse(TAB, "a")
    await uiSaveSettled(TAB)
    expect(modelCollapsed()).toEqual(["a"])
    expect(dirty()).toBe(true)
    expect(collapsedIds(useWorkbench.getState().backups[TAB])).toEqual(["a"])
  })

  it("a disk that changed underneath is merged, the toggle still lands", async () => {
    // someone else bumps the file between open and the toggle
    const other = parseRunbook(disk.content)
    other.nodes[1].ui.y = 77
    disk.content = serializeRunbook(other)
    disk.etag = "e9"
    toggleCollapse(TAB, "a")
    await uiSaveSettled(TAB)
    const saved = parseRunbook(disk.content)
    expect(saved.nodes[0].ui.collapsed).toBe(true)
    expect(saved.nodes[1].ui.y).toBe(77)
  })
})

describe("loading", () => {
  it("an external reload adopts the file's collapse state", async () => {
    const ext = parseRunbook(disk.content)
    ext.nodes[1].ui.collapsed = true
    useCanvas.getState().ingest(TAB, serializeRunbook(ext))
    expect(modelCollapsed()).toEqual(["b"])
  })

  it("resetCanvas (clear console) leaves collapse alone", async () => {
    toggleCollapse(TAB, "a")
    await uiSaveSettled(TAB)
    useCanvas.getState().resetCanvas(TAB)
    expect(modelCollapsed()).toEqual(["a"])
  })

  it("a broken file is a no-op, not a crash", async () => {
    useCanvas.getState().ingest(TAB, "not json")
    expect(() => toggleCollapse(TAB, "a")).not.toThrow()
    expect(writes).toEqual([])
  })

  it("unknown node id is a no-op", async () => {
    toggleCollapse(TAB, "nope")
    await uiSaveSettled(TAB)
    expect(writes).toEqual([])
  })
})

describe("Output section persistence", () => {
  it("a user toggle is saved, and an explicit close survives reopen", async () => {
    await toggleNodeLogs(TAB, "c") // open
    await uiSaveSettled(TAB)
    expect(parseRunbook(disk.content).nodes[2].ui.output_open).toBe(true)
    await toggleNodeLogs(TAB, "c") // close
    await uiSaveSettled(TAB)
    await reopen()
    expect(doc().model.nodes[2].ui.output_open).toBe(false)
  })

  it("the automatic open does NOT write the file", async () => {
    await toggleNodeLogs(TAB, "c", { persist: false })
    await uiSaveSettled(TAB)
    expect(writes).toEqual([])
    expect(doc().logsOpen.c).toBe(true)
    expect(dirty()).toBe(false)
  })

  it("an explicit value in the file wins over local state on ingest", async () => {
    await toggleNodeLogs(TAB, "c", { persist: false })
    const ext = parseRunbook(disk.content)
    ext.nodes[2].ui.output_open = false
    useCanvas.getState().ingest(TAB, serializeRunbook(ext))
    expect(doc().logsOpen.c).toBe(false)
  })

  it("data nodes never open an Output section", async () => {
    await toggleNodeLogs(TAB, "a")
    await uiSaveSettled(TAB)
    expect(writes).toEqual([])
  })
})

describe("generic setNodeUi", () => {
  it("only writes when something actually changed", async () => {
    setNodeUi(TAB, "a", { collapsed: false }) // already the default
    await uiSaveSettled(TAB)
    expect(writes).toEqual([])
  })
})

/* ── randomized: any interleaving must leave disk, editor and a fresh
 * reopen in agreement. Seeded so a failure reproduces exactly. ── */

function rng(seed: number) {
  let s = seed >>> 0
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0
    return s / 2 ** 32
  }
}

describe.each([1, 2, 3, 4, 5, 6])("random walk (seed %i)", (seed) => {
  it("disk, editor and reopen agree after every quiescent step", async () => {
    const r = rng(seed)
    const ids = ["a", "b"]
    for (let step = 0; step < 60; step++) {
      const roll = r()
      if (roll < 0.45) toggleCollapse(TAB, ids[Math.floor(r() * ids.length)])
      else if (roll < 0.65)
        useCanvas.getState().apply(TAB, [
          { op: "move_node", id: ids[Math.floor(r() * 2)], x: Math.floor(r() * 500), y: Math.floor(r() * 500) },
        ])
      else if (roll < 0.75) useCanvas.getState().undo(TAB)
      else if (roll < 0.9) {
        if (dirty())
          await useWorkbench.getState().saveFile(TAB, useCanvas.getState().serialize(TAB)!)
      } else {
        await uiSaveSettled(TAB)
        if (!dirty()) {
          // reopen must reproduce exactly what the editor showed
          const before = modelCollapsed()
          await reopen()
          expect(modelCollapsed(), `seed ${seed} step ${step}`).toEqual(before)
        }
      }
      await uiSaveSettled(TAB)
      // the editor's collapse state is what any persisted text says
      const live = useWorkbench.getState().backups[TAB] ?? disk.content
      expect(collapsedIds(live), `seed ${seed} step ${step}`).toEqual(modelCollapsed())
      // a clean tab means disk == editor, byte for byte on collapse state
      if (!dirty()) expect(collapsedIds(disk.content)).toEqual(modelCollapsed())
    }
  })
})
