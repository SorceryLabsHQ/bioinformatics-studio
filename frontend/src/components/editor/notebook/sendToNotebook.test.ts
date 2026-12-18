/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { describe, expect, it } from "vitest"
import { nodeOutputLiveBlock, nodeOutputsToBlocks } from "./sendToNotebook"

const out = (port: string, dtype: string, value?: unknown) => ({
  port, dtype, bytes: 1, artifact_id: port, value,
})

describe("nodeOutputsToBlocks", () => {
  it("turns an NGL scene into a native structure block carrying the spec", () => {
    const blocks = nodeOutputsToBlocks("NGL Viewer", [
      out("scene", "view:ngl", { __ngl__: true, structures: [{ pdb_id: "7AAD" }] }),
    ])
    const b = blocks.find((x) => x.type === "nbkStructure")
    expect(b.attrs.spec).toEqual({ structures: [{ pdb_id: "7AAD" }] })
  })
  it("turns a HiGlass spec into a genome-browser block", () => {
    const vc = { views: [] }
    const blocks = nodeOutputsToBlocks("GB", [
      out("viewconf", "view:higlass", { __higlass__: true, viewconf: vc }),
    ])
    expect(blocks.find((x) => x.type === "nbkHiglass").attrs.viewconf).toBe(vc)
  })
  it("renders plain values + logs as code blocks", () => {
    const blocks = nodeOutputsToBlocks("py", [out("up", "string", "HI")], ["a", "b"])
    const code = blocks.filter((x) => x.type === "codeBlock").map((x) => x.content[0].text)
    expect(code).toEqual(["HI", "a\nb"])
  })
})

describe("nodeOutputLiveBlock", () => {
  it("references the node's runbook in live mode", () => {
    const [, block] = nodeOutputLiveBlock("ws1", "a.runbook", "n1", "NGL")
    expect(block).toMatchObject({
      type: "nbkNodeOutput",
      attrs: { ws: "ws1", path: "a.runbook", node_id: "n1", mode: "live" },
    })
  })
})
