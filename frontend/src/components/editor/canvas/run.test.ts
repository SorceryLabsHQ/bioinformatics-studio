/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Run controller — the toolbar Run/Stop and per-node ▶ wiring, with the
 * API mocked: the cast sends the LIVE serialized doc (unsaved edits run
 * as seen), the poll loop tracks aggregate state onto the doc, terminal
 * states stop the chain, cast rejections surface as run errors. */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const readFile = vi.fn()
const castRunbook = vi.fn()
const castRunbookNode = vi.fn()
const orchRun = vi.fn()
const orchRunsFor = vi.fn()
const stopOrchRun = vi.fn()
const deleteOrchRun = vi.fn()
const deleteOrchRunsFor = vi.fn()
const orchNodeLogs = vi.fn()
const orchNodeOutputs = vi.fn()
const orchCampaigns = vi.fn()
const orchCampaign = vi.fn()
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>()
  return {
    ...actual,
    api: {
      ...actual.api,
      readFile: (...a: unknown[]) => readFile(...a),
      castRunbook: (...a: unknown[]) => castRunbook(...a),
      castRunbookNode: (...a: unknown[]) => castRunbookNode(...a),
      orchRun: (...a: unknown[]) => orchRun(...a),
      orchRunsFor: (...a: unknown[]) => orchRunsFor(...a),
      stopOrchRun: (...a: unknown[]) => stopOrchRun(...a),
      deleteOrchRun: (...a: unknown[]) => deleteOrchRun(...a),
      deleteOrchRunsFor: (...a: unknown[]) => deleteOrchRunsFor(...a),
      orchNodeLogs: (...a: unknown[]) => orchNodeLogs(...a),
      orchNodeOutputs: (...a: unknown[]) => orchNodeOutputs(...a),
      orchCampaigns: (...a: unknown[]) => orchCampaigns(...a),
      orchCampaign: (...a: unknown[]) => orchCampaign(...a),
    },
  }
})

const wsHandlers: ((ev: { type: string; data: unknown }) => void)[] = []
vi.mock("@/lib/ws", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ws")>()
  return {
    ...actual,
    subscribeWs: (h: (ev: { type: string; data: unknown }) => void) => {
      wsHandlers.push(h)
      return () => {
        const i = wsHandlers.indexOf(h)
        if (i >= 0) wsHandlers.splice(i, 1)
      }
    },
  }
})

import { useCanvas } from "./store"
import { useWorkbench, fileTabId } from "@/lib/workbench"
import { useExplorer } from "@/stores/explorer"
import { usePanes } from "@/stores/panes"
import {
  castTab,
  castTabNode,
  castNodeById,
  stopTabRun,
  resetTabRun,
  runActive,
  subscribeRunSync,
  toggleNodeLogs,
} from "./run"

const TAB = fileTabId("w1", "pipe.runbook")
const TEXT = JSON.stringify({
  format: "sorcery-runbook",
  format_version: 2,
  id: "rb",
  name: "P",
  meta: { created: "", modified: "", author: "", tags: [] },
  ports: "typed",
  nodes: [
    {
      id: "n1",
      kind: "tool",
      ref: "sys:data:string",
      params: { value: "hi" },
      in: [],
      out: [{ id: "value", dtype: "string" }],
      ui: { x: 0, y: 0 },
    },
    {
      id: "n2",
      kind: "script",
      ref: "sys:script:bash",
      params: {
        code: '#!/bin/bash\nINPUT=""\necho "$INPUT"\n',
      },
      in: [{ id: "INPUT", dtype: "any" }],
      out: [{ id: "value", dtype: "any" }],
      ui: { x: 240, y: 0 },
    },
  ],
  edges: [{ id: "e1", from: "n1.value", to: "n2.INPUT" }],
  view: { pan: { x: 0, y: 0 }, zoom: 1 },
  schema_hints: {},
})

const tab = () => useWorkbench.getState().getTab(TAB)!
const doc = () => useCanvas.getState().docs[TAB]

const openRunbook = async () => {
  readFile.mockResolvedValueOnce({
    name: "pipe.runbook",
    path: "pipe.runbook",
    type: "file",
    size: TEXT.length,
    mtime: 0,
    etag: "e1",
    content: TEXT,
    encoding: "utf-8",
  })
  await useWorkbench.getState().openFile("w1", "pipe.runbook")
  useCanvas.getState().ingest(TAB, useWorkbench.getState().buffers[TAB].content)
}

