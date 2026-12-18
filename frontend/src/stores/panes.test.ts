/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Docking store — the split-tree invariants the UI projects:
 * splits nest/collapse correctly, drops land tabs, and closing a
 * pane's last tab prunes it and collapses its parent split. */

import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/lib/api", () => ({ api: { setSetting: vi.fn(() => Promise.resolve()) } }))

import { usePanes, type PaneNode, type PaneTab } from "./panes"

const file = (id: string): PaneTab => ({ id, kind: "file", title: id })
const term = (id: string): PaneTab => ({ id, kind: "terminal", title: id })

function leafPane(node: PaneNode | null): string | null {
  return node?.t === "leaf" ? node.pane : null
}

function leafCount(node: PaneNode | null): number {
  if (!node) return 0
  if (node.t === "leaf") return 1
  return leafCount(node.children[0]) + leafCount(node.children[1])
}

const drag = (area: "editor" | "bottom", paneId: string, tab: PaneTab) => {
  const s = usePanes.getState()
  s.beginDrag(area, paneId, tab)
  return s
}

beforeEach(() => {
  usePanes.setState({
    hydrated: true,
    areas: { editor: null, bottom: null },
    panes: {},
    focused: { editor: null, bottom: null },
    drag: null,
  })
})

describe("openTab", () => {
  it("creates the first pane in an empty area", () => {
    usePanes.getState().openTab("editor", file("a.ts"))
    const s = usePanes.getState()
    const p = leafPane(s.areas.editor)!
    expect(s.panes[p].tabs).toHaveLength(1)
    expect(s.focused.editor).toBe(p)
  })

  it("dedupes: reopening an open tab activates its pane", () => {
    const s = usePanes.getState()
    s.openTab("editor", file("a.ts"))
    s.openTab("editor", file("b.ts"))
    const p = leafPane(usePanes.getState().areas.editor)!
    s.openTab("editor", file("a.ts"))
    expect(usePanes.getState().panes[p].tabs).toHaveLength(2)
    expect(usePanes.getState().panes[p].active).toBe("a.ts")
  })
})

describe("dropTab splits", () => {
  it("edge drop turns the leaf into a split with the tab in a new pane", () => {
    const s = usePanes.getState()
    s.openTab("editor", file("a.ts"))
    s.openTab("editor", file("b.ts"))
    const src = leafPane(usePanes.getState().areas.editor)!

    drag("editor", src, file("b.ts"))
    usePanes.getState().dropTab("editor", src, "right")

    const root = usePanes.getState().areas.editor!
    expect(root.t).toBe("split")
    expect(root.t === "split" && root.dir).toBe("row")
    // old leaf stays left, new pane lands right
    expect(root.t === "split" && leafPane(root.children[0])).toBe(src)
    const np = root.t === "split" && leafPane(root.children[1])
    expect(usePanes.getState().panes[np as string].tabs[0].id).toBe("b.ts")
  })

  it("up/down drops produce column splits with correct child order", () => {
    const s = usePanes.getState()
    s.openTab("editor", file("a.ts"))
    s.openTab("editor", file("b.ts"))
    const src = leafPane(usePanes.getState().areas.editor)!

    drag("editor", src, file("b.ts"))
    usePanes.getState().dropTab("editor", src, "up")

    const root = usePanes.getState().areas.editor!
    expect(root.t === "split" && root.dir).toBe("col")
    // 'up' puts the new pane first
    const np = root.t === "split" && leafPane(root.children[0])
    expect(usePanes.getState().panes[np as string].tabs[0].id).toBe("b.ts")
  })

  it("center drop merges into the target pane", () => {
    const s = usePanes.getState()
    s.openTab("editor", file("a.ts"))
    s.openTab("bottom", term("t1"))
    const tp = leafPane(usePanes.getState().areas.bottom)!

    drag("bottom", tp, term("t1"))
    const ep = leafPane(usePanes.getState().areas.editor)!
    usePanes.getState().dropTab("editor", ep, "center")

    expect(usePanes.getState().panes[ep].tabs.map((t) => t.id)).toEqual([
      "a.ts",
      "t1",
    ])
    expect(usePanes.getState().areas.bottom).toBeNull() // source pane pruned
  })

  it("a pane's only tab dropped on its own edge is a no-op", () => {
    usePanes.getState().openTab("editor", file("a.ts"))
    const p = leafPane(usePanes.getState().areas.editor)!
    drag("editor", p, file("a.ts"))
    usePanes.getState().dropTab("editor", p, "left")
    expect(usePanes.getState().areas.editor!.t).toBe("leaf")
    expect(usePanes.getState().drag).toBeNull()
  })
})

