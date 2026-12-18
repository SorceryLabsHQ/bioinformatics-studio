/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render } from "@testing-library/react"
import { LigNetwork } from "./lig-network"
import type { ProlifNetwork } from "./prolif"

afterEach(cleanup)

const NETWORK: ProlifNetwork = {
  mol_svg: "<svg><rect class='mol' width='10' height='10'/></svg>",
  mol_w: 700,
  mol_h: 700,
  viewBox: [-160, -160, 1020, 1000],
  badges: [
    { res: "LYS271A", x: 100, y: 200, w: 80, color: "#4db6ac" },
    { res: "TYR253A", x: -60, y: 100, w: 80, color: "#b46ee6" },
  ],
  links: [
    { res: "LYS271A", x1: 300, y1: 300, x2: 100, y2: 200, color: "#69d169" },
    { res: "TYR253A", x1: 320, y1: 310, x2: -60, y2: 100, color: "#5fa8d3" },
  ],
  rings: [
    { res: "LYS271A", cx: 300, cy: 300, color: "#69d169" },
    { res: "TYR253A", cx: 320, cy: 310, color: "#5fa8d3" },
  ],
  legend: {
    residues: [{ name: "Basic", color: "#4db6ac", x: -146, y: 800, w: 58 }],
    types: [{ name: "Hydrophobic", color: "#69d169", x: -146, y: 836 }],
  },
  info: {
    LYS271A: { sele: "271:A", contacts: [["Hydrophobic", 3.4]] },
    TYR253A: { sele: "253:A", contacts: [["HBDonor", 2.9]] },
  },
}

/** happy-dom lacks SVG geometry — stub the CTM so pointer math is
 *  identity (client px == svg units) */
function stubCtm(svg: SVGSVGElement) {
  ;(svg as any).getScreenCTM = () => ({
    inverse: () => ({
      a: 1, b: 0, c: 0, d: 1, e: 0, f: 0,
    }),
  })
}

describe("LigNetwork", () => {
  it("renders badges, links, legend and the status line", () => {
    const { container } = render(
      <LigNetwork network={NETWORK} selected={null} onSelect={vi.fn()} />,
    )
    expect(container.textContent).toContain("LYS271A")
    expect(container.textContent).toContain("TYR253A")
    expect(container.textContent).toContain("click a residue badge")
    expect(container.querySelectorAll("line")).toHaveLength(3) // 2 links + 1 legend
    expect(container.querySelectorAll("[data-res]")).toHaveLength(2)
  })

  it("badge click selects and reports the NGL sele", () => {
    const onSelect = vi.fn()
    const { container } = render(
      <LigNetwork network={NETWORK} selected={null} onSelect={onSelect} />,
    )
    const svg = container.querySelector("svg")!
    stubCtm(svg)
    const badge = container.querySelector('[data-res="LYS271A"]')!
    fireEvent.pointerDown(badge, { clientX: 100, clientY: 200, pointerId: 1 })
    fireEvent.pointerUp(badge, { clientX: 100, clientY: 200, pointerId: 1 })
    expect(onSelect).toHaveBeenCalledWith("LYS271A", "271:A")
  })

  it("dragging a badge moves the link endpoint, not a select", () => {
    const onSelect = vi.fn()
    const { container } = render(
      <LigNetwork network={NETWORK} selected={null} onSelect={onSelect} />,
    )
    const svg = container.querySelector("svg")!
    stubCtm(svg)
    const badge = container.querySelector('[data-res="LYS271A"]')!
    fireEvent.pointerDown(badge, { clientX: 100, clientY: 200, pointerId: 1 })
    fireEvent.pointerMove(badge, { clientX: 250, clientY: 350, pointerId: 1 })
    fireEvent.pointerUp(badge, { clientX: 250, clientY: 350, pointerId: 1 })
    expect(onSelect).not.toHaveBeenCalled()
    // the badge moved and its link endpoint followed
    const g = container.querySelector('[data-res="LYS271A"]')!
    expect(g.getAttribute("transform")).toBe("translate(250,350)")
    const link = [...container.querySelectorAll("line")].find(
      (l) => l.getAttribute("x1") === "300",
    )!
    expect(link.getAttribute("x2")).toBe("250")
    expect(link.getAttribute("y2")).toBe("350")
  })

  it("selection dims the other badges and lights the rings", () => {
    const { container } = render(
      <LigNetwork network={NETWORK} selected="TYR253A" onSelect={vi.fn()} />,
    )
    const badges = container.querySelectorAll("[data-res]")
    const lys = [...badges].find((b) => b.getAttribute("data-res") === "LYS271A")!
    expect(lys.getAttribute("opacity")).toBe("0.18")
    const status = [...container.querySelectorAll("text")].find((t) =>
      t.textContent?.includes("→"),
    )!
    expect(status.textContent).toContain('TYR253A → "253:A"')
    expect(status.textContent).toContain("HBDonor 2.9Å")
  })

  it("empty-space click clears the selection", () => {
    const onSelect = vi.fn()
    const { container } = render(
      <LigNetwork network={NETWORK} selected="LYS271A" onSelect={onSelect} />,
    )
    const svg = container.querySelector("svg")!
    fireEvent.pointerDown(svg, { clientX: 500, clientY: 500, pointerId: 1 })
    expect(onSelect).toHaveBeenCalledWith(null, null)
  })
})