const agg = (state: string, nodes: Record<string, string> = {}, seq = 1) => ({
  run: { id: "run_1", status: state },
  state,
  elapsed_s: state === "completed" ? 1.2 : null,
  counts: {},
  total_nodes: 1,
  nodes: Object.entries(nodes).map(([node_id, status]) => ({
    node_id,
    status,
  })),
  seq,
})

beforeEach(async () => {
  vi.useFakeTimers()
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
  castRunbook.mockReset()
  castRunbookNode.mockReset()
  orchRun.mockReset()
  stopOrchRun.mockReset()
  deleteOrchRun.mockReset().mockResolvedValue({ ok: true })
  deleteOrchRunsFor.mockReset().mockResolvedValue({ ok: true, deleted: 1 })
  orchRunsFor.mockReset().mockResolvedValue({ runs: [] })
  orchNodeLogs.mockReset().mockResolvedValue({ lines: [], next_offset: 0, eof: true })
  orchNodeOutputs.mockReset().mockResolvedValue({ outputs: [] })
  orchCampaigns.mockReset().mockResolvedValue({ campaigns: [] })
  orchCampaign.mockReset()
  await openRunbook()
})

afterEach(() => {
  vi.useRealTimers()
})

describe("castTab — toolbar Run", () => {
  it("casts the live doc and polls to a terminal state", async () => {
    castRunbook.mockResolvedValue({ id: "run_1", status: "queued" })
    orchRun
      .mockResolvedValueOnce(agg("running", { n1: "running" }))
      .mockResolvedValueOnce(agg("completed", { n1: "completed" }, 9))

    await castTab(tab())

    // the wire doc is the serialized live model — node + full envelope
    const [ws, path, sent] = castRunbook.mock.calls[0]
    expect(ws).toBe("w1")
    expect(path).toBe("pipe.runbook")
    expect(sent.nodes.map((n: { id: string }) => n.id)).toEqual(["n1", "n2"])
    expect(sent.format).toBe("sorcery-runbook")

    expect(runActive(doc().run)).toBe(true)
    await vi.advanceTimersByTimeAsync(600)
    expect(doc().run?.nodes).toEqual({ n1: "running" })
    await vi.advanceTimersByTimeAsync(600)
    expect(doc().run?.status).toBe("completed")
    expect(doc().run?.elapsed_s).toBe(1.2)
    expect(runActive(doc().run)).toBe(false)

    // terminal → the chain stopped; further ticks must not re-poll
    await vi.advanceTimersByTimeAsync(5000)
    expect(orchRun).toHaveBeenCalledTimes(2)
  })

  it("cast rejection surfaces as a failed run with the error text", async () => {
    castRunbook.mockRejectedValue(
      Object.assign(new Error("compile failed: type_mismatch: string → int"),
        { status: 400 })
    )
    await castTab(tab())
    expect(doc().run?.status).toBe("failed")
    expect(doc().run?.error).toContain("type_mismatch")
    expect(runActive(doc().run)).toBe(false)
  })

  it("marks the run unreachable after the poll grace window", async () => {
    castRunbook.mockResolvedValue({ id: "run_1", status: "running" })
    orchRun.mockRejectedValue(new Error("connection refused"))
    await castTab(tab())
    for (let i = 0; i < 10; i++) await vi.advanceTimersByTimeAsync(600)
    expect(doc().run?.status).toBe("unreachable")
    expect(doc().run?.error).toContain("connection refused")
    await vi.advanceTimersByTimeAsync(5000)
    expect(orchRun).toHaveBeenCalledTimes(10)
  })
})

