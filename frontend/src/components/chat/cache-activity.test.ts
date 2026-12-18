/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { describe, expect, it } from "vitest"
import type { AgentMessage } from "@/lib/api"
import { cacheActivity, cacheAge, priceClock } from "@/lib/turn-stats"

const message = (id: number, model: string, cached: number, write = 0): AgentMessage => ({
  id, session_id: "s", role: "assistant", content: "", tool_calls: null,
  created_at: `2026-11-15 10:00:${String(id).padStart(2, "0")}`,
  meta: { model, usage: { prompt_tokens: 100, cached_tokens: cached, cache_write_tokens: write } },
})

describe("cache activity", () => {
  it("keeps the last real hit across misses and isolates models", () => {
    const messages = [message(1, "a", 50), message(2, "a", 0), message(3, "b", 80)]
    expect(cacheActivity(messages, "a")).toEqual({
      at: Date.parse("2026-11-15T10:00:01Z"), kind: "hit",
    })
    expect(cacheActivity(messages, "c")).toBeNull()
  })

  it("recognizes cache writes and ignores invalid dates", () => {
    const hit = message(1, "a", 10)
    const write = message(2, "a", 0, 100)
    expect(cacheActivity([hit, write], "a")?.kind).toBe("write")
    write.created_at = "bad"
    expect(cacheActivity([hit, write], "a")?.kind).toBe("hit")
  })

  it("parses explicit offsets and does not invent activity on misses", () => {
    const hit = message(1, "a", 10)
    hit.created_at = "2026-11-15T12:00:00+02:00"
    expect(cacheActivity([hit], "a")?.at).toBe(Date.parse("2026-11-15T10:00:00Z"))
    expect(cacheActivity([message(1, "a", 0)], "a")).toBeNull()
  })

  it("formats elapsed time without claiming expiry", () => {
    expect(cacheAge(0, 65000)).toBe("1m 5s")
    expect(cacheAge(0, 3660000)).toBe("1h 1m")
    expect(cacheAge(10000, 0)).toBe("0s")
  })

  it("distinguishes price refresh from hard expiry", () => {
    const status = { source: "cache", fetched_at: 0, refresh_at: 60, expires_at: 120 }
    expect(priceClock(status, 0)).toBe("prices refresh in 1m 0s")
    expect(priceClock(status, 60000)).toBe("price refresh pending")
    expect(priceClock(status, 120000)).toBe("prices expired")
  })
})
