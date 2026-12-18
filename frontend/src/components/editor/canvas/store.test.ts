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
      setSetting: vi.fn().mockResolvedValue(undefined),
    },
  }
})

import { useCanvas, canvasApply, canvasApplyFile, canvasRead, canvasReadFile } from "./store"
import { useWorkbench, fileTabId } from "@/lib/workbench"
import { usePanes } from "@/stores/panes"
import { emptyRunbook, parseRunbook, serializeRunbook } from "./model/types"

const TAB = fileTabId("w1", "pipe.runbook")

const openRunbook = async (content: string) => {
  readFile.mockResolvedValueOnce({
    name: "pipe.runbook",
    path: "pipe.runbook",
    type: "file",
    size: content.length,
    mtime: 0,
    etag: "e1",
    content,
    encoding: "utf-8",
  })
  await useWorkbench.getState().openFile("w1", "pipe.runbook")
  useCanvas.getState().ingest(TAB, useWorkbench.getState().buffers[TAB].content)
}

const doc = () => useCanvas.getState().docs[TAB]

beforeEach(() => {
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
  readFile.mockReset()
  writeFile.mockReset().mockResolvedValue({ etag: "e2" })
})

describe("canvas doc lifecycle", () => {
  it("ingests file text into a model; re-ingest on same text is a no-op", async () => {
    const text = serializeRunbook(emptyRunbook("HiC"))
    await openRunbook(text)
    expect(doc().model.name).toBe("HiC")
    const first = doc()
    useCanvas.getState().ingest(TAB, text)
    expect(useCanvas.getState().docs[TAB]).toBe(first) // identity — not rebuilt
  })

  it("broken file → doc.broken, canvas ops are no-ops that can't clobber", async () => {
    await openRunbook("not json")
    expect(doc().broken).toBeTruthy()
    const r = useCanvas.getState().apply(TAB, [{ op: "rename", name: "x" }])
    expect(r.applied).toHaveLength(0)
    expect(useCanvas.getState().serialize(TAB)).toBeNull()
  })

  it("closing the file (buffer drop) disposes the doc", async () => {
    await openRunbook(serializeRunbook(emptyRunbook()))
    expect(doc()).toBeDefined()
    useWorkbench.getState().closeFile(TAB)
    expect(useCanvas.getState().docs[TAB]).toBeUndefined()
  })
})

describe("ops → dirty pipeline", () => {
  it("an op marks the tab dirty and writes the serialized model as the backup", async () => {
    await openRunbook(serializeRunbook(emptyRunbook()))
    useCanvas.getState().apply(TAB, [
      { op: "add_node", node: { kind: "tool", ref: "sys:data:int", id: "n1", ui: { x: 0, y: 0 } } },
    ])
    const tab = usePanes.getState().panes[Object.keys(usePanes.getState().panes)[0]].tabs[0]
    expect(tab.dirty).toBe(true)
    const backup = useWorkbench.getState().backups[TAB]
    expect(backup).toContain('"sys:data:int"')
    // backup = canonical op text; serialize() = save text (stamps
    // meta.modified + bakes the live view) — same model, not same string
    expect(backup).toBe(serializeRunbook(doc().model))
    const saved = useCanvas.getState().serialize(TAB)!
    expect(JSON.parse(saved).meta.modified >= JSON.parse(backup).meta.modified).toBe(true)
  })

  it("editing back to the baseline clears dirty (same as typing back)", async () => {
    await openRunbook(serializeRunbook(emptyRunbook()))
    useCanvas.getState().apply(TAB, [{ op: "rename", name: "changed" }])
    useCanvas.getState().apply(TAB, [{ op: "rename", name: "Untitled runbook" }])
    const tab = Object.values(usePanes.getState().panes)[0].tabs[0]
    expect(tab.dirty).toBe(false)
    expect(useWorkbench.getState().backups[TAB]).toBeUndefined()
  })

  it("setDocEnv writes a real doc field — serialized, dirty, survives the round-trip", async () => {
    await openRunbook(serializeRunbook(emptyRunbook()))
    useCanvas.getState().setDocEnv(TAB, {
      python_env: "conda:rdkit",
      python: "/opt/conda/envs/rdkit/bin/python",
    })
    expect(doc().model.env).toMatchObject({ python_env: "conda:rdkit" })
    const backup = useWorkbench.getState().backups[TAB]
    expect(backup).toContain('"conda:rdkit"')
    // parsed back, the env block survives as a top-level extra
    const reparsed = parseRunbook(backup!)
    expect(reparsed.env).toMatchObject({
      python: "/opt/conda/envs/rdkit/bin/python",
    })
    // clearing removes the field entirely — the text returns to the
    // buffer baseline, so noteEdit drops the backup and dirty clears
    useCanvas.getState().setDocEnv(TAB, null)
    expect(doc().model.env).toBeUndefined()
    expect(useWorkbench.getState().backups[TAB]).toBeUndefined()
  })
})

