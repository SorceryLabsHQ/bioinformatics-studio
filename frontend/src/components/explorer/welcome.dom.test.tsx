/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
/* Empty-explorer welcome: the three rows render when no workspace is
 * open, creation flows through ensure→write→open, and the folder
 * picker navigates + registers. */

import { describe, expect, it, vi, beforeEach } from "vitest"
import { render, waitFor, act, fireEvent } from "@testing-library/react"
import { createElement } from "react"

const ensureDefaultWorkspace = vi.fn()
const writeFile = vi.fn()
const listDir = vi.fn()
const browseDirs = vi.fn()
const addWorkspaceApi = vi.fn()
const pickFolderApi = vi.fn()
const openExplorerApi = vi.fn()
const openFile = vi.fn()

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>()
  return {
    ...actual,
    api: {
      ...actual.api,
      workspaces: vi.fn().mockResolvedValue([]),
      ensureDefaultWorkspace: (...a: unknown[]) => ensureDefaultWorkspace(...a),
      writeFile: (...a: unknown[]) => writeFile(...a),
      listDir: (...a: unknown[]) => listDir(...a),
      browseDirs: (...a: unknown[]) => browseDirs(...a),
      addWorkspace: (...a: unknown[]) => addWorkspaceApi(...a),
      pickFolder: (...a: unknown[]) => pickFolderApi(...a),
      openExplorer: (...a: unknown[]) => openExplorerApi(...a),
      readFile: vi.fn().mockResolvedValue({ content: "", etag: "e1" }),
    },
  }
})

vi.mock("@/lib/workbench", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/workbench")>()
  return {
    ...actual,
    useWorkbench: Object.assign(
      () => ({}),
      { getState: () => ({ openFile, buffers: {} }), setState: vi.fn() }
    ),
  }
})

import { ApiError } from "@/lib/api"
import { FileExplorer } from "./file-explorer"
import { useExplorer } from "@/stores/explorer"

