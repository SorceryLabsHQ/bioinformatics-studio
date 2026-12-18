/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
/* NodeCreateDialog — "make a node" from the code toolbar. Prefills
 * metadata from the file; Compile posts the buffer's code to
 * /nodes/validate and draws the compiled node preview; Install posts
 * the same spec to /nodes/install and refreshes the palette. */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { cleanup, render, fireEvent, waitFor } from "@testing-library/react"
import { api, type NodePackReport } from "@/lib/api"
import { useWorkbench } from "@/lib/workbench"
import { useUi } from "@/stores/ui"
import { NodeCreateDialog } from "./node-create-dialog"
import type { PaneTab } from "@/stores/panes"

vi.mock("@/lib/api", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/lib/api")>()
  return {
    ...mod,
    api: {
      ...mod.api,
      validateNodes: vi.fn(),
      installNodes: vi.fn(),
      customNodes: vi.fn(),
    },
  }
})

const tab = {
  id: "t:script",
  ws: "w",
  path: "tools/clean-reads.py",
  title: "clean-reads.py",
} as PaneTab

const HEALTHY: NodePackReport = {
  ok: true,
  pack: "",
  total: 1,
  healthy: 1,
  nodes: [
    {
      node_id: "clean_reads",
      function_name: "run",
      title: "clean reads",
      language: "python",
      ok: true,
      issues: [],
      node: {
        kind: "script",
        ref: "sys:script:python",
        params: { function_name: "run" },
        in: [{ id: "reads", dtype: "file:fastq" }],
        out: [{ id: "out", dtype: "file:fastq" }],
        description: "trims reads",
      },
    },
  ],
}

const UNHEALTHY: NodePackReport = {
  ok: false,
  pack: "",
  total: 1,
  healthy: 0,
  nodes: [
    {
      node_id: "clean_reads",
      function_name: "run",
      title: "clean reads",
      language: "python",
      ok: false,
      issues: [
        { code: "no_function_name", message: "node has no function_name" },
      ],
    },
  ],
}

function clickBtn(name: string) {
  const btn = [...document.querySelectorAll("button")].find((b) =>
    b.textContent?.includes(name)
  )
  expect(btn, `button "${name}"`).toBeTruthy()
  fireEvent.click(btn!)
}

function open() {
  useWorkbench.getState().setBuffer(tab.id, "def run(x):\n    return x", "e1")
  return render(<NodeCreateDialog tab={tab} open onOpenChange={() => {}} />)
}

afterEach(cleanup)

describe("node create dialog", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(api.validateNodes).mockResolvedValue(HEALTHY)
    vi.mocked(api.installNodes).mockResolvedValue({
      installed: 1,
      skipped: [],
      report: HEALTHY,
    })
    vi.mocked(api.customNodes).mockResolvedValue({ nodes: [] })
  })

  it("compile → preview → install: spec, drawn node, then install call", async () => {
    const { getByLabelText } = open()
    await waitFor(() =>
      expect(
        (getByLabelText("node title") as HTMLInputElement).value
      ).toBe("clean reads")
    )
    expect((getByLabelText("node id") as HTMLInputElement).value).toBe(
      "clean_reads"
    )

    // no Install button before compile
    expect(
      [...document.querySelectorAll("button")].find((b) =>
        b.textContent?.includes("Install")
      )
    ).toBeUndefined()

    clickBtn("Compile")
    await waitFor(() => expect(api.validateNodes).toHaveBeenCalled())
    const [specs] = vi.mocked(api.validateNodes).mock.calls[0]
    expect(specs).toEqual([
      expect.objectContaining({
        node_id: "clean_reads",
        title: "clean reads",
        function_name: "run",
        language: "python",
        source_code: "def run(x):\n    return x",
      }),
    ])

    // the compiled node is drawn — its derived ports show with dtypes
    await waitFor(() =>
      expect(document.body.textContent).toContain("this is your node")
    )
    expect(document.body.textContent).toContain("reads")
    expect(document.body.textContent).toContain("trims reads")

    clickBtn("Install node")
    await waitFor(() => expect(api.installNodes).toHaveBeenCalled())
    await waitFor(() => expect(api.customNodes).toHaveBeenCalled())
    expect(useUi.getState().nodesVersion).toBeGreaterThan(0)
  })

  it("an unhealthy compile shows issues inline and no install", async () => {
    vi.mocked(api.validateNodes).mockResolvedValue(UNHEALTHY)
    open()
    clickBtn("Compile")
    await waitFor(() =>
      expect(document.body.textContent).toContain(
        "node has no function_name"
      )
    )
    expect(
      [...document.querySelectorAll("button")].find((b) =>
        b.textContent?.includes("Install")
      )
    ).toBeUndefined()
    expect(api.installNodes).not.toHaveBeenCalled()
  })

  it("editing a field after compile clears the preview", async () => {
    const { getByLabelText } = open()
    clickBtn("Compile")
    await waitFor(() =>
      expect(document.body.textContent).toContain("this is your node")
    )
    fireEvent.change(getByLabelText("function name"), {
      target: { value: "main" },
    })
    await waitFor(() =>
      expect(document.body.textContent).not.toContain("this is your node")
    )
  })
})