describe("undo/redo", () => {
  it("undo restores the graph and dirty follows the text", async () => {
    const base = serializeRunbook(emptyRunbook())
    await openRunbook(base)
    useCanvas.getState().apply(TAB, [
      { op: "add_node", node: { kind: "tool", ref: "sys:data:int", id: "n1", ui: { x: 0, y: 0 } } },
    ])
    expect(doc().model.nodes).toHaveLength(1)
    useCanvas.getState().undo(TAB)
    expect(doc().model.nodes).toHaveLength(0)
    // back at baseline text → clean again
    const tab = Object.values(usePanes.getState().panes)[0].tabs[0]
    expect(tab.dirty).toBe(false)
    useCanvas.getState().redo(TAB)
    expect(doc().model.nodes).toHaveLength(1)
  })

  it("a new op clears the redo stack", async () => {
    await openRunbook(serializeRunbook(emptyRunbook()))
    useCanvas.getState().apply(TAB, [{ op: "rename", name: "a" }])
    useCanvas.getState().undo(TAB)
    useCanvas.getState().apply(TAB, [{ op: "rename", name: "b" }])
    expect(doc().redo).toHaveLength(0)
  })
})

describe("agent seam — canvasApply/canvasRead", () => {
  it("returns applied/rejected/touched — agent never re-reads the graph", async () => {
    await openRunbook(serializeRunbook(emptyRunbook()))
    const report = canvasApply(TAB, [
      { op: "add_node", node: { kind: "tool", ref: "sys:file:cooler", id: "n1", ui: { x: 0, y: 0 }, out: [{ id: "file", dtype: "file:cooler" }] } },
      { op: "add_node", node: { kind: "tool", ref: "sys:file:cooler", id: "n1", ui: { x: 0, y: 0 } } }, // dup
      { op: "add_edge", from: "n1.file", to: "n9.in" },
    ])
    expect(report.applied).toHaveLength(1)
    expect(report.rejected).toHaveLength(2)
    expect(report.rejected[0].error.code).toBe("duplicate_id")
    expect(report.rejected[1].error.code).toBe("node_not_found")
    expect(report.touched).toEqual(["n1"])
    // ✦ flag — machine activity is distinguishable
    expect(doc().agentTouched.n1).toBeGreaterThan(0)
  })

  it("user ops don't get agent rings", async () => {
    await openRunbook(serializeRunbook(emptyRunbook()))
    useCanvas.getState().apply(TAB, [
      { op: "add_node", node: { kind: "tool", ref: "sys:data:int", id: "n1", ui: { x: 0, y: 0 } } },
    ])
    expect(doc().agentTouched.n1).toBeUndefined()
  })

  it("canvasRead returns model + issues without UI state", async () => {
    await openRunbook(serializeRunbook(emptyRunbook()))
    canvasApply(TAB, [
      { op: "add_node", node: { kind: "tool", ref: "x", id: "n1", ui: { x: 0, y: 0 }, in: [{ id: "i", dtype: "string", required: true }] } },
    ])
    const r = canvasRead(TAB)
    expect(r.model?.nodes).toHaveLength(1)
    expect(r.issues[0].code).toBe("required_unconnected")
    expect(canvasRead("nope").model).toBeUndefined()
    expect(canvasRead("nope").ok).toBe(false)
  })

  it("scoped reads — summary and node slices without the whole graph", async () => {
    await openRunbook(serializeRunbook(emptyRunbook()))
    canvasApply(TAB, [
      { op: "add_node", node: { kind: "tool", ref: "sys:file:fastq", id: "n1", ui: { x: 0, y: 0 }, out: [{ id: "file", dtype: "file:fastq" }] } },
      { op: "add_node", node: { kind: "tool", ref: "sys:data:any", id: "n2", ui: { x: 300, y: 0 }, in: [{ id: "data", dtype: "any" }] } },
      { op: "add_edge", from: "n1.file", to: "n2.data" },
    ])
    const s = canvasRead(TAB, { scope: "summary" })
    expect(s.summary?.nodeCount).toBe(2)
    expect(s.summary?.edgeCount).toBe(1)
    expect(s.model).toBeUndefined()
    const n = canvasRead(TAB, { scope: "node", target: "n2" })
    expect(n.node?.id).toBe("n2")
    expect(n.edges).toHaveLength(1)
    const e = canvasRead(TAB, { scope: "edges", target: "n1" })
    expect(e.edges).toHaveLength(1)
    expect(e.edges?.[0].from).toBe("n1.file")
  })
})