describe("castTabNode — per-node ▶", () => {
  it("posts the node id and tracks the solo run", async () => {
    castRunbookNode.mockResolvedValue({ id: "run_2", status: "queued" })
    orchRun.mockResolvedValue(agg("completed", { n1: "completed" }))

    await castTabNode(tab(), "n1")
    const [ws, path, nodeId, sent] = castRunbookNode.mock.calls[0]
    expect(ws).toBe("w1")
    expect(path).toBe("pipe.runbook")
    expect(nodeId).toBe("n1")
    expect(sent.nodes).toHaveLength(2)

    await vi.advanceTimersByTimeAsync(600)
    expect(doc().run?.status).toBe("completed")
    expect(doc().run?.nodes).toEqual({ n1: "completed" })
  })

  it("castNodeById resolves the tab from the workbench", async () => {
    castRunbookNode.mockResolvedValue({ id: "run_3", status: "queued" })
    orchRun.mockResolvedValue(agg("completed", { n1: "completed" }))
    await castNodeById(TAB, "n1")
    expect(castRunbookNode).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(600)
    expect(doc().run?.status).toBe("completed")
  })

  it("a solo cast resets only that node — other statuses and logs stay", async () => {
    // a finished full run: both nodes completed, n2 logged, both owned
    // by run_1
    castRunbook.mockResolvedValue({ id: "run_1", status: "queued" })
    orchRun.mockResolvedValue(
      agg("completed", { n1: "completed", n2: "completed" })
    )
    orchNodeLogs.mockResolvedValue({
      lines: ["CCCCC"],
      next_offset: 6,
      eof: true,
    })
    await castTab(tab())
    await toggleNodeLogs(TAB, "n2")
    await vi.advanceTimersByTimeAsync(600)
    expect(doc().run?.logs.n2).toEqual(["CCCCC"])
    expect(doc().run?.nodeRuns).toEqual({ n1: "run_1", n2: "run_1" })

    // solo-run n2 — the new run replaces only n2's slice
    castRunbookNode.mockResolvedValue({ id: "run_2", status: "queued" })
    orchRun.mockResolvedValue(agg("completed", { n2: "completed" }))
    await castTabNode(tab(), "n2")

    expect(doc().run?.id).toBe("run_2")
    expect(doc().run?.nodes.n1).toBe("completed") // untouched
    expect(doc().run?.nodes.n2).toBe("queued")    // reset
    expect(doc().run?.logs.n2).toBeUndefined()    // reset
    expect(doc().run?.nodeRuns).toEqual({ n1: "run_1", n2: "run_2" })

    await vi.advanceTimersByTimeAsync(600)
    // the solo aggregate lists only n2 — n1's status survived the merge
    expect(doc().run?.nodes).toEqual({ n1: "completed", n2: "completed" })
  })

  it("overlapping casts — last STARTED wins, not last resolved", async () => {
    let resolveA!: (v: unknown) => void
    castRunbook.mockImplementationOnce(
      () => new Promise((r) => (resolveA = r))
    )
    castRunbookNode.mockResolvedValue({ id: "run_B", status: "queued" })
    orchRun.mockResolvedValue(agg("running", { n2: "running" }))

    const a = castTab(tab())            // slow full cast, started first
    const b = castTabNode(tab(), "n2")  // fast solo cast, started second
    await b
    expect(doc().run?.id).toBe("run_B")

    resolveA({ id: "run_A", status: "queued" }) // stale run resolves last
    await a
    expect(doc().run?.id).toBe("run_B")         // B stays — A was dropped
  })

  it("a stale run's in-flight poll tick can't merge into the new run", async () => {
    let resolveAggA!: (v: unknown) => void
    castRunbook.mockResolvedValue({ id: "run_A", status: "running" })
    castRunbookNode.mockResolvedValue({ id: "run_B", status: "running" })
    orchRun.mockImplementation((id: string) =>
      id === "run_A"
        ? new Promise((r) => (resolveAggA = r))
        : Promise.resolve(agg("running", { n2: "running" }))
    )

    await castTab(tab())
    await vi.advanceTimersByTimeAsync(600)  // A's tick now awaits its fetch
    await castTabNode(tab(), "n2")          // B supersedes it
    expect(doc().run?.id).toBe("run_B")

    resolveAggA(agg("failed", { n1: "failed" })) // A's read lands late
    await vi.advanceTimersByTimeAsync(0)
    expect(doc().run?.id).toBe("run_B")
    expect(doc().run?.status).not.toBe("failed")
    expect(doc().run?.nodes?.n1).toBeUndefined()
  })

  it("a console opened after a solo run fetches that node's own run", async () => {
    // n3's last output came from run_1; a later solo cast of n2 moved
    // the doc's run.id — its console must still fetch from run_1, not
    // a run that never covered it (empty tail would blank the console)
    useCanvas.getState().apply(TAB, [
      {
        op: "add_node",
        node: {
          id: "n3",
          kind: "script",
          ref: "sys:script:python",
          params: { code: "print('x')" },
          in: [],
          out: [{ id: "out", dtype: "any" }],
          ui: { x: 0, y: 200 },
        },
      },
    ])
    useCanvas.getState().setRun(TAB, {
      id: "run_2",
      status: "completed",
      nodes: { n2: "completed", n3: "completed" },
      nodeRuns: { n2: "run_2", n3: "run_1" },
      logs: {},
    })
    await toggleNodeLogs(TAB, "n3")
    expect(orchNodeLogs).toHaveBeenCalledWith("run_1", "n3", { tail: true })
  })
})

