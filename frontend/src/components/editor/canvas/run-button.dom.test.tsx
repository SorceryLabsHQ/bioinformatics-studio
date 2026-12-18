/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
/* DOM-level: the per-node ▶ button appears on script nodes but never on
 * sys:data value-carrier nodes (they just move values through the graph),
 * and the log console — the node's OUTPUT display, Jupyter-style —
 * renders stdout only (port values are flow plumbing, never shown).
 * The console tests go through the REAL click path: full CanvasEditor
 * mount, doc in the store, api mocked. */

import { describe, expect, it, vi } from "vitest"
// monaco can't mount in jsdom — the dialog only needs create/dispose
// + theme fns; assert the editor host exists, not the real editor
vi.mock("@/lib/editor-bridge", () => ({
  saveTab: vi.fn().mockResolvedValue(undefined),
  forceSaveTab: vi.fn().mockResolvedValue(undefined),
  registerEditorActions: vi.fn().mockReturnValue(() => {}),
  registerEditorKind: vi.fn(),
}))

vi.mock("@/lib/monaco-setup", () => ({
  monaco: {
    editor: {
      create: () => ({ dispose() {}, updateOptions() {}, layout() {} }),
      setTheme: () => {},
    },
  },
  defineSorceryTheme: () => {},
  sorceryThemeName: () => "sorcery-dark",
  languageFor: () => "python",
}))

import { fireEvent, render, waitFor } from "@testing-library/react"
import { createElement } from "react"
import { ReactFlow, ReactFlowProvider } from "@xyflow/react"

const orchNodeLogs = vi.fn()
const stopOrchRun = vi.fn()
const orchRun = vi.fn()
// default: no envs — tests that need them override per-test
const pkgEnvs = vi.fn().mockResolvedValue({ envs: [] })
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>()
  return {
    ...actual,
    api: {
      ...actual.api,
      orchNodeLogs: (...a: unknown[]) => orchNodeLogs(...a),
      stopOrchRun: (...a: unknown[]) => stopOrchRun(...a),
      orchRun: (...a: unknown[]) => orchRun(...a),
      pkgEnvs: (...a: unknown[]) => pkgEnvs(...a),
    },
  }
})

import { SorceryNode, type FlowNode } from "./flow-node"
import { instantiate, nodeDef } from "./model/registry"
import { customDef, setCustomNodes } from "./model/custom"
import { CanvasEditor } from "./canvas-editor"
import { useCanvas } from "./store"
import { useWorkbench, fileTabId } from "@/lib/workbench"
import { usePanes } from "@/stores/panes"
import { saveTab } from "@/lib/editor-bridge"
import { emptyRunbook, serializeRunbook } from "./model/types"
import type { OrchNodeOutput } from "@/lib/api"
import type { RunbookNode } from "./model/types"

/* ---- xyflow stubs (same set as connect.dom.test.tsx) ---- */
class ResizeObserverStub {
  cb: ResizeObserverCallback
  constructor(cb: ResizeObserverCallback) {
    this.cb = cb
  }
  observe() {}
  unobserve() {}
  disconnect() {}
}
class DOMMatrixReadOnlyStub {
  m22 = 1
}

;(
  globalThis as Record<string, unknown>
).ResizeObserver = ResizeObserverStub
;(globalThis as Record<string, unknown>).DOMMatrixReadOnly =
  DOMMatrixReadOnlyStub

/** instantiate() returns the add_node payload (no id — the store
 * assigns it); fixtures stand in for the store and stamp one. */
let instSeq = 0
const inst = (...args: Parameters<typeof instantiate>): RunbookNode =>
  ({ id: `n_${++instSeq}`, ...instantiate(...args) })

function mountNode(
  node: RunbookNode,
  extra?: { runState?: string; runTime?: { started_at?: string | null; ended_at?: string | null }; logsOpen?: boolean; logs?: string[]; orderNum?: number; selected?: boolean; outputs?: OrchNodeOutput[] }
) {
  const { selected, ...data } = extra ?? {}
  const flow: FlowNode = {
    id: node.id,
    type: "sorcery",
    position: { x: 0, y: 0 },
    selected: !!selected,
    data: { node, tabId: "t", ...data },
  }
  return render(
    createElement(
      ReactFlowProvider,
      null,
      createElement(ReactFlow, {
        nodes: [flow],
        nodeTypes: { sorcery: SorceryNode },
      })
    )
  )
}

const runButtons = (container: HTMLElement) =>
  container.querySelectorAll('[aria-label^="run "]')

describe("per-node run button", () => {
  it("script nodes get the ▶ button", async () => {
    const node = inst(nodeDef("sys:script:python")!, { x: 0, y: 0 })
    const { container } = mountNode(node)
    await waitFor(() =>
      expect(container.querySelectorAll(".react-flow__node")).toHaveLength(1)
    )
    expect(runButtons(container)).toHaveLength(1)
  })

  it("sys:data value carriers never get a run button", async () => {
    const node = inst(nodeDef("sys:data:string")!, { x: 0, y: 0 })
    const { container } = mountNode(node)
    await waitFor(() =>
      expect(container.querySelectorAll(".react-flow__node")).toHaveLength(1)
    )
    expect(runButtons(container)).toHaveLength(0)
  })
})

