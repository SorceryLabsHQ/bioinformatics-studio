/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { describe, expect, it } from "vitest"
import {
  PANEL_ITEM_IDS,
  defaultRails,
  defaultSide,
  isPanelItemId,
  moveItem,
  nextActive,
  normalizePins,
  normalizeRails,
  railDropIndex,
  railsEqual,
  sideOf,
  surfaceItem,
  togglePinned,
  type RailItems,
} from "@/lib/rail-items"

describe("isPanelItemId", () => {
  it("accepts every known item", () => {
    for (const id of PANEL_ITEM_IDS) expect(isPanelItemId(id)).toBe(true)
    expect(PANEL_ITEM_IDS.length).toBe(6)
  })
  it("rejects unknown ids and non-strings", () => {
    for (const v of ["settings", "account", "Files", "", 3, null, {}])
      expect(isPanelItemId(v)).toBe(false)
  })
})

describe("defaultRails", () => {
  it("matches the historical left/right split", () => {
    expect(defaultRails()).toEqual({
      left: ["files", "nodes", "packages", "experiments"],
      right: ["chat", "hub"],
    })
  })
  it("returns fresh copies — mutating one can't leak into the next", () => {
    const a = defaultRails()
    a.left.pop()
    expect(defaultRails().left).toHaveLength(4)
  })
  it("defaultSide agrees with the default lists", () => {
    for (const id of PANEL_ITEM_IDS)
      expect(defaultRails()[defaultSide(id)]).toContain(id)
  })
})

describe("sideOf", () => {
  it("reads the live placement, not the default", () => {
    const rails: RailItems = {
      left: ["nodes", "chat"],
      right: ["files"],
    }
    expect(sideOf(rails, "chat")).toBe("left")
    expect(sideOf(rails, "files")).toBe("right")
  })
  it("falls back to the item's default side when absent", () => {
    const rails: RailItems = { left: ["nodes"], right: [] }
    expect(sideOf(rails, "files")).toBe("left")
    expect(sideOf(rails, "chat")).toBe("right")
  })
})

describe("railsEqual", () => {
  it("order matters", () => {
    const a = defaultRails()
    const b = defaultRails()
    expect(railsEqual(a, b)).toBe(true)
    b.left.reverse()
    expect(railsEqual(a, b)).toBe(false)
  })
})

describe("normalizeRails", () => {
  it("passes a valid layout through untouched", () => {
    const rails: RailItems = {
      left: ["files", "chat"],
      right: ["nodes", "packages", "hub", "experiments"],
    }
    expect(normalizeRails(rails)).toEqual(rails)
  })
  it("returns null for non-objects", () => {
    for (const v of [null, undefined, 5, "files", [1, 2]])
      expect(normalizeRails(v)).toBeNull()
  })
  it("drops unknown ids", () => {
    const r = normalizeRails({
      left: ["files", "bogus", "nodes"],
      right: ["chat", 7, "runs", "git"],
    })!
    expect(r.left).toEqual(["files", "nodes", "packages", "experiments"])
    expect(r.right).toEqual(["chat", "hub"])
  })
  it("dedupes — first occurrence wins, left beats right", () => {
    const r = normalizeRails({
      left: ["files", "files", "chat"],
      right: ["chat", "git"],
    })!
    expect(r.left).toEqual(["files", "chat", "nodes", "packages", "experiments"])
    expect(r.right).toEqual(["hub"])
  })
  it("places every missing item on its default side, in order", () => {
    const r = normalizeRails({ left: ["chat"], right: [] })!
    expect(r.left).toEqual(["chat", "files", "nodes", "packages", "experiments"])
    expect(r.right).toEqual(["hub"])
    for (const id of PANEL_ITEM_IDS)
      expect([...r.left, ...r.right].filter((x) => x === id)).toHaveLength(1)
  })
  it("handles a totally empty object — everything defaults", () => {
    expect(normalizeRails({})).toEqual(defaultRails())
  })
})

describe("surfaceItem", () => {
  it("returns the side's active while it lives on that rail", () => {
    expect(surfaceItem(defaultRails(), "right", "chat")).toBe("chat")
    expect(surfaceItem(defaultRails(), "left", "nodes")).toBe("nodes")
  })
  it("falls back to the rail's first item when active is stale", () => {
    // chat dragged left — active.right is still "chat" (sticky) but the
    // right rail is empty, and the left rail picks files' neighbor
    const rails: RailItems = {
      left: ["files", "chat", "nodes", "packages", "hub", "experiments"],
      right: [],
    }
    expect(surfaceItem(rails, "right", "chat")).toBeNull()
    expect(surfaceItem(rails, "left", "chat")).toBe("chat")
    expect(surfaceItem(rails, "left", "files")).toBe("files")
  })
  it("skips the hub launcher for the fallback but never for a live active", () => {
    const rails: RailItems = { left: ["hub", "files"], right: [] }
    expect(surfaceItem(rails, "left", "chat")).toBe("files")
    expect(surfaceItem(rails, "left", "hub")).toBe("files")
  })
  it("null when the rail holds nothing renderable", () => {
    expect(surfaceItem({ left: [], right: [] }, "left", "files")).toBeNull()
    expect(surfaceItem({ left: ["hub"], right: [] }, "left", "files")).toBeNull()
  })
})

