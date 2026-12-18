/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
/* Deep-link import — the shell lands the renderer on /?import=<url>
 * (sorcery://import?url=… from the hub's "Open in Studio"). These tests
 * pin the whole client half: fetch the runbook, write it under
 * imports/ in the first workspace, open a canvas tab, strip the
 * param. */

import { beforeEach, describe, expect, it, vi } from "vitest"

const api = vi.hoisted(() => ({
  workspaces: vi.fn(),
  mkdir: vi.fn(),
  writeFile: vi.fn(),
}))
vi.mock("@/lib/api", () => ({ api }))

const openFile = vi.hoisted(() => vi.fn())
vi.mock("@/lib/workbench", () => ({
  useWorkbench: { getState: () => ({ openFile }) },
}))

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))
vi.mock("sonner", () => ({ toast }))

import { handleImportParam } from "./deep-link"

const RUNBOOK_URL = "https://labs.example.com/api/hub/runbook/hello-world"
const DOC = { name: "hello world", nodes: [], edges: [] }

function setSearch(search: string) {
  window.history.replaceState(null, "", search)
}

function stubFetch(body: unknown = DOC, ok = true, status = 200) {
  const fetchMock = vi.fn(async () => ({
    ok,
    status,
    json: async () => body,
  }))
  vi.stubGlobal("fetch", fetchMock)
  return fetchMock
}

beforeEach(() => {
  vi.clearAllMocks()
  setSearch("/")
  api.workspaces.mockResolvedValue([{ id: "ws1", missing: false }])
  api.mkdir.mockResolvedValue({})
  api.writeFile.mockResolvedValue({})
})

describe("handleImportParam", () => {
  it("fetches the runbook, writes imports/<name>.runbook, opens a tab", async () => {
    const fetchMock = stubFetch()
    setSearch(`/?import=${encodeURIComponent(RUNBOOK_URL)}`)

    await handleImportParam()

    expect(fetchMock).toHaveBeenCalledWith(RUNBOOK_URL)
    expect(api.mkdir).toHaveBeenCalledWith("ws1", "imports")
    expect(api.writeFile).toHaveBeenCalledWith(
      "ws1",
      "imports/hello_world.runbook",
      JSON.stringify(DOC, null, 2),
    )
    expect(openFile).toHaveBeenCalledWith("ws1", "imports/hello_world.runbook", {
      pinned: true,
    })
    expect(toast.success).toHaveBeenCalledWith("Imported hello_world.runbook")
    // the param is stripped so a reload does not re-import
    expect(window.location.search).not.toContain("import=")
  })

  it("does nothing without an import param", async () => {
    const fetchMock = stubFetch()
    await handleImportParam()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(api.writeFile).not.toHaveBeenCalled()
  })

  it("rejects non-http(s) targets before fetching", async () => {
    const fetchMock = stubFetch()
    setSearch(`/?import=${encodeURIComponent("file:///etc/passwd")}`)
    await handleImportParam()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(api.writeFile).not.toHaveBeenCalled()
  })

  it("skips missing workspace folders when picking the target", async () => {
    stubFetch()
    api.workspaces.mockResolvedValue([
      { id: "gone", missing: true },
      { id: "ws2", missing: false },
    ])
    setSearch(`/?import=${encodeURIComponent(RUNBOOK_URL)}`)

    await handleImportParam()

    expect(api.mkdir).toHaveBeenCalledWith("ws2", "imports")
    expect(openFile).toHaveBeenCalledWith(
      "ws2",
      expect.stringMatching(/^imports\//),
      { pinned: true },
    )
  })

  it("reports an error toast when there is no workspace folder", async () => {
    api.workspaces.mockResolvedValue([])
    setSearch(`/?import=${encodeURIComponent(RUNBOOK_URL)}`)

    await handleImportParam()

    expect(api.writeFile).not.toHaveBeenCalled()
    expect(openFile).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledWith(
      expect.stringContaining("no workspace folder"),
    )
    expect(window.location.search).not.toContain("import=")
  })

  it("reports an error toast when the fetch fails", async () => {
    stubFetch({ error: "not found" }, false, 404)
    setSearch(`/?import=${encodeURIComponent(RUNBOOK_URL)}`)

    await handleImportParam()

    expect(api.writeFile).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledWith(
      expect.stringContaining("HTTP 404"),
    )
  })
})