describe("node status pill", () => {
  const pill = (container: HTMLElement) =>
    container.querySelector('[data-slot="node-status-pill"]')

  it("no run state → no pill", async () => {
    const node = inst(nodeDef("sys:script:python")!, { x: 0, y: 0 })
    const { container } = mountNode(node)
    await waitFor(() =>
      expect(container.querySelectorAll(".react-flow__node")).toHaveLength(1)
    )
    expect(pill(container)).toBeNull()
  })

  it("queued → Queued pill, no elapsed", async () => {
    const node = inst(nodeDef("sys:script:python")!, { x: 0, y: 0 })
    const { container } = mountNode(node, { runState: "queued" })
    await waitFor(() =>
      expect(container.querySelectorAll(".react-flow__node")).toHaveLength(1)
    )
    expect(pill(container)?.textContent).toContain("Queued")
    expect(container.textContent).not.toMatch(/\d\.\ds/)
  })

  it("completed → Completed pill + duration", async () => {
    const node = inst(nodeDef("sys:script:python")!, { x: 0, y: 0 })
    const { container } = mountNode(node, {
      runState: "completed",
      runTime: {
        started_at: "2025-01-01 00:00:00",
        ended_at: "2025-01-01 00:00:00.200",
      },
    })
    await waitFor(() =>
      expect(container.querySelectorAll(".react-flow__node")).toHaveLength(1)
    )
    expect(pill(container)?.textContent).toContain("Completed")
    expect(container.textContent).toContain("0.2s")
  })

  it("failed → Failed pill; value carriers never pill", async () => {
    const node = inst(nodeDef("sys:script:python")!, { x: 0, y: 0 })
    const { container } = mountNode(node, { runState: "failed" })
    await waitFor(() =>
      expect(container.querySelectorAll(".react-flow__node")).toHaveLength(1)
    )
    expect(pill(container)?.textContent).toContain("Failed")

    const data = inst(nodeDef("sys:data:string")!, { x: 0, y: 0 })
    const r2 = mountNode(data, { runState: "completed" })
    await waitFor(() =>
      expect(r2.container.querySelectorAll(".react-flow__node")).toHaveLength(1)
    )
    expect(pill(r2.container)).toBeNull()
  })
})

describe("log console", () => {
  it("every executing node gets the toggle; sys:data constants don't", async () => {
    const script = inst(nodeDef("sys:script:python")!, { x: 0, y: 0 })
    const { container } = mountNode(script)
    await waitFor(() =>
      expect(container.querySelectorAll(".react-flow__node")).toHaveLength(1)
    )
    expect(container.querySelectorAll('[aria-label^="toggle logs"]')).toHaveLength(1)

    const file = inst(nodeDef("sys:io:write")!, { x: 0, y: 0 })
    const rf = mountNode(file)
    await waitFor(() =>
      expect(rf.container.querySelectorAll(".react-flow__node")).toHaveLength(1)
    )
    expect(
      rf.container.querySelectorAll('[aria-label^="toggle logs"]')
    ).toHaveLength(1)

    const data = inst(nodeDef("sys:data:string")!, { x: 0, y: 0 })
    const r2 = mountNode(data)
    await waitFor(() =>
      expect(r2.container.querySelectorAll(".react-flow__node")).toHaveLength(1)
    )
    expect(
      r2.container.querySelectorAll('[aria-label^="toggle logs"]')
    ).toHaveLength(0)
  })

  it("renders the stdout tail when open", async () => {
    const node = inst(nodeDef("sys:script:python")!, { x: 0, y: 0 })
    const { container } = mountNode(node, {
      logsOpen: true,
      logs: ["CCCCC", "done"],
    })
    await waitFor(() =>
      expect(container.querySelectorAll(".react-flow__node")).toHaveLength(1)
    )
    const text = container.textContent ?? ""
    expect(text).toContain("CCCCC")
    expect(text).toContain("done")
  })

  it("shows the empty placeholder before any output", async () => {
    const node = inst(nodeDef("sys:script:python")!, { x: 0, y: 0 })
    const { container } = mountNode(node, { logsOpen: true, logs: [] })
    await waitFor(() =>
      expect(container.querySelectorAll(".react-flow__node")).toHaveLength(1)
    )
    expect(container.textContent).toContain("no output yet")
  })

  it("a router console renders the recorded decision under the log tail", async () => {
    const node = inst(nodeDef("sys:agent:router")!, { x: 0, y: 0 })
    const { container } = mountNode(node, {
      logsOpen: true,
      logs: ["[router] LLM returned 1 candidate"],
      outputs: [
        {
          port: "decision",
          dtype: "dict",
          bytes: 200,
          artifact_id: "a1",
          value: {
            verdict: {
              action: "rerun",
              rerun: {
                from: "mol",
                overrides: { "mol.value": "c1ccncc1" },
                reason: "try a heteroaromatic",
              },
              confidence: 0.82,
              notes: "QED 0.41 is below target — iterate the molecule",
              _model: "zai:glm-4.5-flash",
              _prompt: "contract…",
            },
            strategy: "llm",
          },
        },
      ],
    })
    await waitFor(() =>
      expect(container.querySelectorAll(".react-flow__node")).toHaveLength(1)
    )
    const text = container.textContent ?? ""
    expect(text).toContain("[router] LLM returned 1 candidate")
    expect(text).toContain("decision · rerun · from mol")
    expect(text).toContain('mol.value="c1ccncc1"')
    expect(text).toContain("try a heteroaromatic")
    expect(text).toContain("conf 0.82")
    expect(text).toContain("zai:glm-4.5-flash")
    expect(text).toContain("iterate the molecule")
  })
})

/* ---- the real click path: full CanvasEditor mount ---- */

const TAB = fileTabId("w1", "cow.runbook")

