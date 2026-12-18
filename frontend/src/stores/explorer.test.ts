/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Explorer store — reducer and action tests with a mocked API layer.
   The store is the foundation: if these invariants hold, the UI is
   just a projection of them. */

import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/lib/ws", () => ({ subscribeWs: vi.fn(() => () => {}) }))

const api = vi.hoisted(() => ({
  workspaces: vi.fn(),
  addWorkspace: vi.fn(),
  removeWorkspace: vi.fn(),
  listDir: vi.fn(),
  tree: vi.fn(),
  readFile: vi.fn(),
  writeFile: vi.fn(),
  mkdir: vi.fn(),
  deletePath: vi.fn(),
  movePath: vi.fn(),
  copyPath: vi.fn(),
}))
vi.mock("@/lib/api", () => ({ api }))

import { useExplorer, parentDir, joinRel, baseName, type ExplorerNode } from "./explorer"
import type { WorkspaceFolder } from "@/lib/api"

const stat = (name: string, path: string, type: "file" | "directory" = "file"): ExplorerNode => ({
  name,
  path,
  type,
  size: 0,
  mtime: 0,
  etag: "e",
  rel: name,
})

const wsFolder = (id: string, path: string): WorkspaceFolder => ({
  id,
  path,
  name: id,
  missing: false,
})

const S = () => useExplorer.getState()

beforeEach(() => {
  vi.clearAllMocks()
  useExplorer.setState({
    workspaces: [],
    dirs: {},
    expanded: new Set(),
    selected: null,
    selection: new Set(),
    anchor: null,
    clipboard: null,
    creating: null,
    renaming: null,
    error: null,
  })
})

describe("path helpers", () => {
  it("splits parent/base/join correctly", () => {
    expect(parentDir("a/b/c.txt")).toBe("a/b")
    expect(parentDir("c.txt")).toBe("")
    expect(baseName("a/b.txt")).toBe("b.txt")
    expect(joinRel("", "x")).toBe("x")
    expect(joinRel("a/b", "x")).toBe("a/b/x")
  })
})

describe("init + workspace lifecycle", () => {
  it("loads workspaces and root listings", async () => {
    api.workspaces.mockResolvedValue([wsFolder("w1", "/p")])
    api.listDir.mockResolvedValue([stat("a.txt", "/p/a.txt")])

    await S().init()

    expect(S().workspaces).toHaveLength(1)
    expect(S().dirs.w1[""]).toHaveLength(1)
    expect(api.listDir).toHaveBeenCalledWith("w1", "")
  })

  it("addWorkspace registers + fetches root", async () => {
    api.addWorkspace.mockResolvedValue(wsFolder("w2", "/q"))
    api.listDir.mockResolvedValue([])
    await S().addWorkspace("/q")
    expect(S().workspaces[0].id).toBe("w2")
    expect("w2" in S().dirs)
  })

  it("removeWorkspace drops dirs, expansion, and selection", async () => {
    useExplorer.setState({
      workspaces: [wsFolder("w1", "/p")],
      dirs: { w1: { "": [stat("a", "/p/a")] } },
      expanded: new Set(["w1 "]),
      selected: { ws: "w1", path: "a" },
    })
    api.removeWorkspace.mockResolvedValue({})
    await S().removeWorkspace("w1")
    expect(S().workspaces).toHaveLength(0)
    expect(S().dirs.w1).toBeUndefined()
    expect(S().expanded.size).toBe(0)
    expect(S().selected).toBeNull()
  })
})

describe("multi-select — shift range + cmd toggle", () => {
  const tree = () =>
    useExplorer.setState({
      dirs: {
        w1: {
          "": [
            stat("a", "/p/a"),
            stat("d", "/p/d", "directory"),
            stat("z", "/p/z"),
          ],
          d: [
            { ...stat("x", "/p/d/x"), rel: "d/x" },
            { ...stat("y", "/p/d/y"), rel: "d/y" },
          ],
        },
      },
      expanded: new Set(["w1 d"]),
    })

  it("plain click selects just the row and sets the anchor", () => {
    tree()
    S().select("w1", "a")
    expect(S().selected).toEqual({ ws: "w1", path: "a" })
    expect(S().anchor).toEqual({ ws: "w1", path: "a" })
    expect([...S().selection]).toEqual(["w1 a"])
  })

  it("shift+click selects the visible range anchor→target", () => {
    tree()
    S().select("w1", "a")
    S().select("w1", "d/y", { shift: true })
    // a, d, d/x, d/y — 'z' is past the range
    expect(S().selection).toEqual(
      new Set(["w1 a", "w1 d", "w1 d/x", "w1 d/y"])
    )
  })

  it("shift+click backwards selects the same range", () => {
    tree()
    S().select("w1", "z")
    S().select("w1", "a", { shift: true })
    expect(S().selection).toEqual(
      new Set(["w1 a", "w1 d", "w1 d/x", "w1 d/y", "w1 z"])
    )
  })

  it("rows inside collapsed dirs can't join a range", () => {
    tree()
    useExplorer.setState({ expanded: new Set() })
    S().select("w1", "a")
    S().select("w1", "z", { shift: true })
    expect(S().selection).toEqual(new Set(["w1 a", "w1 d", "w1 z"]))
  })

  it("meta+click toggles one row without touching the rest", () => {
    tree()
    S().select("w1", "a")
    S().select("w1", "z", { meta: true })
    expect(S().selection).toEqual(new Set(["w1 a", "w1 z"]))
    S().select("w1", "a", { meta: true })
    expect(S().selection).toEqual(new Set(["w1 z"]))
  })

  it("removeMany deletes every path and drops the selection", async () => {
    tree()
    useExplorer.setState({
      selected: { ws: "w1", path: "a" },
      selection: new Set(["w1 a", "w1 z"]),
    })
    api.deletePath.mockResolvedValue({})
    api.listDir.mockResolvedValue([])
    await S().removeMany("w1", ["a", "z"])
    expect(api.deletePath).toHaveBeenCalledWith("w1", "a", false)
    expect(api.deletePath).toHaveBeenCalledWith("w1", "z", false)
    expect(S().selection.size).toBe(0)
    expect(S().selected).toBeNull()
  })
})

