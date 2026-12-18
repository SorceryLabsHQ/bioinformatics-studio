import { describe, expect, it } from "vitest"
import { fanPositions, FAN_GAP, FAN_DX, FAN_W } from "./ghost-fan"

const anchor = { x: 0, y: 400, w: 300, h: 200 }

describe("fanPositions", () => {
  it("mirrors left for predecessor fans and escapes leftward", () => {
    const out = fanPositions(anchor, [200, 300], [], FAN_GAP, "in")
    /* left fan: the column's right edge sits FAN_DX left of the anchor */
    expect(out[0].x).toBe(anchor.x - FAN_DX - FAN_W)
    expect(out[1].x).toBe(out[0].x)
    /* vertical layout is identical to the downstream fan */
    expect(out[0].y).toBeCloseTo(138)
    /* an obstacle in the left column pushes the card further left,
     * never back across the anchor */
    const firstY = out[0].y
    const blocker = { x: anchor.x - FAN_DX - FAN_W, y: firstY, w: FAN_W, h: 200 }
    const esc = fanPositions(anchor, [200], [blocker], FAN_GAP, "in")
    expect(esc[0].x).toBeLessThan(anchor.x - FAN_DX - FAN_W)
  })

  it("stacks cards at their own heights plus the gap, centered on the anchor top", () => {
    // heights 200 + 300, gap 24 → total 524, cursor starts at 400 - 262 = 138
    const out = fanPositions(anchor, [200, 300], [])
    expect(out[0].y).toBeCloseTo(138)
    expect(out[1].y).toBeCloseTo(138 + 200 + FAN_GAP)
    expect(out[0].x).toBe(anchor.x + anchor.w + FAN_DX)
    expect(out[1].x).toBe(out[0].x)
  })

  it("never overlaps vertically — pitch is at least each card's height", () => {
    const heights = [420, 280, 380, 200]
    const out = fanPositions(anchor, heights, [])
    const sorted = out.map((p, i) => ({ ...p, h: heights[i] })).sort((a, b) => a.y - b.y)
    for (let i = 1; i < sorted.length; i++)
      expect(sorted[i].y).toBeGreaterThanOrEqual(sorted[i - 1].y + sorted[i - 1].h)
  })

  it("escapes rightward when the fan column is obstructed", () => {
    // obstacle exactly where the first card would land
    const firstY = fanPositions(anchor, [200], [])[0].y
    const blocker = { x: anchor.x + anchor.w + FAN_DX, y: firstY, w: FAN_W, h: 200 }
    const out = fanPositions(anchor, [200], [blocker])
    expect(out[0].x).toBeGreaterThan(anchor.x + anchor.w + FAN_DX)
  })

  it("does not mutate the obstacle list passed in", () => {
    const obstacles = [{ x: 900, y: 0, w: 100, h: 100 }]
    const before = JSON.stringify(obstacles)
    fanPositions(anchor, [200, 200], obstacles)
    expect(JSON.stringify(obstacles)).toBe(before)
  })

  it("an unobstructed fan keeps every card in the anchor column", () => {
    const out = fanPositions(anchor, [200, 300, 150], [])
    expect(new Set(out.map((p) => p.x)).size).toBe(1)
  })
})
