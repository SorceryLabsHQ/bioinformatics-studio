/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Chat-history timestamps — SQLite datetime('now') rows are UTC but
   carry no tz marker, so parsing them as local time would skew every
   "ago" by the machine's offset. */

import { describe, expect, it, vi, afterEach } from "vitest"
import { parseDbTime, relativeTime } from "./relative-time"

const NOW = new Date("2025-06-10T12:00:00Z").getTime()

function ago(str: string) {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
  return relativeTime(str)
}

afterEach(() => vi.useRealTimers())

describe("parseDbTime", () => {
  it("reads SQLite's naive UTC format", () => {
    expect(parseDbTime("2025-06-10 11:00:00")).toBe(
      Date.parse("2025-06-10T11:00:00Z")
    )
  })

  it("passes ISO strings through untouched", () => {
    expect(parseDbTime("2025-06-10T11:00:00+00:00")).toBe(
      Date.parse("2025-06-10T11:00:00Z")
    )
  })

  it("returns null for missing or garbage input", () => {
    expect(parseDbTime(null)).toBeNull()
    expect(parseDbTime(undefined)).toBeNull()
    expect(parseDbTime("not a date")).toBeNull()
  })
})

describe("relativeTime", () => {
  it("renders seconds as 'just now'", () => {
    expect(ago("2025-06-10 11:59:59")).toBe("just now")
  })

  it("renders minutes with singular/plural grammar", () => {
    expect(ago("2025-06-10 11:59:00")).toBe("1 min ago")
    expect(ago("2025-06-10 11:45:00")).toBe("15 mins ago")
  })

  it("renders hours", () => {
    expect(ago("2025-06-10 11:00:00")).toBe("1 hour ago")
    expect(ago("2025-06-10 09:30:00")).toBe("2 hours ago")
  })

  it("renders days", () => {
    expect(ago("2025-06-09 12:00:00")).toBe("yesterday")
    expect(ago("2025-06-08 12:00:00")).toBe("2 days ago")
    expect(ago("2025-05-20 12:00:00")).toBe("21 days ago")
  })

  it("renders months and years", () => {
    expect(ago("2025-05-01 12:00:00")).toBe("1 month ago")
    expect(ago("2025-01-10 12:00:00")).toBe("5 months ago")
    expect(ago("2024-06-10 12:00:00")).toBe("1 year ago")
    expect(ago("2022-06-10 12:00:00")).toBe("3 years ago")
  })

  it("clamps future timestamps to 'just now' instead of negatives", () => {
    expect(ago("2025-06-10 12:00:30")).toBe("just now")
  })

  it("returns empty for missing input", () => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
    expect(relativeTime(null)).toBe("")
    expect(relativeTime("garbage")).toBe("")
  })
})
