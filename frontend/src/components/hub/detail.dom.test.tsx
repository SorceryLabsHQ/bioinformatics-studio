/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>()
  return {
    ...actual,
    api: {
      ...actual.api,
      hubPackage: vi.fn(),
      hubPackageSub: vi.fn(),
      hubPackageIcon: vi.fn(),
      hubRepoSub: vi.fn(),
      hubInstall: vi.fn(),
      hubInstalled: vi.fn(),
      validateNodes: vi.fn(),
    },
  }
})

import { api, ApiError } from "@/lib/api"
import { useHub } from "@/stores/hub"
import { PackageDetail } from "./package-detail"
import { NodeEditorDialog } from "./node-editor"

const PKG = {
  owner: "alice",
  name: "bio-tools",
  id: "alice/bio-tools",
  display_name: "Bio Tools",
  description: "Assay helpers",
  license: "MIT",
  tags: ["bio"],
  type: "nodepack",
  visibility: "public" as const,
  latest_version: "1.0.0",
}

const DETAIL = {
  ...PKG,
  node_count: 1,
  versions: [
    {
      version: "1.0.0",
      changelog: "first release",
      commit_sha: "abc123",
      created_at: "2025-01-01T00:00:00Z",
    },
  ],
  validation: {
    ok: true,
    pack: "alice/bio-tools",
    total: 1,
    healthy: 1,
    nodes: [
      {
        node_id: "custom:python:process",
        function_name: "process",
        title: "Process",
        language: "python",
        ok: true,
        issues: [],
      },
    ],
  },
}

const NODE = {
  node_id: "custom:python:process",
  function_name: "process",
  title: "Process",
  language: "python",
  description: "process the input",
  source_code: "def process(x): return x",
  inputs: [
    { id: "x", name: "x", type: "string", description: "input", required: true },
  ],
  outputs: [{ id: "y", name: "y", type: "table", multi: true }],
  tags: ["qc"],
}

function flush() {
  return act(async () => {})
}

beforeEach(() => {
  cleanup()
  vi.clearAllMocks()
  useHub.setState({
    status: {
      configured: true,
      reachable: true,
      service: { name: "sorcery-hub" },
      signed_in: false,
      username: null,
    },
    installed: [],
    statusError: null,
  })
  vi.mocked(api.hubPackage).mockResolvedValue(DETAIL)
  vi.mocked(api.hubPackageIcon).mockResolvedValue(null)
  vi.mocked(api.hubPackageSub).mockImplementation(
    async (_id: string, sub: string) => {
      if (sub === "readme") return { readme: "# Hello" } as never
      if (sub === "nodes") return { nodes: [NODE] } as never
      if (sub === "file") return { content: "pip install x" } as never
      if (sub === "tree")
        return {
          tree: [
            { path: "manifest.json", size: 100 },
            { path: "files/install.sh", size: 20 },
          ],
        } as never
      if (sub === "history") return { commits: [{ sha: "abc123" }] } as never
      return {} as never
    },
  )
})