describe("empty-explorer welcome", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useExplorer.setState({
      workspaces: [],
      dirs: {},
      expanded: new Set(),
      selected: null,
      error: null,
    } as never)
    ensureDefaultWorkspace.mockResolvedValue({ id: "ws1", path: "/home/u/workspace", name: "workspace", missing: false })
    writeFile.mockResolvedValue({})
    listDir.mockResolvedValue([{ name: "untitled.runbook", type: "file", rel: "untitled.runbook" }])
    openFile.mockResolvedValue(undefined)
    browseDirs.mockResolvedValue({
      path: "/home/u",
      parent: "/home",
      home: "/home/u",
      dirs: [
        { name: "proj", path: "/home/u/proj" },
        { name: "data", path: "/home/u/data" },
      ],
      truncated: false,
      error: null,
    })
    addWorkspaceApi.mockResolvedValue({ id: "ws2", path: "/home/u/proj", name: "proj", missing: false })
    pickFolderApi.mockRejectedValue(new ApiError(501, { detail: "no native folder dialog" }))
    openExplorerApi.mockResolvedValue({ ok: true, path: "/home/u" })
  })

  it("renders the three startup actions when no workspace is open", async () => {
    const { container } = render(createElement(FileExplorer))
    await waitFor(() => {
      expect(container.textContent).toContain("Open project folder")
    })
    expect(container.textContent).toContain("New runbook")
    expect(container.textContent).toContain("New notebook")
  })

  it("new runbook ensures the default workspace, dedupes the name, and opens the file", async () => {
    const { container } = render(createElement(FileExplorer))
    await waitFor(() => {
      expect(container.textContent).toContain("New runbook")
    })
    const btn = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("New runbook")
    )!
    await act(async () => {
      fireEvent.click(btn)
    })
    await waitFor(() => {
      expect(writeFile).toHaveBeenCalled()
    }, { timeout: 2000 })
    expect(ensureDefaultWorkspace).toHaveBeenCalled()
    // untitled.runbook exists in the listing — the write must land on untitled-2
    expect(writeFile).toHaveBeenCalledWith("ws1", "untitled-2.runbook", "")
    await waitFor(() => {
      expect(openFile).toHaveBeenCalledWith("ws1", "untitled-2.runbook", { pinned: true })
    })
  })

  it("browser mode opens File Explorer helper + in-app picker", async () => {
    openExplorerApi.mockResolvedValue({ ok: true, path: "/home/u" })
    const { container } = render(createElement(FileExplorer))
    await waitFor(() => {
      expect(container.textContent).toContain("Open project folder")
    })
    const btn = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Open project folder")
    )!
    await act(async () => {
      fireEvent.click(btn)
    })
    await waitFor(() => {
      expect(browseDirs).toHaveBeenCalled()
      expect(openExplorerApi).toHaveBeenCalled()
      expect(pickFolderApi).not.toHaveBeenCalled()
    }, { timeout: 2000 })
  })

  it("electron pickFolder bridge registers without the in-app picker", async () => {
    const pickFolder = vi.fn().mockResolvedValue("/home/u/proj")
    ;(window as unknown as { sorceryDesktop: { pickFolder: typeof pickFolder } }).sorceryDesktop = {
      pickFolder,
    }
    try {
      const { container } = render(createElement(FileExplorer))
      await waitFor(() => {
        expect(container.textContent).toContain("Open project folder")
      })
      const btn = [...container.querySelectorAll("button")].find((b) =>
        b.textContent?.includes("Open project folder")
      )!
      await act(async () => {
        fireEvent.click(btn)
      })
      await waitFor(() => {
        expect(addWorkspaceApi).toHaveBeenCalled()
      }, { timeout: 2000 })
      expect(browseDirs).not.toHaveBeenCalled()
      expect(pickFolderApi).not.toHaveBeenCalled()
    } finally {
      delete (window as unknown as { sorceryDesktop?: unknown }).sorceryDesktop
    }
  })

  it("no native dialog → in-app picker opens, navigates, registers", async () => {
    pickFolderApi.mockRejectedValue(new ApiError(501, { detail: "no native folder dialog" }))
    const { container } = render(createElement(FileExplorer))
    await waitFor(() => {
      expect(container.textContent).toContain("Open project folder")
    })
    const btn = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Open project folder")
    )!
    await act(async () => {
      fireEvent.click(btn)
    })
    // the dialog lists what the backend browse returns
    await waitFor(() => {
      expect(browseDirs).toHaveBeenCalled()
      expect(document.body.textContent).toContain("proj")
    }, { timeout: 2000 })

    // double-click enters the folder — browse is re-asked at its path
    // exact folder-name match — "Open project folder" itself contains
    // "proj" as a substring; includes() picks the welcome button
    const row = [...document.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "proj"
    )!
    await act(async () => {
      fireEvent.doubleClick(row)
    })
    await waitFor(() => {
      expect(browseDirs).toHaveBeenCalledWith("/home/u/proj", false)
    })

    // confirm registers the CURRENT folder when nothing is selected
    const confirm = [...document.querySelectorAll("button")].find((b) =>
      b.textContent?.match(/open (this|selected) folder/)
    )!
    await act(async () => {
      fireEvent.click(confirm)
    })
    await waitFor(() => {
      expect(addWorkspaceApi).toHaveBeenCalled()
    })
  })
  it("with a workspace open, quick-create rows sit under the tree and target it", async () => {
    useExplorer.setState({
      workspaces: [{ id: "ws1", path: "/home/u/workspace", name: "workspace", missing: false }],
      dirs: { ws1: { "": [] } },
      expanded: new Set(),
      selected: null,
      error: null,
    } as never)
    const { container } = render(createElement(FileExplorer))
    // both rows visible even though the welcome panel is not
    await waitFor(() => {
      expect(container.textContent).toContain("New runbook")
    })
    expect(container.textContent).toContain("New notebook")
    expect(container.textContent).not.toContain("Get started")

    // no dedupe needed here — the listing is empty, untitled.runbook is free
    listDir.mockResolvedValue([])
    const btn = [...container.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "New runbook"
    )!
    await act(async () => {
      fireEvent.click(btn)
    })
    await waitFor(() => {
      expect(writeFile).toHaveBeenCalledWith("ws1", "untitled.runbook", "")
    }, { timeout: 2000 })
    // crucially: creation in an open workspace never touches the
    // default-reseed endpoint — the target IS the open workspace
    expect(ensureDefaultWorkspace).not.toHaveBeenCalled()
    await waitFor(() => {
      expect(openFile).toHaveBeenCalledWith("ws1", "untitled.runbook", { pinned: true })
    })
  })

})