describe("moveItem — cross-rail", () => {
  const rails = () => defaultRails()

  it("moves an item to the end of the other rail", () => {
    const r = moveItem(rails(), "files", "right", 99)
    expect(r.left).toEqual(["nodes", "packages", "experiments"])
    expect(r.right).toEqual(["chat", "hub", "files"])
  })
  it("inserts at a middle index", () => {
    const r = moveItem(rails(), "files", "right", 1)
    expect(r.right).toEqual(["chat", "files", "hub"])
  })
  it("inserts at the top and clamps negative indexes", () => {
    const r = moveItem(rails(), "chat", "left", -4)
    expect(r.left).toEqual(["chat", "files", "nodes", "packages", "experiments"])
    expect(r.right).toEqual(["hub"])
  })
  it("doesn't mutate the input", () => {
    const r = rails()
    const before = JSON.stringify(r)
    moveItem(r, "files", "right", 0)
    expect(JSON.stringify(r)).toBe(before)
  })
})

describe("moveItem — same-rail reorder", () => {
  it("moving down adjusts the insertion index after removal", () => {
    // dragging files (index 0) to the slot after nodes (index 2)
    const r = moveItem(defaultRails(), "files", "left", 2)
    expect(r.left).toEqual(["nodes", "files", "packages", "experiments"])
  })
  it("moving up lands at the index directly", () => {
    const r = moveItem(defaultRails(), "experiments", "left", 1)
    expect(r.left).toEqual(["files", "experiments", "nodes", "packages"])
    expect(r.left.filter((x) => x === "experiments")).toHaveLength(1)
  })
  it("dropping on its own slot is a no-op returning the same object", () => {
    const r = defaultRails()
    expect(moveItem(r, "files", "left", 0)).toBe(r)
    expect(moveItem(r, "files", "left", 1)).toBe(r)
  })
  it("move-to-end via a huge index", () => {
    const r = moveItem(defaultRails(), "files", "left", Number.MAX_SAFE_INTEGER)
    expect(r.left).toEqual(["nodes", "packages", "experiments", "files"])
  })
})

describe("nextActive", () => {
  it("returns the item that slid into the vacated slot", () => {
    expect(nextActive(["nodes", "packages"], 0)).toBe("nodes")
    expect(nextActive(["files", "nodes", "packages"], 1)).toBe("nodes")
  })
  it("clamps to the last item when the tail item left", () => {
    expect(nextActive(["files", "nodes"], 4)).toBe("nodes")
  })
  it("null when the rail is empty", () => {
    expect(nextActive([], 0)).toBeNull()
  })
})

describe("railDropIndex", () => {
  const rects = [
    { top: 0, bottom: 40 },
    { top: 48, bottom: 88 },
    { top: 96, bottom: 136 },
  ]
  it("empty rail → 0", () => {
    expect(railDropIndex([], 50)).toBe(0)
  })
  it("counts midpoints above the pointer", () => {
    expect(railDropIndex(rects, 5)).toBe(0) // above first midpoint (20)
    expect(railDropIndex(rects, 30)).toBe(1) // below 20, above 68
    expect(railDropIndex(rects, 90)).toBe(2) // in the gap / above 116
    expect(railDropIndex(rects, 500)).toBe(3) // past the end
  })
})

describe("normalizePins", () => {
  it("accepts the current array shape, deduped + validated", () => {
    expect(normalizePins(["files", "chat", "bogus", "files"])).toEqual([
      "files",
      "chat",
    ])
  })
  it("migrates the legacy single-id value (bare + JSON-encoded)", () => {
    expect(normalizePins("files")).toEqual(["files"])
    expect(normalizePins('"chat"')).toEqual(["chat"])
    expect(normalizePins('["files","chat"]')).toEqual(["files", "chat"])
  })
  it("flattens a side-map shape", () => {
    expect(normalizePins({ left: "files", right: "chat" })).toEqual([
      "files",
      "chat",
    ])
  })
  it("garbage → empty", () => {
    for (const v of [null, undefined, 5, {}, "{bad json", [], ["nope"]])
      expect(normalizePins(v)).toEqual([])
  })
})

describe("togglePinned", () => {
  const rails = () => defaultRails()

  it("pins an unpinned item", () => {
    expect(togglePinned([], "files", rails())).toEqual(["files"])
  })
  it("unpins a pinned item", () => {
    expect(togglePinned(["files"], "files", rails())).toEqual([])
  })
  it("one pin per rail — a second pin on the same side replaces it", () => {
    const pins = togglePinned(["files"], "nodes", rails())
    expect(pins).toEqual(["nodes"])
  })
  it("a pin on the other rail is kept — both sides can hold one", () => {
    const pins = togglePinned(["files"], "chat", rails())
    expect(pins).toEqual(["files", "chat"])
  })
  it("the pin's side is resolved live — a moved item keeps its pin semantics", () => {
    // files lives on the right rail here
    const moved: RailItems = {
      left: ["nodes", "packages", "hub"],
      right: ["chat", "files"],
    }
    // pinning chat (right) replaces files (right), not unrelated pins
    const pins = togglePinned(["files"], "chat", moved)
    expect(pins).toEqual(["chat"])
  })
  it("doesn't mutate the input", () => {
    const pins = ["files"] as const
    togglePinned([...pins], "chat", rails())
    expect(pins).toEqual(["files"])
  })
})