describe("stopTabRun — toolbar Stop", () => {
  it("posts stop and the next poll reflects the cancelled state", async () => {
    castRunbook.mockResolvedValue({ id: "run_1", status: "running" })
    orchRun.mockResolvedValue(agg("cancelled", {}, 5))
    stopOrchRun.mockResolvedValue({ id: "run_1", status: "cancelled" })

    await castTab(tab())
    await stopTabRun(tab())
    expect(stopOrchRun).toHaveBeenCalledWith("run_1")
    expect(doc().run?.status).toBe("cancelled")
    expect(runActive(doc().run)).toBe(false)
  })
})

describe("toggleNodeLogs — the node console", () => {
  it("open fetches the tail; closed stops refreshing", async () => {
    castRunbook.mockResolvedValue({ id: "run_1", status: "running" })
    orchRun.mockResolvedValue(agg("running", { n1: "running", n2: "running" }))
    orchNodeLogs.mockResolvedValue({
      lines: ["CCCCC"],
      next_offset: 6,
      eof: true,
    })

    await castTab(tab())
    expect(orchNodeLogs).not.toHaveBeenCalled()

    await toggleNodeLogs(TAB, "n2")
    expect(orchNodeLogs).toHaveBeenCalledWith("run_1", "n2", { tail: true })
    expect(doc().logsOpen.n2).toBe(true)
    expect(doc().run?.logs.n2).toEqual(["CCCCC"])

    // open + non-queued → every poll tick refreshes the tail
    await vi.advanceTimersByTimeAsync(600)
    expect(orchNodeLogs).toHaveBeenCalledTimes(2)

    // closed → the poll loop leaves the console alone
    await toggleNodeLogs(TAB, "n2")
    expect(doc().logsOpen.n2).toBe(false)
    await vi.advanceTimersByTimeAsync(1200)
    expect(orchNodeLogs).toHaveBeenCalledTimes(2)
  })

  it("refuses to open a console on sys:data constants", async () => {
    // n1 in the seed doc is sys:data:string — the constant the user
    // typed; there is no execution to watch
    await toggleNodeLogs(TAB, "n1")
    expect(doc().logsOpen.n1).toBeUndefined()
    expect(orchNodeLogs).not.toHaveBeenCalled()
  })

  it("with no run on the doc, adopts the runbook's latest run", async () => {
    // page-reload state: the backend still has the runs, the doc doesn't
    orchRunsFor.mockResolvedValue({
      runs: [{ id: "run_9", status: "completed", runbook_path: "p" }],
    })
    orchRun.mockResolvedValue(agg("completed", { n2: "completed" }))
    orchNodeLogs.mockResolvedValue({
      lines: ["CCCCC"],
      next_offset: 6,
      eof: true,
    })

    await toggleNodeLogs(TAB, "n2")
    // a small window is fetched so reset-buried runs can be skipped
    expect(orchRunsFor).toHaveBeenCalledWith("w1", "pipe.runbook", 5)
    expect(doc().run?.id).toBe("run_9")
    expect(doc().run?.nodes).toEqual({ n2: "completed" })
    expect(doc().run?.nodeRuns).toEqual({ n2: "run_9" })
    expect(orchNodeLogs).toHaveBeenCalledWith("run_9", "n2", { tail: true })
    expect(doc().run?.logs.n2).toEqual(["CCCCC"])
  })

  it("a reset run stays reset — reopening the console won't adopt it back", async () => {
    castRunbook.mockResolvedValue({ id: "run_1", status: "completed" })
    orchRun.mockResolvedValue(agg("completed", { n2: "completed" }))
    orchNodeLogs.mockResolvedValue({
      lines: ["CCCCC"],
      next_offset: 6,
      eof: true,
    })
    await castTab(tab())
    await toggleNodeLogs(TAB, "n2")
    expect(doc().run?.logs.n2).toEqual(["CCCCC"])

    // the toolbar reset deletes EVERY run for the path AT THE SOURCE,
    // then clears — not just the ids this doc happened to adopt
    await resetTabRun(tab())
    expect(deleteOrchRunsFor).toHaveBeenCalledWith("w1", "pipe.runbook")
    expect(doc().run).toBeUndefined()
    expect(doc().logsOpen).toEqual({})

    // the backend still holds run_1 — adoption must skip it and the
    // console must NOT pull its tail back in
    orchRunsFor.mockResolvedValue({
      runs: [{ id: "run_1", status: "completed", runbook_path: "p" }],
    })
    orchNodeLogs.mockClear()
    await toggleNodeLogs(TAB, "n2")
    expect(doc().logsOpen.n2).toBe(true)
    expect(doc().run).toBeUndefined()
    expect(orchNodeLogs).not.toHaveBeenCalled()

    // but a NEWER run (cast elsewhere after the reset) still adopts
    orchRunsFor.mockResolvedValue({
      runs: [
        { id: "run_2", status: "completed", runbook_path: "p" },
        { id: "run_1", status: "completed", runbook_path: "p" },
      ],
    })
    orchRun.mockResolvedValue(agg("completed", { n2: "completed" }))
    await toggleNodeLogs(TAB, "n2") // close
    await toggleNodeLogs(TAB, "n2") // reopen → adopt run_2
    expect(doc().run?.id).toBe("run_2")
  })

  it("a failed backend reset buries every run the backend still lists", async () => {
    castRunbook.mockResolvedValue({ id: "run_1", status: "completed" })
    orchRun.mockResolvedValue(agg("completed", { n2: "completed" }))
    await castTab(tab())

    // the bulk delete is refused (409 live, dead backend…) — reset
    // must still bury ALL runs remaining for the path, not just run_1
    deleteOrchRunsFor.mockRejectedValue(new Error("409 live"))
    orchRunsFor.mockResolvedValue({
      runs: [
        { id: "run_1", status: "completed", runbook_path: "p" },
        { id: "run_0", status: "completed", runbook_path: "p" },
      ],
    })
    await resetTabRun(tab())
    await vi.waitFor(() => expect(orchRunsFor).toHaveBeenCalled())
    expect(doc().resetRunIds).toEqual(
      expect.arrayContaining(["run_1", "run_0"])
    )

    // reopening a console adopts NOTHING — both listed runs are buried
    orchNodeLogs.mockClear()
    await toggleNodeLogs(TAB, "n2")
    expect(doc().run).toBeUndefined()
    expect(orchNodeLogs).not.toHaveBeenCalled()
  })

  it("keeps the current console when the tail fetch fails", async () => {
    castRunbook.mockResolvedValue({ id: "run_1", status: "running" })
    orchRun.mockResolvedValue(agg("running", { n1: "running" }))
    orchNodeLogs
      .mockResolvedValueOnce({
        lines: ["first"],
        next_offset: 6,
        eof: true,
      })
      .mockRejectedValueOnce(new Error("boom"))

    await castTab(tab())
    await toggleNodeLogs(TAB, "n2")
    expect(doc().run?.logs.n2).toEqual(["first"])
    await vi.advanceTimersByTimeAsync(600)
    // the failed refresh did not blank what was shown
    expect(doc().run?.logs.n2).toEqual(["first"])
  })
})