function mountEditorWithCustomNode(
  ui?: { w?: number; h?: number; output_open?: boolean },
  tabId: string = TAB,
  path = "cow.runbook"
) {
  // the exact node shape a pack-installed custom node instantiates as:
  // kind script, ref sys:script:python, code + function_name params
  const doc = emptyRunbook("Cow")
  doc.nodes = [
    {
      id: "n_print",
      kind: "script",
      ref: "sys:script:python",
      label: "Print",
      params: {
        code: "def run(x):\n    print('moo')\n    return {'value': x}\n",
        function_name: "run",
      },
      in: [{ id: "x", dtype: "any" }],
      out: [{ id: "value", dtype: "any" }],
      ui: { x: 0, y: 0, ...ui },
    },
  ]
  doc.edges = []

  useCanvas.setState({ docs: {} })
  useWorkbench.setState({
    buffers: { [tabId]: { content: serializeRunbook(doc), etag: "e1" } },
    backups: {},
  })
  usePanes.setState({
    hydrated: false,
    areas: { editor: null, bottom: null },
    panes: {},
    focused: { editor: null, bottom: null },
    drag: null,
  })
  usePanes.getState().hydrate(null)

  const tab = {
    id: tabId,
    kind: "file" as const,
    title: path,
    ws: "w1",
    path,
  }
  return render(
    createElement(
      "div",
      { style: { width: 800, height: 600 } },
      createElement(CanvasEditor, { tab })
    )
  )
}

describe("custom-node Output section — saved choice", () => {
  it("an explicit closed Output in the file is respected — no auto-open", async () => {
    const { container } = mountEditorWithCustomNode({ output_open: false })
    await waitFor(() =>
      expect(container.querySelectorAll(".react-flow__node")).toHaveLength(1)
    )
    // give the mount effect every chance to (wrongly) open it
    await new Promise((r) => setTimeout(r, 120))
    expect(useCanvas.getState().docs[TAB]?.logsOpen["n_print"]).toBeFalsy()
    expect(container.textContent).not.toContain("no output yet")
  })

  it("an explicit open Output is restored", async () => {
    orchNodeLogs.mockResolvedValue({ lines: [], next_offset: 0, eof: true })
    const { container } = mountEditorWithCustomNode({ output_open: true })
    await waitFor(() =>
      expect(useCanvas.getState().docs[TAB]?.logsOpen["n_print"]).toBe(true)
    )
    expect(container.textContent).toContain("no output yet")
  })

  it("the automatic open does not change the document (no phantom edit)", async () => {
    const { container } = mountEditorWithCustomNode()
    await waitFor(() =>
      expect(useCanvas.getState().docs[TAB]?.logsOpen["n_print"]).toBe(true)
    )
    expect(container.querySelectorAll(".react-flow__node")).toHaveLength(1)
    const n = useCanvas.getState().docs[TAB].model.nodes[0]
    expect(n.ui.output_open).toBeUndefined() // still "no saved choice"
    expect(TAB in useWorkbench.getState().backups).toBe(false)
  })
})