describe("agent seam — closed-file ops (canvasApplyFile/canvasReadFile)", () => {
  const diskDoc = () =>
    serializeRunbook({
      ...emptyRunbook("Disk"),
      nodes: [
        {
          id: "n1",
          kind: "tool",
          ref: "sys:file:fastq",
          params: {},
          in: [],
          out: [{ id: "file", dtype: "file:fastq" }],
          ui: { x: 0, y: 0 },
        },
      ],
    })

  it("reads a file that has no open tab", async () => {
    readFile.mockResolvedValueOnce({ etag: "d1", content: diskDoc() })
    const r = await canvasReadFile("w1", "closed.runbook", { scope: "summary" })
    expect(r.ok).toBe(true)
    expect(r.summary?.name).toBe("Disk")
    expect(r.summary?.nodeCount).toBe(1)
  })

  it("applies ops to a closed file: read → ops → etag-protected write", async () => {
    readFile.mockResolvedValueOnce({ etag: "d1", content: diskDoc() })
    const r = await canvasApplyFile("w1", "closed.runbook", [
      { op: "add_node", node: { kind: "tool", ref: "sys:data:any", id: "w", ui: { x: 300, y: 0 }, in: [{ id: "data", dtype: "any" }] } },
      { op: "add_edge", from: "n1.file", to: "w.data" },
    ])
    expect(r.applied).toHaveLength(2)
    expect(r.fatal).toBeUndefined()
    // one write, carrying the read etag for conflict protection
    expect(writeFile).toHaveBeenCalledTimes(1)
    const [ws, path, content, etag] = writeFile.mock.calls[0]
    expect([ws, path, etag]).toEqual(["w1", "closed.runbook", "d1"])
    const written = JSON.parse(content)
    expect(written.nodes).toHaveLength(2)
    expect(written.edges).toHaveLength(1)
    // save-time modified stamp
    expect(written.meta.modified).toBeTruthy()
    // touched reports the wiring, no re-read needed
    expect(r.touched.sort()).toEqual(["n1", "w"])
    // no doc was created — closed-file ops never mount UI state
    expect(useCanvas.getState().docs[fileTabId("w1", "closed.runbook")]).toBeUndefined()
  })

  it("a parse-broken file fails fatally, never writes", async () => {
    readFile.mockResolvedValueOnce({ etag: "d1", content: "{bad json" })
    const r = await canvasApplyFile("w1", "broken.runbook", [{ op: "rename", name: "x" }])
    expect(r.fatal?.code).toBe("io_error")
    expect(r.applied).toHaveLength(0)
    expect(writeFile).not.toHaveBeenCalled()
  })

  it("an etag conflict surfaces as write_conflict, not a throw", async () => {
    readFile.mockResolvedValueOnce({ etag: "d1", content: diskDoc() })
    writeFile.mockRejectedValueOnce(new Error("412 precondition failed"))
    const r = await canvasApplyFile("w1", "closed.runbook", [{ op: "rename", name: "x" }])
    expect(r.fatal?.code).toBe("write_conflict")
  })

  it("an open tab routes through the doc path (buffer, not direct write)", async () => {
    await openRunbook(serializeRunbook(emptyRunbook("Open")))
    writeFile.mockReset()
    const r = await canvasApplyFile("w1", "pipe.runbook", [{ op: "rename", name: "via doc" }])
    expect(r.applied).toHaveLength(1)
    expect(writeFile).not.toHaveBeenCalled()
    expect(doc().model.name).toBe("via doc")
    // and reads see the doc's buffer state, not disk
    const read = await canvasReadFile("w1", "pipe.runbook")
    expect(read.model?.name).toBe("via doc")
  })

  it("a BROKEN open doc reports fatal/broken — never silently no-ops or reads disk", async () => {
    await openRunbook("{ not valid json")
    expect(doc().broken).toBeTruthy()
    readFile.mockReset()
    const r = await canvasApplyFile("w1", "pipe.runbook", [{ op: "rename", name: "x" }])
    expect(r.fatal?.code).toBe("broken")
    expect(r.applied).toHaveLength(0)
    const read = await canvasReadFile("w1", "pipe.runbook")
    expect(read.ok).toBe(false)
    expect(read.broken).toBeTruthy()
    expect(readFile).not.toHaveBeenCalled() // buffer is truth, not disk
  })
})

