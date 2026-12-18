/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
/* Experiments panel — lists agent knowledge graphs with title/counts,
   opens a 'graph' editor tab on click, shows the empty state. */
import { cleanup, render, waitFor, fireEvent, screen } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { api } from "@/lib/api"
import { usePanes } from "@/stores/panes"
import { ExperimentsPanel } from "./experiments-panel"

vi.mock("@/lib/api", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/lib/api")>()
  return {
    ...mod,
    api: {
      ...mod.api,
      agentKnowledgeGraphs: vi.fn(),
      agentDeleteKnowledgeGraph: vi.fn(),
    },
  }
})

beforeEach(() => {
  cleanup()
  vi.clearAllMocks()
  vi.mocked(api.agentKnowledgeGraphs).mockResolvedValue({ graphs: [] })
  usePanes.setState({
    areas: { editor: null, bottom: null },
    panes: {},
    focused: { editor: null, bottom: null },
    hydrated: true,
  })
})

describe("ExperimentsPanel", () => {
  it("lists each agent graph by title and opens it as a tab", async () => {
    vi.mocked(api.agentKnowledgeGraphs).mockResolvedValue({
      graphs: [
        { id: "main", title: "Main knowledge graph", nodes: 277, edges: 366 },
        { id: "dna-repair", title: "DNA repair", nodes: 12, edges: 9 },
        { id: "landscape", title: "p53 landscape", nodes: 20, edges: 15,
          kind: "combined", members: ["main", "dna-repair"] },
      ],
    })
    const { findByText } = render(<ExperimentsPanel />)
    expect(await findByText("Main knowledge graph")).toBeTruthy()
    expect(await findByText(/277 entities · 366 relations/)).toBeTruthy()
    expect(await findByText("3 of 3 graphs")).toBeTruthy()
    expect(await findByText("combined · 2")).toBeTruthy()
    fireEvent.click(await findByText("DNA repair"))
    await waitFor(() => {
      const tabs = Object.values(usePanes.getState().panes).flatMap((p) => p.tabs)
      const t = tabs.find((t) => t.kind === "graph")
      expect(t).toBeTruthy()
      expect(t!.id).toBe("graph:dna-repair")
      expect(t!.graphId).toBe("dna-repair")
      expect(t!.title).toBe("DNA repair")
    })
  })

  it("shows an honest empty state", async () => {
    const { findByText } = render(<ExperimentsPanel />)
    expect(await findByText(/No knowledge graphs yet/)).toBeTruthy()
  })

  it("surfaces a load error instead of hanging", async () => {
    vi.mocked(api.agentKnowledgeGraphs).mockRejectedValue(new Error("db locked"))
    const { findByText } = render(<ExperimentsPanel />)
    expect(await findByText(/db locked/)).toBeTruthy()
  })
})
it("the Knowledge search filters the graph list", async () => {
  vi.mocked(api.agentKnowledgeGraphs).mockResolvedValue({
    graphs: [
      { id: "main", title: "Main knowledge graph", nodes: 277, edges: 366 },
      { id: "dna-repair", title: "DNA repair", nodes: 12, edges: 9 },
      { id: "landscape", title: "p53 landscape", nodes: 20, edges: 15,
        kind: "combined", members: ["main", "dna-repair"] },
    ],
  })
  const { findByLabelText, findByText, queryByText } = render(
    <ExperimentsPanel />
  )
  await findByText("Main knowledge graph")
  fireEvent.change(await findByLabelText("search graphs"), { target: { value: "dna" } })
  expect(await findByText("1 of 3 graphs")).toBeTruthy()
  await findByText("DNA repair")
  expect(queryByText("Main knowledge graph")).toBeNull()
})

describe("delete buttons", () => {
  const GRAPHS = [
    { id: "dna-repair", title: "DNA repair", nodes: 12, edges: 9 },
    { id: "profile", title: "Working profile", nodes: 5, edges: 3, kind: "profile", members: [] },
  ]

  it("deleting a graph confirms, calls the API, closes its open tab and refreshes", async () => {
    vi.mocked(api.agentKnowledgeGraphs).mockResolvedValue({ graphs: GRAPHS })
    vi.mocked(api.agentDeleteKnowledgeGraph).mockResolvedValue({ deleted: "dna-repair", nodes: 12, edges: 9 })
    const confirm = vi.fn((_m?: string) => true)
    window.confirm = confirm
    const { findByText, findByLabelText } = render(<ExperimentsPanel />)
    fireEvent.click(await findByText("DNA repair")) // opens graph:dna-repair
    await waitFor(() =>
      expect(Object.values(usePanes.getState().panes).flatMap((p) => p.tabs).map((t) => t.id)).toContain("graph:dna-repair")
    )
    vi.mocked(api.agentKnowledgeGraphs).mockResolvedValue({ graphs: [GRAPHS[1]] })
    fireEvent.click(await findByLabelText("Delete DNA repair"))
    await waitFor(() => expect(api.agentDeleteKnowledgeGraph).toHaveBeenCalledWith("dna-repair"))
    expect(confirm.mock.calls[0][0]).toMatch(/DNA repair/)
    await waitFor(() =>
      expect(Object.values(usePanes.getState().panes).flatMap((p) => p.tabs)).toHaveLength(0)
    )
    await waitFor(() => expect(screen.queryByText("DNA repair")).toBeNull())
  })

  it("cancelling the confirmation deletes nothing; the profile warns it removes your rules", async () => {
    vi.mocked(api.agentKnowledgeGraphs).mockResolvedValue({ graphs: GRAPHS })
    const confirm = vi.fn((_m?: string) => false)
    window.confirm = confirm
    const { findByLabelText } = render(<ExperimentsPanel />)
    fireEvent.click(await findByLabelText("Delete Working profile"))
    expect(confirm.mock.calls[0][0]).toMatch(/rule and habit/)
    expect(api.agentDeleteKnowledgeGraph).not.toHaveBeenCalled()
  })
})