describe("custom-node Output section — real canvas path", () => {
  it("auto-opens on mount, collapses on toggle, refetches when a run lands", async () => {
    orchNodeLogs.mockResolvedValue({
      lines: ["moo"],
      next_offset: 4,
      eof: true,
    })
    const { container } = mountEditorWithCustomNode()

    await waitFor(() =>
      expect(container.querySelectorAll(".react-flow__node")).toHaveLength(1)
    )
    // the mounted canvas assigns the execution badge through the real
    // toFlowNodes → topoOrder path
    expect(container.querySelector('[title="runs 1 in graph order"]')).not.toBeNull()

    // pack nodes auto-open their Output section — chevron points down,
    // the dark console is already rendered (empty until a run lands)
    const section = container.querySelector('[aria-label^="toggle logs"]')
    expect(section).not.toBeNull()
    expect(section!.textContent).toContain("Output")
    await waitFor(() =>
      expect(useCanvas.getState().docs[TAB]?.logsOpen["n_print"]).toBe(true)
    )
    expect(container.textContent).toContain("no output yet")

    // user collapses it — chevron back, console gone
    fireEvent.click(section!)
    await waitFor(() =>
      expect(useCanvas.getState().docs[TAB]?.logsOpen["n_print"]).toBe(false)
    )

    // reopen, then a completed run lands → the open console refreshes
    // itself (no polling for terminal runs) and renders the tail
    fireEvent.click(section!)
    await waitFor(() =>
      expect(useCanvas.getState().docs[TAB]?.logsOpen["n_print"]).toBe(true)
    )
    useCanvas.getState().setRun(TAB, {
      id: "run_1",
      status: "completed",
      nodes: { n_print: "completed" },
      logs: {},
    })
    await waitFor(() =>
      expect(orchNodeLogs).toHaveBeenCalledWith("run_1", "n_print", {
        tail: true,
      })
    )
    await waitFor(() =>
      expect(container.textContent).toContain("moo")
    )
  })

  it("a fresh node drops at a fixed width — no shrink-to-fit blowup", async () => {
    // regression: a pack node's description row fed its full unwrapped
    // text width into the auto-width wrapper, so custom nodes landed
    // arbitrarily wide; now ui.w unset → fixed floor — wide (300) for
    // functional nodes, narrow (220) for sys:data: sources
    const tab = fileTabId("w1", "width.runbook")
    const { container } = mountEditorWithCustomNode(undefined, tab, "width.runbook")
    const wrapper = () =>
      container.querySelector(".react-flow__node") as HTMLElement
    await waitFor(() => expect(wrapper().style.width).toBe("300px"))
    // a stored ui.w still wins
    useCanvas.getState().apply(tab, [
      { op: "resize_node", id: "n_print", w: 340 },
    ])
    await waitFor(() => expect(wrapper().style.width).toBe("340px"))
  })

  it("dropping an explorer file/folder creates a String node of its path", async () => {
    const tab = fileTabId("w1", "drop.runbook")
    const { container } = mountEditorWithCustomNode(undefined, tab, "drop.runbook")
    await waitFor(() =>
      expect(container.querySelectorAll(".react-flow__node")).toHaveLength(1)
    )
    const flow = container.querySelector(".react-flow")!
    fireEvent.drop(flow, {
      dataTransfer: {
        types: ["application/x-sorcery-file"],
        getData: (t: string) =>
          t === "application/x-sorcery-file"
            ? JSON.stringify({ ws: "w1", path: "data/my-reads.fastq", title: "my-reads.fastq", abs: "/ws/data/my-reads.fastq" })
            : "",
      },
    })
    await waitFor(() => {
      const nodes = useCanvas.getState().docs[tab]!.model.nodes
      const dropped = nodes.find((n) => n.id !== "n_print")
      expect(dropped?.ref).toBe("sys:data:string")
      // String nodes feed OS-level consumers — the value is the
      // absolute path, not the workspace-relative one
      expect(dropped?.params.value).toBe("/ws/data/my-reads.fastq")
      // titles read as identifiers — hyphens become underscores
      expect(dropped?.label).toBe("my_reads.fastq")
    })
    // folders drop the same way — a String node of the dir path
    fireEvent.drop(flow, {
      dataTransfer: {
        types: ["application/x-sorcery-file"],
        getData: (t: string) =>
          t === "application/x-sorcery-file"
            ? JSON.stringify({ ws: "w1", path: "results", title: "results", dir: true, abs: "/ws/results" })
            : "",
      },
    })
    await waitFor(() => {
      const nodes = useCanvas.getState().docs[tab]!.model.nodes
      const dirNode = nodes.find((n) => n.label === "results")
      expect(dirNode?.ref).toBe("sys:data:string")
      expect(dirNode?.params.value).toBe("/ws/results")
    })
  })

  it("dropping a package env creates a String node of its path", async () => {
    const tab = fileTabId("w1", "envdrop.runbook")
    const { container } = mountEditorWithCustomNode(undefined, tab, "envdrop.runbook")
    await waitFor(() =>
      expect(container.querySelectorAll(".react-flow__node")).toHaveLength(1)
    )
    fireEvent.drop(container.querySelector(".react-flow")!, {
      dataTransfer: {
        types: ["application/x-sorcery-env"],
        getData: (t: string) =>
          t === "application/x-sorcery-env"
            ? JSON.stringify({
                id: "conda:rdkit-bio",
                path: "/opt/conda/envs/rdkit-bio",
                name: "rdkit-bio",
                manager: "conda",
              })
            : "",
      },
    })
    await waitFor(() => {
      const nodes = useCanvas.getState().docs[tab]!.model.nodes
      const dropped = nodes.find((n) => n.id !== "n_print")
      expect(dropped?.ref).toBe("sys:data:string")
      expect(dropped?.params.value).toBe("/opt/conda/envs/rdkit-bio")
      expect(dropped?.label).toBe("rdkit_bio")
    })
  })

  it("ctrl+s inside a data node's value input still saves the runbook", async () => {
    // regression: a selected data node's inline value field owned the
    // keydown, the input guard swallowed ctrl+s, and the browser's
    // Save Page dialog popped — save must run before the input guard
    const tab = fileTabId("w1", "savekbd.runbook")
    const { container } = mountEditorWithCustomNode(undefined, tab, "savekbd.runbook")
    await waitFor(() =>
      expect(container.querySelectorAll(".react-flow__node")).toHaveLength(1)
    )
    fireEvent.drop(container.querySelector(".react-flow")!, {
      dataTransfer: {
        types: ["application/x-sorcery-file"],
        getData: (t: string) =>
          t === "application/x-sorcery-file"
            ? JSON.stringify({ ws: "w1", path: "data/reads.fastq", title: "reads.fastq" })
            : "",
      },
    })
    let input: HTMLInputElement | null = null
    await waitFor(() => {
      const nodes = container.querySelectorAll(".react-flow__node")
      expect(nodes).toHaveLength(2)
      input = nodes[1].querySelector("input")
      expect(input).not.toBeNull()
    })
    // fireEvent returns false when preventDefault ran — no browser dialog
    expect(fireEvent.keyDown(input!, { key: "s", ctrlKey: true })).toBe(false)
    expect(saveTab).toHaveBeenCalledWith(tab)
  })

  it("a live node run flips the button to a full-width Stop that cancels server-side", async () => {
    const tab = fileTabId("w1", "stop.runbook")
    const { container } = mountEditorWithCustomNode(undefined, tab, "stop.runbook")
    await waitFor(() =>
      expect(container.querySelectorAll(".react-flow__node")).toHaveLength(1)
    )
    // node-card actions resolve the tab through panes — the mount
    // helper leaves panes empty by design, so seed it here
    const paneTab = {
      id: tab, kind: "file" as const, title: "stop.runbook",
      ws: "w1", path: "stop.runbook",
    }
    usePanes.setState({
      panes: { p1: { id: "p1", tabs: [paneTab], active: tab } },
      focused: { editor: "p1", bottom: null },
    })

    // idle: full-width Run
    const runBtn = () => container.querySelector('[aria-label^="run "]')
    await waitFor(() => expect(runBtn()).not.toBeNull())
    expect((runBtn() as HTMLElement).className).toContain("w-full")

    // run goes live → the same button is now a Stop
    useCanvas.getState().setRun(tab, {
      id: "run_9",
      status: "running",
      nodes: { n_print: "running" },
      logs: {},
    })
    await waitFor(() =>
      expect(container.querySelector('[aria-label^="stop "]')).not.toBeNull()
    )
    expect(container.querySelector('[aria-label^="run "]')).toBeNull()

    // clicking it posts to POST /api/orch/runs/run_9/stop, then merges
    // the post-stop aggregate — per-node marks must land or the card
    // keeps showing Stop forever
    stopOrchRun.mockResolvedValue({ id: "run_9", status: "cancelled" })
    orchRun.mockResolvedValue({
      run: { id: "run_9", status: "cancelled" },
      state: "cancelled",
      elapsed_s: 1.2,
      counts: {},
      total_nodes: 1,
      nodes: [{ node_id: "n_print", status: "cancelled" }],
    })
    fireEvent.click(container.querySelector('[aria-label^="stop "]')!)
    await waitFor(() => expect(stopOrchRun).toHaveBeenCalledWith("run_9"))
    await waitFor(() => expect(orchRun).toHaveBeenCalledWith("run_9"))
    await waitFor(() => {
      const run = useCanvas.getState().docs[tab]?.run
      expect(run?.status).toBe("cancelled")
      expect(run?.nodes.n_print).toBe("cancelled")
    })
    // and the button is Run again — this is the regression
    await waitFor(() => expect(runBtn()).not.toBeNull())
    expect(container.querySelector('[aria-label^="stop "]')).toBeNull()
  })

  it("a collapsed Output leaves no skeleton — the card drops its height", async () => {
    // own tab id: this suite has no RTL cleanup, so the previous test's
    // canvas stays mounted and still shares docs[TAB] — a second store
    // writer racing the toggle would make this test order-dependent
    const tab2 = fileTabId("w1", "skeleton.runbook")
    const { container } = mountEditorWithCustomNode(
      { w: 240, h: 320 },
      tab2,
      "skeleton.runbook"
    )
    const wrapper = () =>
      container.querySelector<HTMLElement>(".react-flow__node")!
    await waitFor(() =>
      expect(useCanvas.getState().docs[tab2]?.logsOpen["n_print"]).toBe(true)
    )
    // console open: the stored height is live on the wrapper
    await waitFor(() => expect(wrapper().style.height).toBe("320px"))

    // collapse Output → wrapper falls back to auto height; the empty
    // console region stops occupying the card
    fireEvent.click(container.querySelector('[aria-label^="toggle logs"]')!)
    await waitFor(() =>
      expect(useCanvas.getState().docs[tab2]?.logsOpen["n_print"]).toBe(false)
    )
    await waitFor(() => expect(wrapper().style.height).toBe(""))
    // ui.h survives in the model — reopening restores the console size
    expect(
      useCanvas.getState().docs[tab2]?.model.nodes[0].ui.h
    ).toBe(320)

    fireEvent.click(container.querySelector('[aria-label^="toggle logs"]')!)
    await waitFor(() =>
      expect(useCanvas.getState().docs[tab2]?.logsOpen["n_print"]).toBe(true)
    )
    await waitFor(() => expect(wrapper().style.height).toBe("320px"))
  })

  it("toolbar python-env select writes the doc env block", async () => {
    pkgEnvs.mockResolvedValue({
      envs: [
        { id: "conda:base", manager: "conda", name: "base",
          path: "/opt/conda", is_default: true, kind: "env" },
        { id: "conda:rdkit", manager: "conda", name: "rdkit",
          path: "/opt/conda/envs/rdkit", is_default: false, kind: "env" },
        { id: "apt:system", manager: "apt", name: "apt",
          path: "/", is_default: false, kind: "system" },
      ],
    })
    const tab3 = fileTabId("w1", "envsel.runbook")
    const { container } = mountEditorWithCustomNode({}, tab3, "envsel.runbook")
    const select = await waitFor(() => {
      const s = container.querySelector<HTMLSelectElement>(
        'select[aria-label="python environment"]'
      )
      expect(s).not.toBeNull()
      return s!
    })
    // python-capable envs only — apt/brew are not interpreters
    await waitFor(() =>
      expect(select.querySelectorAll("option")).toHaveLength(3)
    )
    expect(select.textContent).toContain("rdkit (conda)")
    expect(select.textContent).not.toContain("apt")

    fireEvent.change(select, { target: { value: "conda:rdkit" } })
    await waitFor(() => {
      const env = useCanvas.getState().docs[tab3]?.model.env as
        | Record<string, unknown>
        | undefined
      expect(env?.python_env).toBe("conda:rdkit")
      expect(env?.python).toBe("/opt/conda/envs/rdkit/bin/python")
    })
    // the doc is dirty — the env is a real doc field, saved with it
    expect(useCanvas.getState().docs[tab3]?.model.env).toBeTruthy()

    // back to system → the env block is removed entirely
    fireEvent.change(select, { target: { value: "" } })
    await waitFor(() =>
      expect(useCanvas.getState().docs[tab3]?.model.env).toBeUndefined()
    )
  })
})