describe("PackageDetail", () => {
  it("renders the header card with meta and the versions sidebar", async () => {
    render(<PackageDetail id="alice/bio-tools" onBack={() => {}} onNeedAuth={() => {}} />)
    await flush()
    expect(screen.getByText("Bio Tools")).toBeTruthy()
    expect(screen.getByText("alice/bio-tools")).toBeTruthy()
    expect(screen.getByText("first release")).toBeTruthy()
    expect(screen.getByText("1/1 valid")).toBeTruthy()
  })

  it("refetches content for a selected version ref", async () => {
    render(<PackageDetail id="alice/bio-tools" onBack={() => {}} onNeedAuth={() => {}} />)
    await flush()
    fireEvent.click(screen.getByRole("tab", { name: /v1\.0\.0/ }))
    await flush()
    const calls = vi.mocked(api.hubPackageSub).mock.calls
    const readmeCalls = calls.filter((c) => c[1] === "readme")
    expect(
      readmeCalls.some((c) => (c[2] as { ref?: string })?.ref === "v1.0.0"),
    ).toBe(true)
  })

  it("renders canvas-style node cards with ports on the Nodes tab", async () => {
    render(<PackageDetail id="alice/bio-tools" onBack={() => {}} onNeedAuth={() => {}} />)
    await flush()
    fireEvent.mouseDown(screen.getByRole("tab", { name: /Nodes/ }), { button: 0, ctrlKey: false })
    await flush()
    expect(screen.getByText("Process")).toBeTruthy()
    // canvas-faithful card (Bio's CanvasStyleNodeCard): port NAME labels
    // (not input_0 ids), dtype pill badges, description, fn badge,
    // language pill, required `*` and multi `[]`
    expect(screen.getByText("x")).toBeTruthy()
    expect(screen.getByText("str")).toBeTruthy()
    expect(screen.getByText("table[]")).toBeTruthy()
    expect(screen.getByText("process the input")).toBeTruthy()
    expect(screen.getByText("python")).toBeTruthy()
    expect(screen.getByText("process")).toBeTruthy()
    expect(screen.getByText("input")).toBeTruthy() // port description inline
  })

  it("doesn't crash when the stored validation is an empty object", async () => {
    // REST-edited repos have no post-push report — the hub returns {}
    vi.mocked(api.hubPackage).mockResolvedValue({
      ...DETAIL,
      validation: {} as never,
    })
    render(<PackageDetail id="alice/bio-tools" onBack={() => {}} onNeedAuth={() => {}} />)
    await flush()
    fireEvent.mouseDown(screen.getByRole("tab", { name: /Nodes/ }), {
      button: 0, ctrlKey: false,
    })
    await flush()
    expect(screen.getByText("Process")).toBeTruthy()
  })

  it("renders malformed node specs without crashing", async () => {
    // registry payloads are untrusted — legacy packs have shipped ports as
    // repr-strings and non-string fields; the card must degrade, not throw
    vi.mocked(api.hubPackageSub).mockImplementation(
      async (_id: string, sub: string) => {
        if (sub === "nodes")
          return {
            nodes: [
              {
                ...NODE,
                title: "Weird",
                inputs: "'[x, y]'",
                outputs: [{ name: "o", type: 42 }, "not-a-dict", null],
                tags: [1, "ok-tag"],
                language: null,
              },
            ],
          } as never
        if (sub === "readme") return { readme: "# Hi" } as never
        return {} as never
      },
    )
    render(<PackageDetail id="alice/bio-tools" onBack={() => {}} onNeedAuth={() => {}} />)
    await flush()
    fireEvent.mouseDown(screen.getByRole("tab", { name: /Nodes/ }), {
      button: 0, ctrlKey: false,
    })
    await flush()
    expect(screen.getByText("Weird")).toBeTruthy()
    expect(screen.getByText("o")).toBeTruthy()
  })

  it("shows install.sh on its tab", async () => {
    render(<PackageDetail id="alice/bio-tools" onBack={() => {}} onNeedAuth={() => {}} />)
    await flush()
    fireEvent.mouseDown(screen.getByRole("tab", { name: /install\.sh/ }), { button: 0, ctrlKey: false })
    await flush()
    expect(screen.getByText(/pip install x/)).toBeTruthy()
  })

  it("browses the file tree and previews a file", async () => {
    render(<PackageDetail id="alice/bio-tools" onBack={() => {}} onNeedAuth={() => {}} />)
    await flush()
    fireEvent.mouseDown(screen.getByRole("tab", { name: /Files/ }), { button: 0, ctrlKey: false })
    await flush()
    expect(screen.getByText("manifest.json")).toBeTruthy()
    fireEvent.click(screen.getByText("manifest.json"))
    await flush()
    const calls = vi.mocked(api.hubPackageSub).mock.calls
    expect(
      calls.some(
        (c) =>
          c[1] === "file" &&
          (c[2] as { path?: string })?.path === "manifest.json",
      ),
    ).toBe(true)
    expect(screen.getByText(/pip install x/)).toBeTruthy()
  })

  it("opens the install-result dialog after installing", async () => {
    vi.mocked(api.hubInstall).mockResolvedValue({
      pack: "alice/bio-tools",
      version: "1.0.0",
      installed: 1,
      skipped: [],
      report: {
        ok: true,
        pack: "alice/bio-tools",
        total: 1,
        healthy: 1,
        nodes: [
          {
            node_id: "custom:python:process",
            function_name: "process",
            title: "Process",
            language: "python",
            ok: true,
            issues: [],
          },
        ],
      },
    })
    vi.mocked(api.hubInstalled).mockResolvedValue({ packs: [] })
    render(<PackageDetail id="alice/bio-tools" onBack={() => {}} onNeedAuth={() => {}} />)
    await flush()
    fireEvent.click(screen.getByRole("button", { name: /Install/ }))
    await flush()
    expect(screen.getByText(/Installed alice\/bio-tools/)).toBeTruthy()
    fireEvent.click(screen.getByRole("button", { name: "Done" }))
    await flush()
  })

  it("shows the working-branch banner in editable mode", async () => {
    // HEAD sha differs from the tag sha → unpublished changes
    vi.mocked(api.hubPackageSub).mockImplementation(
      async (_id: string, sub: string) => {
        if (sub === "history") return { commits: [{ sha: "fff999" }] } as never
        if (sub === "readme") return { readme: "" } as never
        if (sub === "nodes") return { nodes: [] } as never
        return {} as never
      },
    )
    render(
      <PackageDetail
        id="alice/bio-tools"
        onBack={() => {}}
        onNeedAuth={() => {}}
        actions={{ editable: true }}
      />,
    )
    await flush()
    expect(screen.getByText(/changes since the latest/)).toBeTruthy()
  })

  it("editable mode shows the metadata Edit and Publish actions", async () => {
    render(
      <PackageDetail
        id="alice/bio-tools"
        onBack={() => {}}
        onNeedAuth={() => {}}
        actions={{ editable: true, onPublish: vi.fn(), onEditMetadata: vi.fn() }}
      />,
    )
    await flush()
    expect(screen.getByRole("button", { name: /Publish/ })).toBeTruthy()
    expect(screen.getByRole("button", { name: /^Edit$/ })).toBeTruthy()
  })
})

