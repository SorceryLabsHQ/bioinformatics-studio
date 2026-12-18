/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
/* Router Optimize tab — objective/tunables/budget all write real doc
   params through set_param (the backend reads them verbatim), the
   tab surfaces the Search strategy's policy + seed, and a route-mode
   router shows the "not in effect" hint. */
import { cleanup, render, fireEvent, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi, afterEach } from "vitest"
import { useCanvas } from "../store"
import { RouterFields } from "./router-fields"
import { api } from "@/lib/api"
import { useWorkbench } from "@/lib/workbench"

const TAB = "router-fields-test"

const ROUTER_NODE = {
  id: "r",
  kind: "tool",
  ref: "sys:agent:router",
  params: {
    model_type: "llm",
    model: "glm-4.6",
    strategy: "llm",
    mode: "optimize",
    routes: [{ name: "done" }],
    objective: { metric: "fitness", goal: "max" },
    tunables: [{ target: "prep.k", values: [1, 2] }],
    budget: { max_runs: 5 },
  },
  in: [{ id: "input", dtype: "any", required: true }],
  out: [
    { id: "done", dtype: "any" },
    { id: "decision", dtype: "dict" },
  ],
  ui: { x: 0, y: 0 },
}

const DOC = {
  format: "sorcery-runbook",
  format_version: 2,
  id: "rb_rf",
  name: "t",
  meta: {},
  ports: "typed",
  nodes: [ROUTER_NODE],
  edges: [],
  view: { pan: { x: 0, y: 0 }, zoom: 1 },
}

function Mounted({ nodeId = "r" }: { nodeId?: string }) {
  const node = useCanvas((s) =>
    s.docs[TAB]?.model.nodes.find((n) => n.id === nodeId))
  return (
    <RouterFields
      tabId={TAB}
      nodeId={nodeId}
      params={(node?.params ?? {}) as Record<string, unknown>}
    />
  )
}

function nodeParams(id = "r"): Record<string, unknown> {
  const n = useCanvas
    .getState()
    .docs[TAB].model.nodes.find((x) => x.id === id)
  return (n?.params ?? {}) as Record<string, unknown>
}

