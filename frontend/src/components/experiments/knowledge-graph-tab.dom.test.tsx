/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
/* Agent knowledge graph tab — d3 draws one circle per entity and a line
   per relation; the header carries title + id + counts; clicking a node
   opens its detail card with the relations. */
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { api, type KnowledgeGraphPayload } from "@/lib/api"
import { KnowledgeGraphTab } from "./knowledge-graph-tab"

vi.mock("@/lib/api", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/lib/api")>()
  return { ...mod, api: { ...mod.api, agentKnowledgeGraph: vi.fn(), agentProfileAction: vi.fn() } }
})

const KG: KnowledgeGraphPayload = {
  id: "dna-repair",
  title: "DNA repair",
  nodes: [
    { id: "hgnc:TP53", label: "TP53", node_type: "gene", source: "hgnc", properties: {}, xrefs: [] },
    { id: "r:1", label: "Apoptosis", node_type: "pathway", source: "reactome", properties: {}, xrefs: [] },
    { id: "u:P09874", label: "PARP1", node_type: "protein", source: "uniprot", properties: {}, xrefs: [] },
  ],
  edges: [
    { source: "hgnc:TP53", target: "r:1", relation: "participates_in", weight: 1, evidence: ["x"], confidence: "extracted", properties: {} },
  ],
  stats: { nodes: 3, edges: 1, by_type: { gene: 1, pathway: 1, protein: 1 } },
}

beforeEach(() => {
  vi.mocked(api.agentKnowledgeGraph).mockReset()
})
afterEach(cleanup)

describe("KnowledgeGraphTab", () => {
  it("fetches the requested graph id and renders title, id, counts and nodes", async () => {
    vi.mocked(api.agentKnowledgeGraph).mockResolvedValue(KG)
    const { findByText, container } = render(<KnowledgeGraphTab graphId="dna-repair" />)
    expect(await findByText("DNA repair")).toBeTruthy()
    expect(await findByText("dna-repair")).toBeTruthy()
    expect(await findByText(/3 entities · 1 relations/)).toBeTruthy()
    expect(api.agentKnowledgeGraph).toHaveBeenCalledWith(5000, "dna-repair")
    await waitFor(() => {
      expect(container.querySelectorAll("svg[role=img] circle").length).toBe(3)
      expect(container.querySelectorAll("svg[role=img] line").length).toBe(1)
    })
  })

  it("clicking a node opens its card with the relation", async () => {
    vi.mocked(api.agentKnowledgeGraph).mockResolvedValue(KG)
    const { container, findByText } = render(<KnowledgeGraphTab graphId="dna-repair" />)
    await waitFor(() => expect(container.querySelectorAll("svg[role=img] circle").length).toBe(3))
    const g = [...container.querySelectorAll("svg[role=img] g[cursor=pointer]")].find((el) =>
      el.querySelector("title")?.textContent?.startsWith("TP53")
    )!
    fireEvent.click(g)
    expect(await findByText(/participates_in →/)).toBeTruthy()
  })

  it("shows an honest empty state and surfaces load errors", async () => {
    vi.mocked(api.agentKnowledgeGraph).mockResolvedValue({
      nodes: [], edges: [], stats: { nodes: 0, edges: 0, by_type: {} },
    })
    const a = render(<KnowledgeGraphTab graphId="x" />)
    expect(await a.findByText(/has no entities yet/)).toBeTruthy()
    a.unmount()

    vi.mocked(api.agentKnowledgeGraph).mockRejectedValue(new Error("boom"))
    const b = render(<KnowledgeGraphTab graphId="x" />)
    expect(await b.findByText("boom")).toBeTruthy()
  })

  it("type chips hide entities; search dims non-matches; focus narrows to the neighbourhood", async () => {
    vi.mocked(api.agentKnowledgeGraph).mockResolvedValue(KG)
    const { container, findByLabelText, getByTitle, findByText, findByRole } = render(
      <KnowledgeGraphTab graphId="dna-repair" />
    )
    await waitFor(() => expect(container.querySelectorAll("svg[role=img] circle").length).toBe(3))
    fireEvent.click(getByTitle("Hide pathway"))
    await waitFor(() => expect(container.querySelectorAll("svg[role=img] circle").length).toBe(2))
    expect(container.querySelectorAll("svg[role=img] line").length).toBe(0)
    fireEvent.click(getByTitle("Show pathway"))
    await waitFor(() => expect(container.querySelectorAll("svg[role=img] circle").length).toBe(3))

    fireEvent.change(await findByLabelText("search entities"), { target: { value: "parp" } })
    // match dropdown shows a row per hit — svg <title>s collide by text
    expect(await findByRole("button", { name: /PARP1/ })).toBeTruthy()
    await waitFor(() => {
      const dim = [...container.querySelectorAll("svg[role=img] g[cursor=pointer]")].filter(
        (g) => g.getAttribute("opacity") === "0.15"
      )
      expect(dim.length).toBe(2)
    })

    fireEvent.change(await findByLabelText("search entities"), { target: { value: "" } })
    const tp53 = [...container.querySelectorAll("svg[role=img] g[cursor=pointer]")].find((el) =>
      el.querySelector("title")?.textContent?.startsWith("TP53")
    )!
    fireEvent.click(tp53)
    fireEvent.click(await findByText("Focus 1-hop"))
    await waitFor(() => expect(container.querySelectorAll("svg[role=img] circle").length).toBe(2))
    fireEvent.click(await findByText(/Focus: TP53/))
    await waitFor(() => expect(container.querySelectorAll("svg[role=img] circle").length).toBe(3))
  })

  it("profile rules show the user's quote and expose disable/delete", async () => {
    const PROFILE: KnowledgeGraphPayload = {
      id: "profile",
      title: "Working profile",
      nodes: [
        { id: "rule:r1", label: "keep min_score at 0.7", node_type: "rule", source: "custom",
          properties: { tier: "rule", text: "keep min_score at 0.7", status: "active",
            scope_kind: "tool", scope_value: "bio_fetch:string", quote: "always keep STRING at 0.7" },
          xrefs: [] },
        { id: "scope:tool:bio_fetch:string", label: "tool: bio_fetch:string", node_type: "scope",
          source: "custom", properties: {}, xrefs: [] },
      ],
      edges: [{ source: "rule:r1", target: "scope:tool:bio_fetch:string", relation: "applies_to",
        weight: 1, evidence: ["user: always keep STRING at 0.7"], confidence: "extracted", properties: {} }],
      stats: { nodes: 2, edges: 1, by_type: { rule: 1, scope: 1 } },
    }
    vi.mocked(api.agentKnowledgeGraph).mockResolvedValue(PROFILE)
    vi.mocked(api.agentProfileAction).mockResolvedValue({})
    const { container, findByText } = render(<KnowledgeGraphTab graphId="profile" />)
    await waitFor(() => expect(container.querySelectorAll("svg[role=img] circle").length).toBe(2))
    const g = [...container.querySelectorAll("svg[role=img] g[cursor=pointer]")].find((el) =>
      el.querySelector("title")?.textContent?.startsWith("keep min_score")
    )!
    fireEvent.click(g)
    expect(await findByText("“always keep STRING at 0.7”")).toBeTruthy()
    fireEvent.click(await findByText("Disable"))
    await waitFor(() => expect(api.agentProfileAction).toHaveBeenCalledWith("rule:r1", "disable"))
  })
})