describe("subscribeRunSync — backend-initiated run lifecycle reaches open canvases", () => {
  it("clears the doc whose shown run was deleted server-side", async () => {
    castRunbook.mockResolvedValue({ id: "run_1", status: "completed" })
    orchRun.mockResolvedValue(agg("completed", { n2: "completed" }))
    await castTab(tab())
    expect(doc().run?.id).toBe("run_1")

    const un = subscribeRunSync()
    try {
      for (const h of wsHandlers)
        h({ type: "run.deleted", data: { run_id: "run_1" } })
    } finally {
      un()
    }
    // same local wipe as the toolbar Reset — and the id is buried so
    // a reopened console can't resurrect a deleted run
    expect(doc().run).toBeUndefined()
    expect(doc().logsOpen).toEqual({})
    expect(doc().resetRunIds).toContain("run_1")
  })

  it("buries a deleted solo-node run without wiping the doc's run", async () => {
    castRunbook.mockResolvedValue({ id: "run_1", status: "completed" })
    orchRun.mockResolvedValue(agg("completed", { n2: "completed" }))
    await castTab(tab())
    useCanvas.getState().setRun(TAB, {
      ...doc().run!,
      nodeRuns: { n2: "run_solo" },
    })

    const un = subscribeRunSync()
    try {
      for (const h of wsHandlers)
        h({ type: "run.deleted", data: { run_id: "run_solo" } })
    } finally {
      un()
    }
    expect(doc().run?.id).toBe("run_1")               // main run stays
    expect(doc().run?.nodeRuns).toEqual({})           // solo entry gone
    expect(doc().resetRunIds).toContain("run_solo")
  })

  it("ignores deletes for runs no doc covers", async () => {
    castRunbook.mockResolvedValue({ id: "run_1", status: "completed" })
    orchRun.mockResolvedValue(agg("completed", { n2: "completed" }))
    await castTab(tab())

    const un = subscribeRunSync()
    try {
      for (const h of wsHandlers) {
        h({ type: "run.deleted", data: { run_id: "run_elsewhere" } })
        h({ type: "files.changed", data: null })
      }
    } finally {
      un()
    }
    expect(doc().run?.id).toBe("run_1")
  })

  it("run.cast adopts the agent's run into the open canvas and polls it", async () => {
    // the runbook lives at /root/pipe.runbook — the event carries the
    // absolute path, mapped back to w1:pipe.runbook via folder roots
    useExplorer.setState({
      workspaces: [{ id: "w1", path: "/root", name: "root" } as never],
    })
    orchRun.mockResolvedValue(agg("completed", { n1: "completed", n2: "completed" }))

    const un = subscribeRunSync()
    try {
      for (const h of wsHandlers)
        h({ type: "run.cast",
            data: { run_id: "run_agent", runbook: "/root/pipe.runbook" } })
    } finally {
      un()
    }
    await vi.waitFor(() => expect(doc().run?.id).toBe("run_agent"))
    expect(doc().run?.status).toBe("completed")
    expect(doc().run?.nodes.n1).toBe("completed")
    // terminal — no poll chain spun up
    expect(orchRun).toHaveBeenCalledTimes(1)
  })

  it("run.cast for a runbook with no open doc is a no-op", () => {
    useExplorer.setState({
      workspaces: [{ id: "w1", path: "/root", name: "root" } as never],
    })
    const un = subscribeRunSync()
    try {
      for (const h of wsHandlers)
        h({ type: "run.cast",
            data: { run_id: "run_x", runbook: "/root/other.runbook" } })
    } finally {
      un()
    }
    expect(orchRun).not.toHaveBeenCalled()
  })

  it("a live agent cast keeps polling until terminal", async () => {
    useExplorer.setState({
      workspaces: [{ id: "w1", path: "/root", name: "root" } as never],
    })
    orchRun
      .mockResolvedValueOnce(agg("running", { n1: "running" }))
      .mockResolvedValue(agg("completed", { n1: "completed", n2: "completed" }))

    const un = subscribeRunSync()
    try {
      for (const h of wsHandlers)
        h({ type: "run.cast",
            data: { run_id: "run_live", runbook: "/root/pipe.runbook" } })
    } finally {
      un()
    }
    await vi.waitFor(() => expect(doc().run?.id).toBe("run_live"))
    expect(doc().run?.status).toBe("running")
    await vi.advanceTimersByTimeAsync(700)
    expect(doc().run?.status).toBe("completed")
  })
})