describe("NodeEditorDialog", () => {
  it("blocks save on client-side validation issues, then force-saves", async () => {
    vi.mocked(api.validateNodes).mockResolvedValue({
      ok: false,
      pack: "alice/bio-tools",
      total: 1,
      healthy: 0,
      nodes: [
        {
          node_id: "x",
          function_name: "bad",
          title: "bad",
          language: "python",
          ok: false,
          issues: [
            { code: "declared_input_missing", message: "'nope' is not a parameter" },
          ],
        },
      ],
    })
    const onSaved = vi.fn()
    render(
      <NodeEditorDialog id="alice/bio-tools" node={null} onClose={() => {}} onSaved={onSaved} />,
    )
    fireEvent.change(screen.getByLabelText(/Function name/), {
      target: { value: "bad" },
    })
    fireEvent.change(screen.getByLabelText(/Source code/), {
      target: { value: "def bad(): pass" },
    })
    fireEvent.click(screen.getByRole("button", { name: "Add node" }))
    await flush()
    expect(screen.getByText(/declared_input_missing/)).toBeTruthy()
    expect(api.hubRepoSub).not.toHaveBeenCalled()
    // force checkbox → retry saves through the hub write path
    fireEvent.click(screen.getByRole("checkbox"))
    await flush()
    vi.mocked(api.validateNodes).mockResolvedValue({
      ok: false,
      pack: "alice/bio-tools",
      total: 1,
      healthy: 0,
      nodes: [
        {
          node_id: "x",
          function_name: "bad",
          title: "bad",
          language: "python",
          ok: false,
          issues: [{ code: "x", message: "y" }],
        },
      ],
    })
    vi.mocked(api.hubRepoSub).mockResolvedValue({ commit: "abc" })
    fireEvent.click(screen.getByRole("button", { name: "Add node" }))
    await flush()
    expect(api.hubRepoSub).toHaveBeenCalledWith(
      "alice/bio-tools",
      "nodes",
      "POST",
      expect.objectContaining({ function_name: "bad", force: true }),
    )
    expect(onSaved).toHaveBeenCalled()
  })

  it("surfaces hub-side 422 issues", async () => {
    vi.mocked(api.validateNodes).mockResolvedValue({
      ok: true,
      pack: "alice/bio-tools",
      total: 1,
      healthy: 1,
      nodes: [
        {
          node_id: "x",
          function_name: "n",
          title: "n",
          language: "python",
          ok: true,
          issues: [],
        },
      ],
    })
    vi.mocked(api.hubRepoSub).mockRejectedValue(
      new ApiError(422, {
        detail: { issues: [{ code: "hub_rule", message: "hub says no" }] },
      }),
    )
    render(
      <NodeEditorDialog id="alice/bio-tools" node={null} onClose={() => {}} onSaved={() => {}} />,
    )
    fireEvent.change(screen.getByLabelText(/Function name/), {
      target: { value: "n" },
    })
    fireEvent.change(screen.getByLabelText(/Source code/), {
      target: { value: "def n(): pass" },
    })
    fireEvent.click(screen.getByRole("button", { name: "Add node" }))
    await flush()
    expect(screen.getByText(/hub_rule/)).toBeTruthy()
  })
})