beforeEach(() => {
  cleanup()
  useCanvas.setState({ docs: {} })
  useCanvas.getState().ingest(TAB, JSON.stringify(DOC))
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe("RouterFields — Optimize tab", () => {
  it("renders objective, tunables and budget sections", async () => {
    const { findByText, getByPlaceholderText } = render(<Mounted />)
    fireEvent.mouseDown(await findByText("Optimize"))
    expect(await findByText("Objective")).toBeTruthy()
    expect(await findByText(/Tunables · 1/)).toBeTruthy()
    expect(await findByText("Budget")).toBeTruthy()
    expect(getByPlaceholderText("metric name, e.g. fitness")).toBeTruthy()
  })

  it("objective edits land on the doc's params", async () => {
    const { findByText, getByPlaceholderText } = render(<Mounted />)
    fireEvent.mouseDown(await findByText("Optimize"))
    const metric = getByPlaceholderText("metric name, e.g. fitness")
    fireEvent.change(metric, { target: { value: "vina_affinity" } })
    fireEvent.blur(metric)
    await waitFor(() => {
      const obj = nodeParams().objective as Record<string, unknown>
      expect(obj.metric).toBe("vina_affinity")
      expect(obj.goal).toBe("max") // untouched keys preserved
    })
    const target = getByPlaceholderText("e.g. 0.6")
    fireEvent.change(target, { target: { value: "-8.5" } })
    fireEvent.blur(target)
    await waitFor(() => {
      expect((nodeParams().objective as Record<string, unknown>).target)
        .toBe(-8.5)
    })
  })

  it("add/remove tunable mutates the search-space list", async () => {
    const { findByText } = render(<Mounted />)
    fireEvent.mouseDown(await findByText("Optimize"))
    fireEvent.click(await findByText("add tunable"))
    await waitFor(() => {
      const ts = nodeParams().tunables as unknown[]
      expect(ts.length).toBe(2)
    })
  })

  it("budget numbers write budget.<key> — empty clears back to default", async () => {
    const { findByText, getByTitle } = render(<Mounted />)
    fireEvent.mouseDown(await findByText("Optimize"))
    const runs = getByTitle("budget.max_runs — empty uses the built-in default")
    fireEvent.change(runs, { target: { value: "12" } })
    fireEvent.blur(runs)
    await waitFor(() => {
      expect((nodeParams().budget as Record<string, unknown>).max_runs)
        .toBe(12)
    })
    fireEvent.change(runs, { target: { value: "" } })
    fireEvent.blur(runs)
    await waitFor(() => {
      expect(
        (nodeParams().budget as Record<string, unknown>).max_runs,
      ).toBeUndefined()
    })
  })

  it("route mode shows the not-in-effect hint", async () => {
    const { findByText } = render(<Mounted />)
    fireEvent.mouseDown(await findByText("Optimize"))
    // flip to route mode via the top-row select — hint appears
    const doc2 = { ...DOC, nodes: [{ ...ROUTER_NODE, params: { ...ROUTER_NODE.params, mode: "route" } }] }
    useCanvas.getState().ingest(TAB, JSON.stringify(doc2))
    expect(
      await findByText(/mode is "route"/),
    ).toBeTruthy()
  })

  it("tunable target dropdown lists plan ports and prefills declared constraints", async () => {
    vi.spyOn(useWorkbench.getState(), "getTab").mockReturnValue({
      id: TAB,
      kind: "file",
      title: "x.runbook",
      ws: "w",
      path: "x.runbook",
    } as never)
    vi.spyOn(api, "tunableCandidates").mockResolvedValue({
      candidates: [
        {
          target: "prep.k", node: "prep", port: "k", dtype: "int",
          required: false, declared: true,
          constraints: { port: "k", type: "int", min: 0, max: 100 },
        },
        {
          target: "bp_1.v", node: "bp_1", port: "v", dtype: "int",
          required: true, declared: false, constraints: null,
        },
      ],
    })
    // start from an empty tunable so the pick writes a fresh row
    const doc2 = {
      ...DOC,
      nodes: [{
        ...ROUTER_NODE,
        params: { ...ROUTER_NODE.params, tunables: [{ target: "" }] },
      }],
    }
    useCanvas.getState().ingest(TAB, JSON.stringify(doc2))
    const { findByText, getByTitle } = render(<Mounted />)
    fireEvent.mouseDown(await findByText("Optimize"))
    const sel = getByTitle(
      /unwired input ports only/,
    ) as HTMLSelectElement
    // 300ms debounce → wait for the candidate options to land
    await waitFor(() =>
      expect(
        [...sel.options].some((o) => o.value === "bp_1.v"),
      ).toBe(true),
    )
    // picking a node-declared port prefills min/max from its spec
    fireEvent.change(sel, { target: { value: "prep.k" } })
    await waitFor(() => {
      const t = (nodeParams().tunables as Record<string, unknown>[])[0]
      expect(t.target).toBe("prep.k")
      expect(t.min).toBe(0)
      expect(t.max).toBe(100)
    })
    // a port with no declaration keeps just the target
    fireEvent.change(sel, { target: { value: "bp_1.v" } })
    await waitFor(() => {
      const t = (nodeParams().tunables as Record<string, unknown>[])[0]
      expect(t).toEqual({ target: "bp_1.v" })
    })
  })

  it("inputs + routes fields show worked examples as placeholders", async () => {
    const { findByText, getByPlaceholderText } = render(<Mounted />)
    // the judge prompt spells out a routing decision, not just a hint
    expect(
      getByPlaceholderText(/route to 'approve' when docking yields a pose/),
    ).toBeTruthy()
    // Inputs tab — add a row; tag + judgement get concrete examples
    fireEvent.mouseDown(await findByText("Inputs"))
    fireEvent.click(await findByText("add input"))
    expect(getByPlaceholderText("e.g. dock_score")).toBeTruthy()
    expect(
      getByPlaceholderText(/docking score ≤ −7 kcal\/mol\? did a pose get produced\?/),
    ).toBeTruthy()
    // Routes tab — name + expected-output examples (trigger label
    // carries the row count, so match loosely)
    fireEvent.mouseDown(await findByText(/^Routes/))
    expect(getByPlaceholderText("e.g. approve")).toBeTruthy()
    expect(getByPlaceholderText(/result passed QC/)).toBeTruthy()
  })

  it("model dropdown lists the live catalog; a saved unlisted spec stays visible", async () => {
    vi.spyOn(api, "agentModels").mockResolvedValue({
      models: [
        { name: "zai:glm-5.2", provider: "zai" },
        { name: "zai:glm-4.5-flash", provider: "zai", free: true },
        { name: "qwen3:8b" },
      ],
    })
    const { container } = render(<Mounted />)
    await waitFor(() =>
      expect(container.textContent).toContain("zai:glm-5.2"))
    const opts = [...container.querySelectorAll("option")].map(
      (o) => o.textContent)
    expect(opts).toContain("zai:glm-5.2 (zai)")
    expect(opts).toContain("zai:glm-4.5-flash (zai · free)")
    expect(opts).toContain("qwen3:8b")
    // params.model='glm-4.6' isn't in the catalog — marked, not
    // silently swapped for the first live entry
    expect(opts).toContain("glm-4.6 (unlisted)")
  })
})