describe("expand / lazy load", () => {
  it("fetches children on first expand only", async () => {
    api.listDir.mockResolvedValue([stat("k", "/p/sub/k")])
    await S().toggleExpand("w1", "sub")
    expect(api.listDir).toHaveBeenCalledTimes(1)
    await S().toggleExpand("w1", "sub") // collapse
    await S().toggleExpand("w1", "sub") // re-expand — cached
    expect(api.listDir).toHaveBeenCalledTimes(1)
  })
})

describe("onFsEvent — watcher events drive the tree", () => {
  it("added file refetches the loaded parent dir", async () => {
    useExplorer.setState({
      dirs: { w1: { "": [stat("old", "/p/old")] } },
    })
    api.listDir.mockResolvedValue([stat("old", "/p/old"), stat("new", "/p/new")])
    S().onFsEvent("w1", [{ type: "added", path: "new" }])
    await vi.waitFor(() => {
      expect(S().dirs.w1[""].map((c) => c.name)).toEqual(["old", "new"])
    })
  })

  it("deleted dir purges its subtree from cache and expansion", async () => {
    useExplorer.setState({
      dirs: {
        w1: {
          "": [stat("d", "/p/d", "directory")],
          d: [stat("in", "/p/d/in")],
          "d/sub": [stat("deep", "/p/d/sub/deep")],
        },
      },
      expanded: new Set(["w1 d", "w1 d/sub"]),
    })
    api.listDir.mockResolvedValue([])
    S().onFsEvent("w1", [{ type: "deleted", path: "d" }])
    await vi.waitFor(() => expect(S().dirs.w1["d"]).toBeUndefined())
    expect(S().dirs.w1["d/sub"]).toBeUndefined()
    expect(S().expanded.has("w1 d")).toBe(false)
    expect(S().expanded.has("w1 d/sub")).toBe(false)
  })

  it("events for unloaded dirs cost zero fetches", async () => {
    useExplorer.setState({ dirs: { w1: {} } })
    S().onFsEvent("w1", [{ type: "added", path: "deep/nested/x" }])
    await new Promise((r) => setTimeout(r, 10))
    expect(api.listDir).not.toHaveBeenCalled()
  })
})

describe("creationTarget — toolbar New File/Folder lands at the selection", () => {
  const tree = () =>
    useExplorer.setState({
      dirs: {
        w1: {
          "": [stat("d", "/p/d", "directory"), stat("f.txt", "/p/f.txt")],
          d: [{ ...stat("sub", "/p/d/sub", "directory"), rel: "d/sub" }],
        },
        w2: { "": [stat("other", "/q/other", "directory")] },
      },
    })

  it("no selection → root of the fallback workspace", () => {
    tree()
    useExplorer.setState({ selected: null })
    expect(S().creationTarget("w1")).toEqual({ ws: "w1", dir: "" })
  })

  it("a selected dir receives the new node inside it", () => {
    tree()
    useExplorer.setState({ selected: { ws: "w1", path: "d" } })
    expect(S().creationTarget("w1")).toEqual({ ws: "w1", dir: "d" })
  })

  it("a selected file targets its parent dir", () => {
    tree()
    useExplorer.setState({ selected: { ws: "w1", path: "f.txt" } })
    expect(S().creationTarget("w1")).toEqual({ ws: "w1", dir: "" })
  })

  it("a collapsed dir (children never loaded) is still a dir", () => {
    tree()
    useExplorer.setState({ selected: { ws: "w1", path: "d/sub" } })
    // d/sub isn't in the parent's listing fixture? it is — dirs.w1.d
    expect(S().creationTarget("w1")).toEqual({ ws: "w1", dir: "d/sub" })
    // and a dir absent from ANY listing but present as a loaded key
    useExplorer.setState({ selected: { ws: "w2", path: "other" } })
    expect(S().creationTarget("w1")).toEqual({ ws: "w2", dir: "other" })
  })
})