describe("pruning", () => {
  it("closing a pane's last tab removes the leaf and collapses the split", () => {
    const s = usePanes.getState()
    s.openTab("editor", file("a.ts"))
    s.openTab("editor", file("b.ts"))
    const src = leafPane(usePanes.getState().areas.editor)!
    drag("editor", src, file("b.ts"))
    usePanes.getState().dropTab("editor", src, "right")
    const np = leafPane(
      (usePanes.getState().areas.editor as Extract<PaneNode, { t: "split" }>).children[1]
    )!

    usePanes.getState().closeTab("editor", np, "b.ts")

    const root = usePanes.getState().areas.editor!
    expect(root.t).toBe("leaf") // split collapsed back to the survivor
    expect(leafPane(root)).toBe(src)
    expect(usePanes.getState().panes[np]).toBeUndefined()
  })
})

describe("dropDockItem", () => {
  it("center drop opens the chat tab in the target pane", () => {
    const s = usePanes.getState()
    s.openTab("editor", file("a.ts"))
    const p = leafPane(usePanes.getState().areas.editor)!

    s.dropDockItem("editor", p, "center", "chat")

    const pane = usePanes.getState().panes[p]
    expect(pane.tabs.map((t) => t.id)).toEqual(["a.ts", "chat"])
    expect(pane.tabs[1].kind).toBe("chat")
    expect(pane.active).toBe("chat")
  })

  it("edge drop splits the pane and lands chat in the new leaf", () => {
    const s = usePanes.getState()
    s.openTab("bottom", term("t1"))
    const p = leafPane(usePanes.getState().areas.bottom)!

    s.dropDockItem("bottom", p, "right", "chat")

    const root = usePanes.getState().areas.bottom!
    expect(root.t === "split" && root.dir).toBe("row")
    const np = root.t === "split" && leafPane(root.children[1])
    expect(usePanes.getState().panes[np as string].tabs[0].kind).toBe("chat")
  })

  it("re-dropping chat in the same area activates instead of duplicating", () => {
    const s = usePanes.getState()
    s.openTab("editor", file("a.ts"))
    const p = leafPane(usePanes.getState().areas.editor)!
    s.dropDockItem("editor", p, "center", "chat")
    s.dropDockItem("editor", p, "right", "chat")

    expect(usePanes.getState().areas.editor!.t).toBe("leaf")
    expect(
      usePanes.getState().panes[p].tabs.filter((t) => t.id === "chat")
    ).toHaveLength(1)
  })

  it("a session chip docks a tab bound to that conversation", () => {
    const s = usePanes.getState()
    s.openTab("editor", file("a.ts"))
    const p = leafPane(usePanes.getState().areas.editor)!

    s.dropDockItem("editor", p, "center", "chat", {
      id: "sess-1",
      title: "Hi-C contact map",
    })

    const tab = usePanes.getState().panes[p].tabs.at(-1)!
    expect(tab.id).toBe("chat:sess-1")
    expect(tab.sessionId).toBe("sess-1")
    expect(tab.title).toBe("Hi-C contact map")
  })

  it("a non-dockable item id is a no-op", () => {
    const s = usePanes.getState()
    s.openTab("editor", file("a.ts"))
    const p = leafPane(usePanes.getState().areas.editor)!
    s.dropDockItem("editor", p, "center", "files")
    expect(usePanes.getState().panes[p].tabs).toHaveLength(1)
  })
})

describe("dropOnEmpty", () => {
  it("lands the dragged tab as a new area's first pane", () => {
    usePanes.getState().openTab("editor", file("a.ts"))
    const p = leafPane(usePanes.getState().areas.editor)!
    drag("editor", p, file("a.ts"))
    usePanes.getState().dropOnEmpty("bottom")

    const s = usePanes.getState()
    expect(leafCount(s.areas.bottom)).toBe(1)
    expect(s.areas.editor).toBeNull()
  })
})
