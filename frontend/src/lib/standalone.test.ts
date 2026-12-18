/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { describe, expect, it } from "vitest"
import { parseStandalone } from "./standalone"

describe("parseStandalone", () => {
  it("parses a hub window", () => {
    expect(parseStandalone("?hub-window=1")).toEqual({ kind: "hub" })
  })

  it("hub value can be anything truthy-in-params", () => {
    expect(parseStandalone("?hub-window=main")).toEqual({ kind: "hub" })
  })

  it("returns null for the main workbench", () => {
    expect(parseStandalone("")).toBeNull()
    expect(parseStandalone("?foo=bar")).toBeNull()
  })

  it("parses the existing kinds", () => {
    expect(parseStandalone("?terminal-window=t1&name=Shell")).toEqual({
      kind: "terminal",
      sessionId: "t1",
      name: "Shell",
    })
    expect(parseStandalone("?chat-window=s2")).toEqual({
      kind: "chat",
      sessionId: "s2",
    })
    expect(parseStandalone("?ngl-window=k9&title=V")).toEqual({
      kind: "ngl",
      key: "k9",
      title: "V",
    })
    expect(
      parseStandalone("?file-ws=w1&file-path=/a/b.py")
    ).toEqual({ kind: "file", ws: "w1", path: "/a/b.py", title: "b.py" })
    expect(
      parseStandalone("?campaign-window=camp_x&name=My%20campaign")
    ).toEqual({ kind: "campaign", campaignId: "camp_x", name: "My campaign" })
  })

  it("hub does not shadow other params", () => {
    // precedence order is fixed — terminal wins if both present
    expect(parseStandalone("?hub-window=1&terminal-window=t")).toEqual(
      expect.objectContaining({ kind: "terminal" })
    )
  })
})
