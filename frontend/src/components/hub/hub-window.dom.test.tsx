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
      hubPackageIcon: vi.fn(),
      hubInstall: vi.fn(),
      hubUninstall: vi.fn(),
      hubRepo: vi.fn(),
      hubRepoSub: vi.fn(),
      hubMe: vi.fn(),
      hubLogin: vi.fn(),
      hubLogout: vi.fn(),
      hubRegister: vi.fn(),
      hubLocalPackages: vi.fn(),
      hubLocalUninstall: vi.fn(),
    },
  }
})

/* monaco can't mount in happy-dom — the local detail's ScriptEditor
 * only needs the create/setTheme surface mocked */
vi.mock("@/lib/monaco-setup", () => ({
  monaco: {
    editor: {
      createModel: (value: string) => ({
        getValue: () => value,
        setValue: (v: string) => void (value = v),
        dispose: () => {},
      }),
      create: () => ({
        getValue: () => "",
        setValue: () => {},
        updateOptions: () => {},
        onDidChangeModelContent: () => ({ dispose: () => {} }),
        dispose: () => {},
      }),
      setTheme: () => {},
    },
  },
  languageFor: () => "shell",
  defineSorceryTheme: () => {},
  sorceryThemeName: () => "vs",
}))

import { api } from "@/lib/api"
import { useHub } from "@/stores/hub"
import { useAuth } from "@/stores/auth"
import { HubWindow } from "./hub-window"

const ONLINE = {
  configured: true,
  reachable: true,
  service: { name: "sorcery-hub" },
  signed_in: false,
  username: null,
}

function flush() {
  return act(async () => {})
}

beforeEach(() => {
  cleanup()
  vi.clearAllMocks()
  useHub.setState({ status: null, installed: [], statusError: null })
  useAuth.setState({
    status: "authed",
    user: {
      id: "u1",
      username: "alice",
      is_admin: false,
      session_id: "s1",
      firebase_uid: null,
    },
  })
  window.history.replaceState(null, "", "/")
  vi.mocked(api.hubStatus).mockResolvedValue(ONLINE)
  vi.mocked(api.hubInstalled).mockResolvedValue({ packs: [] })
  vi.mocked(api.hubPackages).mockResolvedValue({ packages: [] })
  vi.mocked(api.hubLocalPackages).mockResolvedValue({ packages: [] })
})

describe("HubWindow", () => {
  it("renders the three tabs", async () => {
    render(<HubWindow />)
    await flush()
    const tabs = screen.getAllByRole("tab")
    expect(tabs.map((t) => t.textContent)).toEqual([
      "Browse",
      "Installed",
      "My Packages",
      "Generate",
    ])
  })

  it("sets the window title", async () => {
    render(<HubWindow />)
    await flush()
    expect(document.title).toBe("Sorcery Hub")
  })

  it("shows the Studio user in the header", async () => {
    render(<HubWindow />)
    await flush()
    expect(screen.getByText("alice")).toBeTruthy()
  })

  it("shows the offline banner when the registry is down", async () => {
    vi.mocked(api.hubStatus).mockResolvedValue({ ...ONLINE, reachable: false })
    render(<HubWindow />)
    await flush()
    expect(screen.getByText(/isn't reachable/)).toBeTruthy()
  })

  it("switches between tabs", async () => {
    render(<HubWindow />)
    await flush()
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Installed" }))
    await flush()
    expect(
      screen.getByRole("tab", { name: "Installed" }).getAttribute("aria-selected")
    ).toBe("true")
    expect(screen.getByText("Nothing installed")).toBeTruthy()
  })

  it("My Packages shows drafts signed-out, gates the cloud section", async () => {
    render(<HubWindow />)
    await flush()
    fireEvent.mouseDown(screen.getByRole("tab", { name: "My Packages" }))
    await flush()
    // local drafts work with no sign-in; sign-in is still discoverable
    expect(
      screen.getAllByRole("button", { name: "Sign in" }).length
    ).toBeGreaterThan(0)
    expect(
      screen.getByText(/sign in to see your published packages/i)
    ).toBeTruthy()
  })

  it("has no hub sign-in button in the header", async () => {
    render(<HubWindow />)
    await flush()
    expect(
      screen.queryByRole("button", { name: "Sign in" })
    ).toBeNull()
  })

  it("?pack= opens the pack detail directly (sorcery://install deep link)", async () => {
    // the shell opens ?hub-window=1&pack=<owner/name> for
    // sorcery://install?pkg=… — browse lands on the detail, not the list
    window.history.replaceState(
      null,
      "",
      "/?hub-window=1&pack=rudra%2Fadmet",
    )
    vi.mocked(api.hubPackage).mockResolvedValue({
      owner: "rudra",
      name: "admet",
      id: "rudra/admet",
      display_name: "ADMET Pack",
      description: "pharmacokinetics",
      license: "MIT",
      tags: [],
      type: "nodepack",
      visibility: "public",
      latest_version: "1.0.0",
      node_count: 0,
      versions: [],
      validation: null,
    } as never)
    vi.mocked(api.hubPackageIcon).mockResolvedValue(null)
    vi.mocked(api.hubPackageSub).mockResolvedValue({} as never)

    render(<HubWindow />)
    await flush()

    expect(api.hubPackage).toHaveBeenCalledWith("rudra/admet")
    expect(screen.getByText("ADMET Pack")).toBeTruthy()
    expect(
      screen.getByRole("button", { name: "Back to packages" }),
    ).toBeTruthy()
  })
})
