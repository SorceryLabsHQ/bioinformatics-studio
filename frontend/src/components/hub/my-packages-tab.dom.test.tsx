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
      hubRepo: vi.fn(),
      hubRepoSub: vi.fn(),
      hubMe: vi.fn(),
      hubLogin: vi.fn(),
      hubPackage: vi.fn(),
      hubPackageSub: vi.fn(),
      hubPackageIcon: vi.fn(),
      hubLocalPackages: vi.fn(),
      hubLocalCreate: vi.fn(),
      hubLocalPackage: vi.fn(),
      hubLocalPatch: vi.fn(),
      hubLocalDelete: vi.fn(),
      hubLocalText: vi.fn(),
      hubLocalSaveNode: vi.fn(),
      hubLocalDeleteNode: vi.fn(),
      hubLocalInstall: vi.fn(),
      hubLocalUninstall: vi.fn(),
      hubLocalPublish: vi.fn(),
    },
  }
})

/* monaco can't mount in happy-dom — ScriptEditor only needs the
 * create/setTheme surface mocked so the real bundle never loads */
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
import { MyPackagesTab } from "./my-packages-tab"

const SIGNED_IN = {
  configured: true,
  reachable: true,
  service: { name: "sorcery-hub" },
  signed_in: true,
  username: "alice",
}

function flush() {
  return act(async () => {})
}

beforeEach(() => {
  cleanup()
  vi.clearAllMocks()
  useHub.setState({ status: SIGNED_IN, installed: [], statusError: null })
  vi.mocked(api.hubPackageIcon).mockResolvedValue(null)
  vi.mocked(api.hubLocalPackages).mockResolvedValue({ packages: [] })
  vi.mocked(api.hubPackageSub).mockResolvedValue({
    readme: "",
    nodes: [],
    versions: [],
    commits: [],
    tree: [],
  } as never)
})

