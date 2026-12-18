/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
/* Nodes panel — the search-adjacent filter menu narrows the custom
 * node list on real stored fields: language, kind, pack, env binding.
 * Radix DropdownMenu renders into document.body, so menu queries go
 * through `document`, not the render container. */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { cleanup, render, fireEvent, waitFor, within } from "@testing-library/react"
import { api, type CustomNodeEntry } from "@/lib/api"
import { NodesPanel } from "./nodes-panel"

vi.mock("@/lib/api", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/lib/api")>()
  return { ...mod, api: { ...mod.api, customNodes: vi.fn() } }
})

function entry(over: Partial<CustomNodeEntry>): CustomNodeEntry {
  return {
    node_id: "n",
    ref: "custom:n",
    runtime_ref: "sys:script:python",
    title: "Node",
    function_name: "run",
    language: "python",
    description: "",
    kind: "script",
    params: {},
    env: {},
    in: [],
    out: [],
    pack: "",
    ...over,
  }
}

const NODES: CustomNodeEntry[] = [
  entry({
    node_id: "py_a",
    ref: "custom:py_a",
    title: "Alpha",
    language: "python",
    pack: "rdkit",
    env: { python: "/opt/conda/envs/rdkit" },
    tags: ["chem", "qsar"],
  }),
  entry({
    node_id: "py_b",
    ref: "custom:py_b",
    title: "Beta",
    language: "python",
    pack: "rdkit",
    tags: ["chem"],
  }),
  entry({
    node_id: "r_c",
    ref: "custom:r_c",
    title: "Gamma",
    language: "r",
    pack: "stats",
    kind: "tool",
    tags: ["bio"],
  }),
]

async function openFilterMenu(container: HTMLElement) {
  const btn = container.querySelector('button[aria-label="filter nodes"]')!
  fireEvent.pointerDown(btn, { button: 0, ctrlKey: false })
  fireEvent.click(btn)
  await waitFor(() =>
    expect(
      document.querySelector('[role="menuitemcheckbox"]')
    ).toBeTruthy()
  )
}

function menuItem(name: string): HTMLElement {
  const el = [...document.querySelectorAll('[role="menuitemcheckbox"]')].find(
    (i) => i.textContent?.trim() === name
  )
  expect(el, `menu item ${name}`).toBeTruthy()
  return el as HTMLElement
}

function visibleTitles(container: HTMLElement): string[] {
  return [...container.querySelectorAll(".line-clamp-2")]
    .filter((el) => el.closest(".group"))
    .map((el) => el.textContent ?? "")
}

describe("nodes panel filters", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(api.customNodes).mockResolvedValue({ nodes: NODES })
  })
  afterEach(cleanup)

  async function mount() {
    const { container } = render(<NodesPanel />)
    await waitFor(() => expect(api.customNodes).toHaveBeenCalled())
    const tabBtn = within(container).getByText("Custom Nodes")
    fireEvent.mouseDown(tabBtn, { button: 0, ctrlKey: false })
    fireEvent.click(tabBtn)
    await waitFor(() => expect(visibleTitles(container)).toContain("Alpha"))
    return container
  }

  it("the filter menu derives options from installed nodes", async () => {
    const container = await mount()
    await openFilterMenu(container)
    // every present language/kind/pack/tag is offered; values nothing
    // uses (bash) are NOT — the menu is truthful, not aspirational
    for (const label of ["python", "r", "script", "tool", "rdkit", "stats",
                         "chem", "qsar", "bio", "has env binding"])
      expect(menuItem(label)).toBeTruthy()
    expect(
      [...document.querySelectorAll('[role="menuitemcheckbox"]')]
        .find((i) => i.textContent?.trim() === "bash")
    ).toBeUndefined()
  })

  it("tag filter narrows the list; two tags OR", async () => {
    const container = await mount()
    await openFilterMenu(container)
    fireEvent.click(menuItem("qsar"))
    await waitFor(() => expect(visibleTitles(container)).toEqual(["Alpha"]))
    fireEvent.click(menuItem("bio"))
    await waitFor(() =>
      expect(visibleTitles(container).sort()).toEqual(["Alpha", "Gamma"])
    )
  })

  it("active filters render as removable chips", async () => {
    const container = await mount()
    await openFilterMenu(container)
    fireEvent.click(menuItem("rdkit"))
    await waitFor(() => expect(visibleTitles(container).length).toBe(2))
    // chip row appears under the search bar; clicking it removes the
    // filter without reopening the menu
    const chip = [...container.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "pack: rdkit"
    )
    expect(chip).toBeTruthy()
    fireEvent.click(chip!)
    await waitFor(() =>
      expect(visibleTitles(container).sort())
        .toEqual(["Alpha", "Beta", "Gamma"])
    )
  })

  it("language filter narrows the list; a second tick ORs", async () => {
    const container = await mount()
    await openFilterMenu(container)
    // checkbox items keep the menu open (select is prevented) — tick
    // both values from the same open menu
    fireEvent.click(menuItem("r"))
    await waitFor(() => expect(visibleTitles(container)).toEqual(["Gamma"]))
    fireEvent.click(menuItem("python"))
    await waitFor(() =>
      expect(visibleTitles(container).sort()).toEqual(["Alpha", "Beta", "Gamma"])
    )
  })

  it("pack and env filters AND across dimensions; clear resets", async () => {
    const container = await mount()
    await openFilterMenu(container)
    fireEvent.click(menuItem("rdkit"))
    await waitFor(() =>
      expect(visibleTitles(container).sort()).toEqual(["Alpha", "Beta"])
    )
    fireEvent.click(menuItem("has env binding"))
    await waitFor(() => expect(visibleTitles(container)).toEqual(["Alpha"]))
    // clear button appears once filters are active
    const clear = [...document.querySelectorAll("button")].find((b) =>
      b.textContent?.startsWith("Clear")
    )
    expect(clear).toBeTruthy()
    fireEvent.click(clear!)
    await waitFor(() =>
      expect(visibleTitles(container).sort()).toEqual(["Alpha", "Beta", "Gamma"])
    )
  })
})
