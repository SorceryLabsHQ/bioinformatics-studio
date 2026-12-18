/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
/* Campaign knowledge graph — d3 renders run nodes + delta edges,
   clicking a node shows the detail card; 'Promote' is a two-click
   confirm that posts the leaf's override union exactly once. */
import { cleanup, render, waitFor, fireEvent } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  api,
  type CampaignRunRow,
  type CampaignTree,
} from "@/lib/api"
import { CampaignView } from "./campaign-view"

vi.mock("@/lib/api", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/lib/api")>()
  return {
    ...mod,
    api: {
      ...mod.api,
      orchCampaign: vi.fn(),
      promoteCampaignLeaf: vi.fn(),
      castRunbookFrom: vi.fn(),
    },
  }
})

function row(over: Partial<CampaignRunRow>): CampaignRunRow {
  return {
    campaign_id: "camp_x",
    run_id: "run_x",
    parent_run_id: null,
    depth: 0,
    iteration: 0,
    replicate: 0,
    from_node: null,
    delta: null,
    dedup_key: null,
    decided_by: null,
    decision: null,
    verdict: "kept",
    tombstone: 0,
    metrics: {},
    status: "completed",
    ...over,
  }
}

const TREE: CampaignTree = {
  campaign: {
    id: "camp_x",
    runbook_path: "/w/exp.runbook",
    root_run_id: "run_root",
    status: "active",
    objective: { metric: "fitness", goal: "max" },
    budget: {},
    spent: {},
    created_at: "2026-01-01 00:00:00",
  },
  runs: [
    row({ run_id: "run_root", metrics: { fitness: 10 } }),
    row({
      run_id: "run_c1",
      parent_run_id: "run_root",
      depth: 1,
      iteration: 1,
      from_node: "prep",
      delta: { kind: "params",
               changes: [{ target: "prep.k", to: 5 }],
               reason: "" },
      decided_by: "router:r",
      metrics: { fitness: 42.5 },
    }),
    row({
      run_id: "run_c2",
      parent_run_id: "run_c1",
      depth: 2,
      iteration: 2,
      from_node: "prep",
      delta: { kind: "params",
               changes: [{ target: "prep.k", to: 9 },
                         { target: "prep.m", to: 2 }],
               reason: "" },
      decided_by: "router:r",
      verdict: "discarded",
      metrics: { fitness: 7 },
    }),
  ],
  trace: [],
  ws: "ws1",
  path: "exp.runbook",
}

beforeEach(() => {
  cleanup()
  vi.clearAllMocks()
  vi.mocked(api.orchCampaign).mockResolvedValue(TREE)
})

describe("CampaignView", () => {
  it("renders one svg node per campaign run with a delta edge label", async () => {
    const { container, findByText } = render(<CampaignView campaignId="camp_x" />)
    await findByText("camp_x")
    await waitFor(() => {
      const circles = container.querySelectorAll("svg[data-testid=campaign-graph] circle")
      expect(circles.length).toBe(3)
    })
    // edge delta summary "k=5" on the first child link
    await waitFor(() => {
      const texts = [...container.querySelectorAll("svg[data-testid=campaign-graph] text")].map((t) => t.textContent)
      expect(texts).toContain("k=5")
    })
  })

  it("clicking a node opens its detail card with metrics + decision", async () => {
    const { container, findByText, findAllByText } = render(<CampaignView campaignId="camp_x" />)
    await waitFor(() => expect(container.querySelectorAll("svg[data-testid=campaign-graph] circle").length).toBe(3))
    fireEvent.click(container.querySelectorAll("svg[data-testid=campaign-graph] circle")[1]) // run_c1
    expect(await findByText("run_c1")).toBeTruthy()
    expect(await findByText("router:r")).toBeTruthy()
    // 'fitness'/'prep.k' also appear as plot yLabel/sweep titles —
    // presence, not uniqueness
    expect((await findAllByText("fitness")).length).toBeGreaterThan(0)
    expect((await findAllByText("42.5")).length).toBe(2) // label + detail card
    expect((await findAllByText("prep.k")).length).toBeGreaterThan(0)
  })

  it("Promote is a two-click confirm posting the root→leaf override union", async () => {
    vi.mocked(api.promoteCampaignLeaf).mockResolvedValue({ ok: true, applied: 2 })
    const { container, findByText } = render(<CampaignView campaignId="camp_x" />)
    await waitFor(() => expect(container.querySelectorAll("svg[data-testid=campaign-graph] circle").length).toBe(3))
    fireEvent.click(container.querySelectorAll("svg[data-testid=campaign-graph] circle")[2]) // leaf c2
    const btn = await findByText("Promote")
    fireEvent.click(btn) // arms — nothing sent yet
    expect(api.promoteCampaignLeaf).not.toHaveBeenCalled()
    fireEvent.click(await findByText("Confirm write?"))
    await waitFor(() => {
      expect(api.promoteCampaignLeaf).toHaveBeenCalledWith(
        "ws1", "exp.runbook",
        { "prep.k": 9, "prep.m": 2 }, // leaf's k wins over parent's 5
      )
    })
  })

  it("Branch calls cast_from with the leaf's ancestor chain", async () => {
    vi.mocked(api.castRunbookFrom).mockResolvedValue({ id: "run_new" } as never)
    const { container, findByText } = render(<CampaignView campaignId="camp_x" />)
    await waitFor(() => expect(container.querySelectorAll("svg[data-testid=campaign-graph] circle").length).toBe(3))
    fireEvent.click(container.querySelectorAll("svg[data-testid=campaign-graph] circle")[2])
    fireEvent.click(await findByText("Branch"))
    await waitFor(() => {
      expect(api.castRunbookFrom).toHaveBeenCalledWith(
        "ws1", "exp.runbook", "prep",
        // the leaf leads the chain — it's the new run's campaign
        // parent — and its effective overrides ride along as pins so
        // the branch replays THIS config, not runbook defaults
        { resume_from: ["run_c2", "run_c1", "run_root"],
          pins: { prep: { k: 9, m: 2 } } },
      )
    })
  })

  it("shows an empty state for a campaign with no runs", async () => {
    vi.mocked(api.orchCampaign).mockResolvedValue({ ...TREE, runs: [] })
    const { findByText } = render(<CampaignView campaignId="camp_x" />)
    expect(await findByText(/no runs yet/)).toBeTruthy()
  })
})