describe("execution-order badge", () => {
  it("shows the node's topo position", async () => {
    const node = inst(nodeDef("sys:script:python")!, { x: 0, y: 0 })
    const { container } = mountNode(node, { orderNum: 2 })
    await waitFor(() =>
      expect(container.querySelectorAll(".react-flow__node")).toHaveLength(1)
    )
    const badge = container.querySelector('[title^="runs "]')
    expect(badge).not.toBeNull()
    expect(badge!.textContent).toBe("2")
  })

  it("data nodes carry the badge too — they run first in the chain", async () => {
    const node = inst(nodeDef("sys:data:string")!, { x: 0, y: 0 })
    const { container } = mountNode(node, { orderNum: 1 })
    await waitFor(() =>
      expect(container.querySelectorAll(".react-flow__node")).toHaveLength(1)
    )
    expect(container.querySelector('[title^="runs "]')?.textContent).toBe("1")
  })

  it("no badge without an order (cyclic graph)", async () => {
    const node = inst(nodeDef("sys:script:python")!, { x: 0, y: 0 })
    const { container } = mountNode(node)
    await waitFor(() =>
      expect(container.querySelectorAll(".react-flow__node")).toHaveLength(1)
    )
    expect(container.querySelector('[title^="runs "]')).toBeNull()
  })
})