describe("create / rename / delete / clipboard", () => {
  it("commitCreate writes file and selects it", async () => {
    api.writeFile.mockResolvedValue(stat("n.txt", "/p/n.txt"))
    api.listDir.mockResolvedValue([stat("n.txt", "/p/n.txt")])
    S().startCreate("w1", "", "file")
    await S().commitCreate("n.txt")
    expect(api.writeFile).toHaveBeenCalledWith("w1", "n.txt", "")
    expect(S().selected).toEqual({ ws: "w1", path: "n.txt" })
  })

  it("commitCreate dir calls mkdir", async () => {
    api.mkdir.mockResolvedValue(stat("d", "/p/d", "directory"))
    api.listDir.mockResolvedValue([])
    S().startCreate("w1", "", "dir")
    await S().commitCreate("d")
    expect(api.mkdir).toHaveBeenCalledWith("w1", "d")
  })

  it("commitRename moves within the same dir", async () => {
    api.movePath.mockResolvedValue(stat("b.txt", "/p/a/b.txt"))
    api.listDir.mockResolvedValue([])
    S().startRename("w1", "a/a.txt")
    await S().commitRename("b.txt")
    expect(api.movePath).toHaveBeenCalledWith("w1", "a/a.txt", "a/b.txt")
    expect(S().selected).toEqual({ ws: "w1", path: "a/b.txt" })
  })

  it("remove deletes recursively for populated dirs and clears selection", async () => {
    useExplorer.setState({
      dirs: { w1: { d: [stat("x", "/p/d/x")] } },
      selected: { ws: "w1", path: "d" },
    })
    api.deletePath.mockResolvedValue({})
    api.listDir.mockResolvedValue([])
    await S().remove("w1", "d")
    expect(api.deletePath).toHaveBeenCalledWith("w1", "d", true)
    expect(S().selected).toBeNull()
  })

  it("cut+paste moves, copy+paste copies", async () => {
    api.movePath.mockResolvedValue(stat("f", "/q/f"))
    api.copyPath.mockResolvedValue(stat("g", "/q/g"))
    api.listDir.mockResolvedValue([])

    S().copy("w1", "src/f", true)
    await S().paste("w1", "dst")
    expect(api.movePath).toHaveBeenCalledWith("w1", "src/f", "dst/f")
    expect(S().clipboard).toBeNull()

    S().copy("w1", "src/g", false)
    await S().paste("w1", "dst")
    expect(api.copyPath).toHaveBeenCalledWith("w1", "src/g", "dst/g")
    expect(S().clipboard).not.toBeNull() // copy keeps the clipboard
  })

  it("paste into another workspace is refused — no silent misplace", async () => {
    S().copy("w1", "src/f", true)
    await S().paste("w2", "dst")
    expect(api.movePath).not.toHaveBeenCalled()
    expect(api.copyPath).not.toHaveBeenCalled()
    expect(S().error).toMatch(/within one workspace/)
    expect(S().clipboard).not.toBeNull() // clipboard kept — user can paste back home
  })

  it("a failed mutation surfaces in `error` and the next success clears it", async () => {
    api.deletePath.mockRejectedValue(new Error("directory not empty"))
    useExplorer.setState({
      dirs: { w1: { "": [stat("f.txt", "/p/f.txt")] } },
    })
    await S().remove("w1", "f.txt")
    expect(S().error).toMatch(/directory not empty/)

    api.deletePath.mockResolvedValue({})
    api.listDir.mockResolvedValue([])
    await S().remove("w1", "f.txt")
    expect(S().error).toBeNull()
  })

  it("remove deletes a collapsed non-empty dir recursively", async () => {
    // the dir was never expanded — children unknown; dir-ness must
    // come from the parent's listing, not the dir cache
    useExplorer.setState({
      dirs: { w1: { "": [stat("d", "/p/d", "directory")] } },
    })
    api.deletePath.mockResolvedValue({})
    api.listDir.mockResolvedValue([])
    await S().remove("w1", "d")
    expect(api.deletePath).toHaveBeenCalledWith("w1", "d", true)
  })

  it("moveInto guards self/descendant/same-dir and moves otherwise", async () => {
    useExplorer.setState({
      dirs: {
        w1: {
          "": [stat("d", "/p/d", "directory"), stat("f", "/p/f")],
          dst: [],
        },
      },
    })
    // same dir — silent no-op
    await S().moveInto("w1", "f", "")
    expect(api.movePath).not.toHaveBeenCalled()
    // into itself / descendant — refused with an error
    await S().moveInto("w1", "d", "d")
    await S().moveInto("w1", "d", "d/sub")
    expect(api.movePath).not.toHaveBeenCalled()
    expect(S().error).toMatch(/into itself/)
    // real move
    api.movePath.mockResolvedValue(stat("f", "/p/dst/f"))
    api.listDir.mockResolvedValue([])
    await S().moveInto("w1", "f", "dst")
    expect(api.movePath).toHaveBeenCalledWith("w1", "f", "dst/f")
    expect(S().selected).toEqual({ ws: "w1", path: "dst/f" })
    expect(S().error).toBeNull()
  })
})
