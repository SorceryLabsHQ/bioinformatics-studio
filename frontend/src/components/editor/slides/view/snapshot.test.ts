/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
import { describe, expect, it } from "vitest"
import { prepClone } from "./snapshot"

describe("prepClone", () => {
  it("strips editing chrome without derailing the style walk", () => {
    /* chrome BETWEEN two real elements — the bug being guarded here:
     * removing nodes before inlining breaks the src↔clone child
     * correspondence the walker uses, so styles landed on the wrong
     * nodes (or the walk crashed on a missing child) */
    const root = document.createElement("div")
    root.style.transform = "scale(0.6)"
    const a = document.createElement("div")
    a.style.color = "rgb(255, 0, 0)"
    const chrome = document.createElement("div")
    chrome.setAttribute("data-sel-chrome", "")
    const b = document.createElement("div")
    b.style.transform = "rotate(30deg)"
    const strip = document.createElement("div")
    strip.style.cursor = "ns-resize"
    root.append(a, chrome, b, strip)
    document.body.appendChild(root)

    const clone = prepClone(root)
    expect(clone.querySelector("[data-sel-chrome]")).toBeNull()
    expect(clone.children).toHaveLength(2)
    const kids = [...clone.children] as HTMLElement[]
    // the second survivor kept ITS transform — the walk stayed
    // aligned across the removed nodes
    expect(kids[0].style.color).toContain("255")
    expect(kids[1].style.transform).toContain("rotate")
    // root zoom is flattened for 1:1 deck-px output…
    expect(clone.style.transform).toBe("none")
    root.remove()
  })

  it("keeps child transforms while flattening only the root", () => {
    const root = document.createElement("div")
    root.style.transform = "scale(2)"
    const rotated = document.createElement("div")
    rotated.style.transform = "rotate(45deg)"
    root.appendChild(rotated)
    document.body.appendChild(root)
    const clone = prepClone(root)
    expect(clone.style.transform).toBe("none")
    expect((clone.children[0] as HTMLElement).style.transform)
      .toContain("rotate")
    root.remove()
  })
})