describe("custom node card", () => {
  it("shows handles + description — code/function_name stay hidden", async () => {
    setCustomNodes([
      {
        node_id: "hub_upper",
        ref: "custom:hub_upper",
        runtime_ref: "sys:script:python",
        title: "Shout",
        function_name: "shout",
        language: "python",
        description: "uppercases a string",
        kind: "script",
        params: { code: "def shout(v):\n    return v", function_name: "shout" },
        env: {},
        in: [{ id: "value", name: "value", dtype: "string" }],
        out: [{ id: "shouted", name: "shouted", dtype: "string" }],
        pack: "rdkit",
      },
    ])
    const spec = inst(customDef("custom:hub_upper")!, { x: 0, y: 0 })
    const node = { ...spec, id: "n_shout" }
    const { container } = mountNode(node)
    await waitFor(() =>
      expect(container.querySelectorAll(".react-flow__node")).toHaveLength(1)
    )
    const text = container.textContent ?? ""
    // execution internals never render on the card
    expect(text).not.toContain("def shout")
    expect(text).not.toContain("function_name")
    // handles (ports) + description do
    expect(container.querySelectorAll(".react-flow__handle").length)
      .toBeGreaterThanOrEqual(2)
    expect(text).toContain("uppercases a string")
    expect(text).toContain("value")
    expect(text).toContain("shouted")
    // and it's still an executable node — ▶ and console toggle present
    expect(runButtons(container)).toHaveLength(1)
    expect(container.querySelectorAll('[aria-label^="toggle logs"]')).toHaveLength(1)
  })

  it("the run button lives under the outputs — not in the title row", async () => {
    setCustomNodes([
      {
        node_id: "hub_upper",
        ref: "custom:hub_upper",
        runtime_ref: "sys:script:python",
        title: "Shout",
        function_name: "shout",
        language: "python",
        description: "uppercases a string",
        kind: "script",
        params: { code: "def shout(v):\n    return v", function_name: "shout" },
        env: {},
        in: [{ id: "value", name: "value", dtype: "string" }],
        out: [{ id: "shouted", name: "shouted", dtype: "string" }],
        pack: "rdkit",
      },
    ])
    const spec = inst(customDef("custom:hub_upper")!, { x: 0, y: 0 })
    const { container } = mountNode({ ...spec, id: "n_shout" })
    await waitFor(() =>
      expect(container.querySelectorAll(".react-flow__node")).toHaveLength(1)
    )
    const btn = container.querySelector('[aria-label^="run "]')
    expect(btn).not.toBeNull()
    // title row carries the def's description as its tooltip — the
    // run affordance must NOT live there
    const titleRow = container.querySelector('[title="uppercases a string"]')
    expect(titleRow?.contains(btn!)).toBe(false)
    // it sits below the port handles in DOM order — the out socket's
    // row comes before the button
    const handles = container.querySelectorAll(".react-flow__handle")
    const lastHandle = handles[handles.length - 1]
    expect(
      lastHandle.compareDocumentPosition(btn!) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
  })

  it("builtin script nodes still show their code editor", async () => {
    const node = inst(nodeDef("sys:script:python")!, { x: 0, y: 0 })
    const { container } = mountNode(node)
    await waitFor(() =>
      expect(container.querySelectorAll(".react-flow__node")).toHaveLength(1)
    )
    expect(container.textContent).toContain("code")
  })

  it("pre-marker drops (function_name param, no origin) hide internals too", async () => {
    const node = {
      id: "n_old",
      kind: "script",
      ref: "sys:script:python",
      params: { code: "def f(v): return v", function_name: "f" },
      in: [{ id: "value", dtype: "string" }],
      out: [{ id: "out", dtype: "string" }],
      ui: { x: 0, y: 0 },
    } as unknown as RunbookNode
    const { container } = mountNode(node)
    await waitFor(() =>
      expect(container.querySelectorAll(".react-flow__node")).toHaveLength(1)
    )
    const text = container.textContent ?? ""
    expect(text).not.toContain("def f")
    expect(text).not.toContain("function_name")
    expect(container.querySelectorAll(".react-flow__handle").length)
      .toBeGreaterThanOrEqual(2)
  })
})

describe("pack-node resize split — middle fixed, console flexible", () => {
  const packNodeShape = (h?: number) => {
    setCustomNodes([
      {
        node_id: "hub_upper",
        ref: "custom:hub_upper",
        runtime_ref: "sys:script:python",
        title: "Shout",
        function_name: "shout",
        language: "python",
        description: "uppercases a string",
        kind: "script",
        params: { code: "def shout(v):\n    return v", function_name: "shout" },
        env: {},
        in: [{ id: "value", name: "value", dtype: "string" }],
        out: [{ id: "shouted", name: "shouted", dtype: "string" }],
        pack: "rdkit",
      },
    ])
    const spec = inst(customDef("custom:hub_upper")!, { x: 0, y: 0 })
    const node = { ...spec, id: "n_shout" }
    if (h !== undefined) node.ui = { ...node.ui, h }
    return node
  }

  const consoleBox = (c: HTMLElement) => c.querySelector('[data-slot="node-console"]')!

  it("console is flex-1 once the card has an explicit height", async () => {
    const node = packNodeShape(220)
    const { container } = mountNode(node, {
      logsOpen: true,
      logs: ["line1", "line2"],
    })
    await waitFor(() => expect(consoleBox(container)).not.toBeNull())
    expect(consoleBox(container).className).toContain("flex-1")
    expect(consoleBox(container).className).toContain("min-h-12")
    expect(consoleBox(container).className).not.toContain("max-h-28")
  })

  it("console is capped while the card is auto-height (no ui.h)", async () => {
    const node = packNodeShape()
    const { container } = mountNode(node, {
      logsOpen: true,
      logs: ["line1"],
    })
    await waitFor(() => expect(consoleBox(container)).not.toBeNull())
    expect(consoleBox(container).className).toContain("max-h-40")
    expect(consoleBox(container).className).not.toContain("flex-1")
  })

  it("builtin script console keeps its fixed cap", async () => {
    const node = inst(nodeDef("sys:script:python")!, { x: 0, y: 0 })
    const { container } = mountNode(node, {
      logsOpen: true,
      logs: ["x"],
    })
    await waitFor(() => expect(consoleBox(container)).not.toBeNull())
    expect(consoleBox(container).className).toContain("max-h-28")
    expect(consoleBox(container).className).not.toContain("flex-1")
  })

  it("collapsing Output does not stretch the handles section", async () => {
    const node = packNodeShape(220)
    const { container } = mountNode(node, {
      logsOpen: false,
      logs: ["line1"],
    })
    const middle = container.querySelector(".justify-evenly")!
    // the middle must never flex — a collapsed console's freed height
    // belongs to the output region, not the handles
    expect(middle.className).toContain("flex-none")
    expect(middle.className).not.toContain("flex-1")
    // the collapsed section still shows its line count — the console
    // itself is hidden
    expect(container.querySelector('[data-slot="node-console"]')).toBeNull()
  })

  it("a collapsed Output resizes width-only — no vertical controls", async () => {
    const node = packNodeShape(220)
    const { container } = mountNode(node, { logsOpen: false, selected: true })
    await waitFor(() =>
      expect(container.querySelectorAll(".react-flow__node")).toHaveLength(1)
    )
    // left + right edge lines only — top/bottom and the default
    // full-axis NodeResizer are not rendered while the console is hidden
    const lines = container.querySelectorAll(".react-flow__resize-control.line")
    expect(lines).toHaveLength(2)
    expect(container.querySelector(".react-flow__resize-control.line.top")).toBeNull()
    expect(container.querySelector(".react-flow__resize-control.line.bottom")).toBeNull()
    // corner handles still render, constrained to horizontal
    expect(
      container.querySelectorAll(".react-flow__resize-control.handle")
    ).toHaveLength(4)
  })

  it("an open Output restores the full 8-control resizer", async () => {
    const node = packNodeShape(220)
    const { container } = mountNode(node, { logsOpen: true, selected: true })
    await waitFor(() =>
      expect(container.querySelectorAll(".react-flow__node")).toHaveLength(1)
    )
    expect(
      container.querySelectorAll(".react-flow__resize-control.line")
    ).toHaveLength(4)
  })

  it("log lines carry an explicit foreground color — themed, not hardcoded", async () => {
    const node = packNodeShape(220)
    const { container } = mountNode(node, {
      logsOpen: true,
      logs: ["CCCCC"],
    })
    await waitFor(() => expect(consoleBox(container)).not.toBeNull())
    const line = consoleBox(container).querySelector("div")!
    expect(line.textContent).toBe("CCCCC")
    expect(line.className).toContain("text-foreground")
  })
})

describe("smart log lines — JSON in stdout renders rich", () => {
  it("a JSON list of records renders as a table", async () => {
    const node = inst(nodeDef("sys:script:python")!, { x: 0, y: 0 })
    const { container } = mountNode(node, {
      logsOpen: true,
      logs: [
        '[{"gene":"BRCA1","score":0.9},{"gene":"TP53","score":0.7}]',
      ],
    })
    await waitFor(() =>
      expect(container.querySelectorAll(".react-flow__node")).toHaveLength(1)
    )
    const table = container.querySelector('[data-slot="output-table"]')
    expect(table).not.toBeNull()
    const ths = [...table!.querySelectorAll("th")].map((t) => t.textContent)
    expect(ths).toEqual(["gene", "score"])
    expect(table!.textContent).toContain("BRCA1")
    expect(table!.textContent).toContain("0.9")
    expect(table!.textContent).toContain("TP53")
  })

  it("a JSON object line pretty-prints", async () => {
    const node = inst(nodeDef("sys:script:python")!, { x: 0, y: 0 })
    const { container } = mountNode(node, {
      logsOpen: true,
      logs: ['{"count":3,"nested":{"ok":true}}'],
    })
    await waitFor(() =>
      expect(container.querySelectorAll(".react-flow__node")).toHaveLength(1)
    )
    const pre = container.querySelector('[data-slot="output-json"]')
    expect(pre).not.toBeNull()
    // pretty-printed — indented keys on their own lines, not a blob
    expect(pre!.textContent).toContain('"count": 3')
    expect(pre!.textContent).toContain("\n")
    expect(pre!.textContent).toContain('"ok": true')
  })

  it("a JSON list of lists tables with numeric columns", async () => {
    const node = inst(nodeDef("sys:script:python")!, { x: 0, y: 0 })
    const { container } = mountNode(node, {
      logsOpen: true,
      logs: ['[["a","b"],[1,2]]'],
    })
    await waitFor(() =>
      expect(container.querySelectorAll(".react-flow__node")).toHaveLength(1)
    )
    const table = container.querySelector('[data-slot="output-table"]')
    expect(table).not.toBeNull()
    expect(table!.textContent).toContain("a")
  })

  it("plain lines stay plain — no rich slots, text untouched", async () => {
    const node = inst(nodeDef("sys:script:python")!, { x: 0, y: 0 })
    const { container } = mountNode(node, {
      logsOpen: true,
      logs: ["INFO reading input", "[warn] not json", '{"bad json'],
    })
    await waitFor(() =>
      expect(container.querySelectorAll(".react-flow__node")).toHaveLength(1)
    )
    expect(container.querySelector('[data-slot="output-table"]')).toBeNull()
    expect(container.querySelector('[data-slot="output-json"]')).toBeNull()
    const text = container.textContent ?? ""
    expect(text).toContain("INFO reading input")
    expect(text).toContain("[warn] not json")
    expect(text).toContain('{"bad json')
  })

  it("JSON and plain lines mix in one console", async () => {
    const node = inst(nodeDef("sys:script:python")!, { x: 0, y: 0 })
    const { container } = mountNode(node, {
      logsOpen: true,
      logs: ["reading input...", '{"ok":1}', "done"],
    })
    await waitFor(() =>
      expect(container.querySelectorAll(".react-flow__node")).toHaveLength(1)
    )
    const text = container.textContent ?? ""
    expect(text).toContain("reading input...")
    expect(text).toContain("done")
    expect(container.querySelector('[data-slot="output-json"]')).not.toBeNull()
  })
})

describe("node context menu", () => {
  const MENU_TAB = fileTabId("w1", "menu.runbook")

  const openMenu = async (container: HTMLElement) => {
    await waitFor(() =>
      expect(container.querySelectorAll(".react-flow__node")).toHaveLength(1)
    )
    // the ContextMenuTrigger is the card inside the xyflow wrapper —
    // contextmenu on the wrapper itself never reaches it (bubbles up)
    fireEvent.contextMenu(
      container.querySelector(".react-flow__node .bg-card")!
    )
    await waitFor(() =>
      expect(
        document.body.querySelector('[role="menu"]')
      ).not.toBeNull()
    )
    return document.body.querySelector('[role="menu"]')!
  }

  it("right-click opens the menu with the node actions", async () => {
    const { container } = mountEditorWithCustomNode(undefined, MENU_TAB)
    const menu = await openMenu(container)
    const labels = [...menu.querySelectorAll('[role="menuitem"]')].map(
      (i) => i.textContent
    )
    expect(labels).toContain("Focus")
    expect(labels).toContain("View code")
    expect(labels).toContain("Duplicate")
    expect(labels).toContain("Send to AI")
    expect(labels).toContain("Delete")
  })

  it("Duplicate clones the node offset by +40", async () => {
    const tab = fileTabId("w1", "menu-dup.runbook")
    const { container } = mountEditorWithCustomNode(undefined, tab)
    const menu = await openMenu(container)
    const dup = [...menu.querySelectorAll('[role="menuitem"]')].find(
      (i) => i.textContent === "Duplicate"
    )!
    fireEvent.click(dup)
    await waitFor(() => {
      const nodes = useCanvas.getState().docs[tab]?.model.nodes ?? []
      expect(nodes).toHaveLength(2)
    })
    const nodes = useCanvas.getState().docs[tab]!.model.nodes
    const clone = nodes.find((n) => n.id !== "n_print")!
    expect(clone.id).not.toBe("n_print")
    expect(clone.ui.x).toBe(40)
    expect(clone.ui.y).toBe(40)
    expect(clone.params.code).toContain("print('moo')")
  })

  it("Delete removes the node", async () => {
    const tab = fileTabId("w1", "menu-del.runbook")
    const { container } = mountEditorWithCustomNode(undefined, tab)
    const menu = await openMenu(container)
    const del = [...menu.querySelectorAll('[role="menuitem"]')].find(
      (i) => i.textContent === "Delete"
    )!
    fireEvent.click(del)
    await waitFor(() => {
      expect(useCanvas.getState().docs[tab]?.model.nodes).toHaveLength(0)
    })
  })

  it("View code opens the wide dialog: preview, metadata, editor host", async () => {
    const tab = fileTabId("w1", "menu-code.runbook")
    const { container } = mountEditorWithCustomNode(undefined, tab)
    const menu = await openMenu(container)
    const view = [...menu.querySelectorAll('[role="menuitem"]')].find(
      (i) => i.textContent === "View code"
    )!
    fireEvent.click(view)
    await waitFor(() => {
      const dlg = document.body.querySelector('[role="dialog"]')
      expect(dlg).not.toBeNull()
      // drawn node preview — title + port rows with dtype colors
      const prev = dlg!.querySelector('[data-slot="node-preview"]')
      expect(prev).not.toBeNull()
      expect(prev!.textContent).toContain("Print")
      expect(prev!.textContent).toContain("x")
      expect(prev!.textContent).toContain("value")
      expect(prev!.textContent).toContain("run()")
      // metadata column
      expect(dlg!.textContent).toContain("sys:script:python")
      expect(dlg!.textContent).toContain("python")
      // the monaco host mounted (mocked module — real editor in app)
      expect(dlg!.querySelector('[data-slot="code-editor"]')).not.toBeNull()
    })
  })

  it("Send to AI opens the chat tray with a prefilled draft", async () => {
    const tab = fileTabId("w1", "menu-ai.runbook")
    const { useChat } = await import("@/stores/chat")
    const { useUi } = await import("@/stores/ui")
    useChat.setState({
      chats: {
        c1: {
          session: { id: "c1" } as never,
          messages: [],
          loaded: true,
          sending: false,
          draft: "",
          error: null,
        },
      },
      order: ["c1"],
      active: "c1",
    })
    const { container } = mountEditorWithCustomNode(undefined, tab)
    const menu = await openMenu(container)
    const send = [...menu.querySelectorAll('[role="menuitem"]')].find(
      (i) => i.textContent === "Send to AI"
    )!
    fireEvent.click(send)
    await waitFor(() => {
      expect(useUi.getState().active.right).toBe("chat")
      expect(useUi.getState().openSignal.seq).toBeGreaterThan(0)
      const draft = useChat.getState().chats["c1"]?.draft ?? ""
      expect(draft).toContain('@node("')
    })
  })
})