describe("MyPackagesTab", () => {
  it("gates cloud section on sign-in, local drafts still work", async () => {
    useHub.setState({
      status: { ...SIGNED_IN, signed_in: false, username: null },
    })
    vi.mocked(api.hubLocalPackages).mockResolvedValue({
      packages: [
        {
          id: "draft-tools",
          name: "draft-tools",
          display_name: "Draft Tools",
          description: "",
          author: "",
          license: "",
          tags: [],
          visibility: "public",
          node_count: 0,
          published_id: null,
          latest_version: null,
          created_at: null,
          updated_at: null,
        },
      ],
    })
    const onNeedAuth = vi.fn()
    render(<MyPackagesTab onNeedAuth={onNeedAuth} />)
    await flush()
    // signed out → drafts render in the same grid as Browse, create
    // works, and a dashed card gates the published side
    expect(screen.getByText("Draft Tools")).toBeTruthy()
    expect(
      screen.getByText(/Sign in to see your published packages/)
    ).toBeTruthy()
    expect(
      screen.getAllByRole("button", { name: /New package/ }).length
    ).toBeGreaterThan(0)
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }))
    expect(onNeedAuth).toHaveBeenCalled()
    expect(api.hubPackages).not.toHaveBeenCalled()
    expect(api.hubLocalPackages).toHaveBeenCalled()
  })

  it("lists owned packages", async () => {
    vi.mocked(api.hubPackages).mockResolvedValue({
      packages: [
        {
          owner: "alice",
          name: "bio-tools",
          id: "alice/bio-tools",
          display_name: "Bio Tools",
          description: "",
          license: "",
          tags: [],
          type: "nodepack",
          visibility: "public",
          latest_version: "1.0.0",
        },
      ],
    })
    render(<MyPackagesTab onNeedAuth={() => {}} />)
    await flush()
    expect(api.hubPackages).toHaveBeenCalledWith(
      expect.objectContaining({ owner: "alice" })
    )
    expect(screen.getByText("Bio Tools")).toBeTruthy()
    expect(screen.getByText("v1.0.0")).toBeTruthy()
  })

  it("empty state offers create", async () => {
    vi.mocked(api.hubPackages).mockResolvedValue({ packages: [] })
    render(<MyPackagesTab onNeedAuth={() => {}} />)
    await flush()
    expect(screen.getByText(/Nothing here yet/)).toBeTruthy()
    expect(
      screen.getAllByRole("button", { name: /New package/ }).length
    ).toBeGreaterThan(0)
  })

  it("creates a local draft — no hub repo call", async () => {
    vi.mocked(api.hubPackages).mockResolvedValue({ packages: [] })
    vi.mocked(api.hubLocalCreate).mockResolvedValue({
      id: "my-pack",
      name: "my-pack",
    } as never)
    render(<MyPackagesTab onNeedAuth={() => {}} />)
    await flush()
    fireEvent.click(screen.getAllByRole("button", { name: /New package/ })[0])
    await flush()
    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "My Pack" },
    })
    fireEvent.click(screen.getByRole("button", { name: "Create package" }))
    await flush()
    expect(api.hubLocalCreate).toHaveBeenCalledWith(
      expect.objectContaining({ name: "my-pack" })
    )
    expect(api.hubRepo).not.toHaveBeenCalled()
  })

  it("publishes a version", async () => {
    const pkg = {
      owner: "alice",
      name: "bio-tools",
      id: "alice/bio-tools",
      display_name: "Bio Tools",
      description: "",
      license: "",
      tags: [],
      type: "nodepack",
      visibility: "public" as const,
      latest_version: "1.0.0",
    }
    vi.mocked(api.hubPackages).mockResolvedValue({ packages: [pkg] })
    vi.mocked(api.hubPackage).mockResolvedValue({
      ...pkg,
      versions: [],
      node_count: 0,
    })
    vi.mocked(api.hubRepoSub).mockResolvedValue({ published: "1.1.0" })
    render(<MyPackagesTab onNeedAuth={() => {}} />)
    await flush()
    // open the package detail — Publish lives in the header actions
    fireEvent.click(screen.getByRole("button", { name: /Open Bio Tools/ }))
    await flush()
    fireEvent.click(screen.getByRole("button", { name: /Publish/ }))
    await flush()
    fireEvent.change(screen.getByLabelText(/Version/), {
      target: { value: "1.1.0" },
    })
    fireEvent.click(screen.getByRole("button", { name: "Publish" }))
    await flush()
    expect(api.hubRepoSub).toHaveBeenCalledWith(
      "alice/bio-tools",
      "publish",
      "POST",
      { version: "1.1.0", changelog: "" }
    )
  })

  it("opens a local draft and gates publish on sign-in", async () => {
    const draft = {
      id: "draft-tools",
      name: "draft-tools",
      display_name: "Draft Tools",
      description: "work in progress",
      author: "",
      license: "MIT",
      tags: ["draft"],
      visibility: "public" as const,
      node_count: 1,
      published_id: null,
      latest_version: null,
      created_at: null,
      updated_at: null,
    }
    useHub.setState({
      status: { ...SIGNED_IN, signed_in: false, username: null },
    })
    vi.mocked(api.hubLocalPackages).mockResolvedValue({ packages: [draft] })
    vi.mocked(api.hubLocalPackage).mockResolvedValue({
      package: {
        ...draft,
        readme: "# hi",
        install_sh: "",
        nodes: [
          {
            node_id: "shout",
            function_name: "shout",
            title: "Shout",
            language: "python",
            source_code: "def shout(v):\n    return {'x': v}",
          },
        ],
        validation: { ok: true, total: 1, healthy: 1 },
      },
    })
    const onNeedAuth = vi.fn()
    render(<MyPackagesTab onNeedAuth={onNeedAuth} />)
    await flush()
    // draft card shows in the local section even signed out
    fireEvent.click(screen.getByRole("button", { name: "Open Draft Tools" }))
    await flush()
    // detail renders — install works without sign-in, publish asks for it
    expect(screen.getByText("Draft Tools")).toBeTruthy()
    fireEvent.click(
      screen.getByRole("button", { name: /Sign in to publish/ })
    )
    expect(onNeedAuth).toHaveBeenCalled()
  })

  it("toggles visibility", async () => {
    const pkg = {
      owner: "alice",
      name: "bio-tools",
      id: "alice/bio-tools",
      display_name: "Bio Tools",
      description: "",
      license: "",
      tags: [],
      type: "nodepack",
      visibility: "public" as const,
      latest_version: null,
    }
    vi.mocked(api.hubPackages).mockResolvedValue({ packages: [pkg] })
    vi.mocked(api.hubRepo).mockResolvedValue({ ok: true })
    render(<MyPackagesTab onNeedAuth={() => {}} />)
    await flush()
    fireEvent.click(
      screen.getByRole("button", { name: "Toggle visibility of bio-tools" })
    )
    await flush()
    expect(api.hubRepoSub).toHaveBeenCalledWith(
      "alice/bio-tools",
      "visibility",
      "PATCH",
      { visibility: "private" }
    )
  })
})