describe("save flow", () => {
  it("undo back to the SAVED state clears dirty — meta.modified/view must align", async () => {
    await openRunbook(serializeRunbook(emptyRunbook()))
    useCanvas.getState().apply(TAB, [{ op: "rename", name: "v1" }])
    // save: serialize stamps meta.modified; markSaved folds it into the model
    const text = useCanvas.getState().serialize(TAB)!
    useCanvas.getState().markSaved(TAB, text)
    writeFile.mockResolvedValue({ etag: "e9" })
    await useWorkbench.getState().saveFile(TAB, text)
    expect(useWorkbench.getState().buffers[TAB].content).toBe(text)
    // a fresh op then undo → back at the saved model → bytes must match
    useCanvas.getState().apply(TAB, [{ op: "rename", name: "v2" }])
    useCanvas.getState().undo(TAB)
    const live =
      useWorkbench.getState().backups[TAB] ??
      useWorkbench.getState().buffers[TAB].content
    expect(live).toBe(text)
    const tab = Object.values(usePanes.getState().panes)[0].tabs[0]
    expect(tab.dirty).toBe(false)
  })

  it("a failed save realigns doc.text with the live buffer (no ingest wipe)", async () => {
    await openRunbook(serializeRunbook(emptyRunbook()))
    useCanvas.getState().apply(TAB, [{ op: "rename", name: "x" }])
    const live =
      useWorkbench.getState().backups[TAB] ??
      useWorkbench.getState().buffers[TAB].content
    const text = useCanvas.getState().serialize(TAB)!
    useCanvas.getState().markSaved(TAB, text)
    // write never lands (412) — bridge's restore path: realign to live
    useCanvas.getState().markSaved(TAB, live)
    const before = doc()
    useCanvas.getState().ingest(TAB, live)
    expect(useCanvas.getState().docs[TAB]).toBe(before) // no reparse, undo intact
    expect(doc().undo.length).toBeGreaterThan(0)
  })

  it("markSaved before the write lands keeps post-save ingest a no-op", async () => {
    await openRunbook(serializeRunbook(emptyRunbook()))
    useCanvas.getState().apply(TAB, [{ op: "rename", name: "x" }])
    const text = useCanvas.getState().serialize(TAB)!
    // bridge.save order: markSaved, then the write flips buffers/backups
    useCanvas.getState().markSaved(TAB, text)
    writeFile.mockResolvedValue({ etag: "e9" })
    await useWorkbench.getState().saveFile(TAB, text)
    const before = doc()
    const live =
      useWorkbench.getState().backups[TAB] ??
      useWorkbench.getState().buffers[TAB].content
    useCanvas.getState().ingest(TAB, live)
    expect(useCanvas.getState().docs[TAB]).toBe(before) // doc survives save
    expect(useWorkbench.getState().buffers[TAB].content).toBe(text)
  })
})

describe("external reload", () => {
  it("baseline change → re-ingest rebuilds the doc (revert / clean reload)", async () => {
    await openRunbook(serializeRunbook(emptyRunbook("v1")))
    useCanvas.getState().apply(TAB, [{ op: "rename", name: "edited" }])
    // revert path: workbench replaces buffer content + clears backup
    const v2 = serializeRunbook(emptyRunbook("v2"))
    useWorkbench.getState().setBuffer(TAB, v2, "e9")
    // simulate the editor's watch: live text = backup ?? buffer
    const live = useWorkbench.getState().backups[TAB] ?? useWorkbench.getState().buffers[TAB].content
    useCanvas.getState().ingest(TAB, live)
    // dirty backup still present → doc stays on the edited model
    expect(doc().model.name).toBe("edited")
  })
})
