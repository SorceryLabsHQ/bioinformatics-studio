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
      hubStatus: vi.fn(),
      hubInstalled: vi.fn(),
      hubPackages: vi.fn(),
      hubPackage: vi.fn(),
      hubPackageSub: vi.fn(),
      hubInstall: vi.fn(),
      hubUninstall: vi.fn(),
      hubRepo: vi.fn(),
      hubRepoSub: vi.fn(),
      hubLogin: vi.fn(),
      hubLogout: vi.fn(),
    },
  }
})

import { api, ApiError } from "@/lib/api"
import { useHub } from "@/stores/hub"
import { BrowseTab, bustBrowseCache } from "./browse-tab"

const ONLINE = {
  configured: true,
  reachable: true,
  service: { name: "sorcery-hub" },
  signed_in: false,
  username: null,
}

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

function flush() {
  return act(async () => {})
}

beforeEach(() => {
  cleanup()
  vi.clearAllMocks()
  bustBrowseCache()
  useHub.setState({ status: ONLINE, installed: [], statusError: null })
})

describe("BrowseTab", () => {
  it("renders package cards", async () => {
    vi.mocked(api.hubPackages).mockResolvedValue({ packages: [PKG] })
    render(<BrowseTab onNeedAuth={() => {}} />)
    await act(async () => {
      await new Promise((r) => setTimeout(r, 300)) // debounce
    })
    expect(screen.getByText("Bio Tools")).toBeTruthy()
    expect(screen.getByText(/alice\/bio-tools/)).toBeTruthy()
  })

  it("shows the empty state", async () => {
    vi.mocked(api.hubPackages).mockResolvedValue({ packages: [] })
    render(<BrowseTab onNeedAuth={() => {}} />)
    await act(async () => {
      await new Promise((r) => setTimeout(r, 300))
    })
    expect(screen.getByText("No packages published yet")).toBeTruthy()
  })

  it("shows error + retry on failure", async () => {
    vi.mocked(api.hubPackages).mockRejectedValue(
      new ApiError(502, { detail: "sorcery hub unreachable" })
    )
    render(<BrowseTab onNeedAuth={() => {}} />)
    await act(async () => {
      await new Promise((r) => setTimeout(r, 300))
    })
    expect(screen.getByRole("alert")).toBeTruthy()
    fireEvent.click(screen.getByRole("button", { name: "Retry" }))
    expect(
      vi.mocked(api.hubPackages).mock.calls.length
    ).toBeGreaterThanOrEqual(2)
  })

  it("marks installed packs", async () => {
    vi.mocked(api.hubPackages).mockResolvedValue({ packages: [PKG] })
    useHub.setState({
      installed: [{ id: "alice/bio-tools", version: "1.0.0", node_count: 2, nodes: [] }],
    })
    render(<BrowseTab onNeedAuth={() => {}} />)
    await act(async () => {
      await new Promise((r) => setTimeout(r, 300))
    })
    expect(screen.getByText("Installed")).toBeTruthy()
  })

  it("shows the offline state before fetching", async () => {
    useHub.setState({ status: { ...ONLINE, reachable: false } })
    vi.mocked(api.hubStatus).mockResolvedValue({ ...ONLINE, reachable: false })
    render(<BrowseTab onNeedAuth={() => {}} />)
    await flush()
    expect(screen.getByText(/unreachable/)).toBeTruthy()
    expect(api.hubPackages).not.toHaveBeenCalled()
  })
})

describe("PackageDetail", () => {
  it("loads detail and installs", async () => {
    vi.mocked(api.hubPackages).mockResolvedValue({ packages: [PKG] })
    vi.mocked(api.hubPackage).mockResolvedValue({ ...PKG, validation: null })
    vi.mocked(api.hubPackageSub).mockResolvedValue({ readme: "# Hi" } as never)
    vi.mocked(api.hubInstall).mockResolvedValue({
      pack: "alice/bio-tools",
      version: "1.0.0",
      installed: 2,
      skipped: [],
      report: { ok: true, pack: "alice/bio-tools", total: 2, healthy: 2, nodes: [] },
    })
    vi.mocked(api.hubInstalled).mockResolvedValue({
      packs: [{ id: "alice/bio-tools", version: "1.0.0", node_count: 2, nodes: [] }],
    })
    render(<BrowseTab onNeedAuth={() => {}} />)
    await act(async () => {
      await new Promise((r) => setTimeout(r, 300))
    })
    fireEvent.click(screen.getByLabelText("Open Bio Tools"))
    await flush()
    expect(api.hubPackage).toHaveBeenCalledWith("alice/bio-tools")

    fireEvent.click(screen.getByRole("button", { name: /Install/ }))
    await flush()
    expect(api.hubInstall).toHaveBeenCalledWith("alice/bio-tools", "1.0.0")
    expect(api.hubInstalled).toHaveBeenCalled()
  })

  it("401 on install surfaces the auth dialog", async () => {
    const onNeedAuth = vi.fn()
    vi.mocked(api.hubPackages).mockResolvedValue({ packages: [PKG] })
    vi.mocked(api.hubPackage).mockResolvedValue({ ...PKG, validation: null })
    vi.mocked(api.hubPackageSub).mockResolvedValue({ nodes: [] } as never)
    vi.mocked(api.hubInstall).mockRejectedValue(
      new ApiError(401, { detail: "sign in to Sorcery Hub first" })
    )
    render(<BrowseTab onNeedAuth={onNeedAuth} />)
    await act(async () => {
      await new Promise((r) => setTimeout(r, 300))
    })
    fireEvent.click(screen.getByLabelText("Open Bio Tools"))
    await flush()
    fireEvent.click(screen.getByRole("button", { name: /Install/ }))
    await flush()
    expect(onNeedAuth).toHaveBeenCalled()
  })
})