describe("campaign reruns — child executions stream back into the canvas", () => {
  const ROOT_ROW = {
    campaign_id: "camp_1",
    run_id: "run_1",
    parent_run_id: null,
    depth: 0,
    iteration: 0,
    replicate: 0,
    from_node: null,
    delta: null,
    dedup_key: null,
    decided_by: "controller",
    decision: null,
    verdict: "kept",
    tombstone: 0,
    metrics: {},
    status: "completed",
  }
  const CHILD_ROW = (status: string) => ({
    campaign_id: "camp_1",
    run_id: "run_2",
    parent_run_id: "run_1",
    depth: 1,
    iteration: 1,
    replicate: 0,
    from_node: "n1",
    delta: { changes: [{ target: "n1.value", to: "c1ccncc1" }] },
    dedup_key: "k1",
    decided_by: "router:r",
    decision: null,
    verdict: "pending",
    tombstone: 0,
    metrics: {},
    status,
  })
  const CAMPAIGN = (status: string) => ({
    id: "camp_1",
    runbook_path: "pipe.runbook",
    root_run_id: "run_1",
    status,
    objective: {},
    budget: {},
    spent: {},
    created_at: "",
  })

  it("a re-executed node's console swaps to the child run's log under a rerun marker", async () => {
    castRunbook.mockResolvedValue({ id: "run_1", status: "queued" })
    orchRun.mockImplementation((id: string) =>
      Promise.resolve(
        id === "run_1"
          ? agg("completed", { n1: "completed", n2: "completed" })
          : {
              ...agg("running"),
              run: { id: "run_2", status: "running" },
              nodes: [
                { node_id: "n1", status: "completed" },
                { node_id: "n2", status: "running" },
              ],
            }
      )
    )
    orchCampaigns.mockResolvedValue({
      campaigns: [CAMPAIGN("active")],
    })
    orchCampaign.mockResolvedValue({
      campaign: CAMPAIGN("active"),
      runs: [ROOT_ROW, CHILD_ROW("running")],
      trace: [],
      ws: "w1",
      path: "pipe.runbook",
    })
    orchNodeLogs.mockImplementation((id: string) =>
      Promise.resolve({
        lines: id === "run_2" ? ["new attempt"] : ["CCCCC"],
        next_offset: 0,
        eof: true,
      })
    )

    await castTab(tab())
    await toggleNodeLogs(TAB, "n2")
    // terminal tick → campaign discovered, the running child merged in
    await vi.advanceTimersByTimeAsync(600)
    expect(doc().run?.nodeRuns?.n1).toBe("run_2")
    expect(doc().run?.nodeRuns?.n2).toBe("run_2")
    expect(doc().run?.nodes.n2).toBe("running")
    expect(doc().run?.status).toBe("completed") // root's own verdict untouched

    // the open console re-points at the child's log with the rerun
    // divider on top — new lines stream underneath it
    await vi.waitFor(() =>
      expect(doc().run?.logs.n2?.[0]).toContain("rerun d1")
    )
    expect(doc().run?.logs.n2?.[0]).toContain('n1.value="c1ccncc1"')
    expect(doc().run?.logs.n2?.[1]).toBe("new attempt")
    expect(orchNodeLogs).toHaveBeenCalledWith("run_2", "n2", { tail: true })
  })

  it("the watch stops once the campaign settles — no polling leak", async () => {
    castRunbook.mockResolvedValue({ id: "run_1", status: "queued" })
    orchRun.mockImplementation((id: string) =>
      Promise.resolve(
        id === "run_1"
          ? agg("completed", { n1: "completed", n2: "completed" })
          : {
              ...agg("completed"),
              run: { id: "run_2", status: "completed" },
              nodes: [
                { node_id: "n1", status: "completed" },
                { node_id: "n2", status: "completed" },
              ],
            }
      )
    )
    orchCampaigns.mockResolvedValue({ campaigns: [CAMPAIGN("converged")] })
    orchCampaign.mockResolvedValue({
      campaign: CAMPAIGN("converged"),
      runs: [ROOT_ROW, CHILD_ROW("completed")],
      trace: [],
      ws: "w1",
      path: "pipe.runbook",
    })

    await castTab(tab())
    await vi.advanceTimersByTimeAsync(600)   // terminal tick + child merge
    const calls = orchRun.mock.calls.length
    await vi.advanceTimersByTimeAsync(5000)
    expect(orchRun.mock.calls.length).toBe(calls)
    expect(doc().run?.nodeRuns?.n2).toBe("run_2")
  })

  it("no campaign row → the chain stops at terminal like before", async () => {
    castRunbook.mockResolvedValue({ id: "run_1", status: "queued" })
    orchRun.mockResolvedValue(
      agg("completed", { n1: "completed", n2: "completed" })
    )
    // orchCampaigns defaults to { campaigns: [] }
    await castTab(tab())
    await vi.advanceTimersByTimeAsync(600)
    expect(doc().run?.status).toBe("completed")
    await vi.advanceTimersByTimeAsync(5000)
    expect(orchRun).toHaveBeenCalledTimes(1)
  })
})
