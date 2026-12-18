/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest"
import { useUi } from "@/stores/ui"
import { defaultRails, type RailItems } from "@/lib/rail-items"

/* ui store rail behavior — placement moves, active-follow rules, the
 * open signal, and persistence to the localStorage boot cache. The
 * backend write is fire-and-forget (api.setSetting → fetch rejects in
 * tests and is swallowed), so localStorage is the observable sink. */

function reset() {
  localStorage.clear()
  useUi.setState({
    railItems: defaultRails(),
    active: { left: "files", right: "chat" },
    openSignal: { seq: 0, side: "right" },
  })
}

beforeEach(reset)

describe("setActive / openItem", () => {
  it("setActive selects the item on a side", () => {
    useUi.getState().setActive("left", "nodes")
    expect(useUi.getState().active.left).toBe("nodes")
    expect(useUi.getState().active.right).toBe("chat")
  })

  it("openItem activates the item on its current rail + bumps the signal", () => {
    useUi.getState().openItem("chat")
    const st = useUi.getState()
    expect(st.active.right).toBe("chat")
    expect(st.openSignal).toEqual({ seq: 1, side: "right" })
  })

  it("openItem follows an item that moved rails", () => {
    useUi.getState().moveRailItem("chat", "left", 0)
    useUi.getState().openItem("chat")
    const st = useUi.getState()
    expect(st.active.left).toBe("chat")
    expect(st.openSignal.side).toBe("left")
  })
})

describe("moveRailItem", () => {
  it("moves an item across rails and activates it at the destination", () => {
    useUi.getState().moveRailItem("chat", "left", 1)
    const st = useUi.getState()
    expect(st.railItems.left).toEqual([
      "files", "chat", "nodes", "packages", "experiments",
    ])
    expect(st.railItems.right).toEqual(["hub"])
    expect(st.active.left).toBe("chat")
  })

  it("when the moved item was active on the source, its neighbor takes over", () => {
    // files is active.left and leaves — nodes slides into its slot
    useUi.getState().moveRailItem("files", "right", 0)
    const st = useUi.getState()
    expect(st.active.left).toBe("nodes")
    expect(st.active.right).toBe("files")
  })

  it("an inactive item moving leaves the source's active alone", () => {
    useUi.getState().moveRailItem("hub", "right", 0)
    expect(useUi.getState().active.left).toBe("files")
  })

  it("keeps the stale active when a rail empties completely", () => {
    const rails: RailItems = { left: ["files"], right: ["chat"] }
    useUi.setState({ railItems: rails, active: { left: "files", right: "chat" } })
    useUi.getState().moveRailItem("files", "right", 0)
    const st = useUi.getState()
    expect(st.railItems.left).toEqual([])
    expect(st.active.left).toBe("files") // panel keeps showing last content
  })

  it("same-rail drop reorders without touching active", () => {
    useUi.getState().moveRailItem("files", "left", 2)
    const st = useUi.getState()
    expect(st.railItems.left).toEqual(["nodes", "files", "packages", "experiments"])
    expect(st.active.left).toBe("files")
  })

  it("dropping on the item's own slot is a no-op", () => {
    const before = useUi.getState().railItems
    useUi.getState().moveRailItem("files", "left", 0)
    expect(useUi.getState().railItems).toBe(before)
  })

  it("persists the placement to the localStorage boot cache", () => {
    useUi.getState().moveRailItem("files", "right", 0)
    const raw = localStorage.getItem("sorcery-rail-items")
    expect(raw).toBeTruthy()
    expect(JSON.parse(raw!).right).toContain("files")
  })
})

describe("setRailItems (hydration)", () => {
  it("adopts a saved layout and clamps active to items the rail holds", () => {
    // saved layout: files moved right; left rail's active must move too
    useUi.getState().setRailItems({
      left: ["nodes", "packages", "hub"],
      right: ["chat", "files"],
    })
    const st = useUi.getState()
    expect(st.railItems.right).toContain("files")
    expect(st.active.left).toBe("nodes")
    expect(st.active.right).toBe("chat") // already valid, untouched
  })

  it("is a no-op for an identical layout", () => {
    const before = useUi.getState().railItems
    useUi.getState().setRailItems(defaultRails())
    expect(useUi.getState().railItems).toBe(before)
  })

  it("writes the boot cache so the next load starts from it", () => {
    useUi.getState().setRailItems({
      left: ["chat"],
      right: ["files", "nodes", "packages", "hub"],
    })
    const raw = localStorage.getItem("sorcery-rail-items")
    expect(JSON.parse(raw!).left).toEqual(["chat"])
  })
})

describe("syncRailItems", () => {
  it("flips railItemsHydrated even when the backend read fails", async () => {
    useUi.setState({ railItemsHydrated: false })
    const un = useUi.getState().syncRailItems()
    // the getSetting call rejects in the test env → catch → finally sets it
    await vi.waitFor(() => {
      expect(useUi.getState().railItemsHydrated).toBe(true)
    })
    un()
  })
})
