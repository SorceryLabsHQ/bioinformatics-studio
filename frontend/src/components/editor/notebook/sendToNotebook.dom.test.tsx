/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
/* appendToNotebook through an OPEN editor — the insert lands in the
 * TipTap doc AND the tab is saved (the block must reach the .nbk on
 * disk, not just sit dirty in the buffer). Plus the snapshot merge:
 * live viewer state (sites/camera) folds into the frozen spec. */

import { describe, expect, it, vi } from "vitest"
import { Editor } from "@tiptap/core"
import StarterKit from "@tiptap/starter-kit"
import { nbkExtensions } from "./extensions"
import {
  appendToNotebook,
  nodeOutputsToBlocks,
  registerOpenNotebook,
  unregisterOpenNotebook,
} from "./sendToNotebook"
import { saveTab } from "@/lib/editor-bridge"
import { fileTabId } from "@/lib/workbench"

vi.mock("@/lib/editor-bridge", () => ({ saveTab: vi.fn(async () => {}) }))

// NGLViewer mounts WebGL — stub the whole module for this test
vi.mock("@/components/editor/canvas/viewers/ngl-viewer", () => ({
  NGLViewer: () => null,
  workspaceFileUrl: () => (p: string) => `/raw/${p}`,
}))
vi.mock("@/components/editor/canvas/viewers/higlass-viewer", () => ({
  HiGlassViewer: () => null,
}))

const nglOut = () => [{
  port: "scene", dtype: "view:ngl", bytes: 1, artifact_id: "a",
  value: { __ngl__: true, structures: [{ pdb_id: "1CRN", file_type: "pdb", representation: "cartoon" }] },
}]

describe("appendToNotebook — open editor path", () => {
  it("two consecutive sends both land AND each persists the file", async () => {
    const ed = new Editor({
      element: document.createElement("div"),
      extensions: [StarterKit, ...nbkExtensions()],
      content: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "x" }] }] },
    })
    registerOpenNotebook("ws", "work.nbk", ed)
    try {
      await appendToNotebook("ws", "work.nbk",
        nodeOutputsToBlocks("NGL Viewer", nglOut() as any))
      await appendToNotebook("ws", "work.nbk",
        nodeOutputsToBlocks("NGL Viewer", nglOut() as any))
      const nbk = ed.getJSON().content!.filter((n: any) => n.type === "nbkStructure")
      expect(nbk).toHaveLength(2)
      // the regression: an open-editor append used to stop at the dirty
      // buffer — the file itself must be written
      expect(saveTab).toHaveBeenCalledTimes(2)
      expect(saveTab).toHaveBeenCalledWith(fileTabId("ws", "work.nbk"))
    } finally {
      unregisterOpenNotebook("ws", "work.nbk", ed)
      ed.destroy()
    }
  })
})

describe("nodeOutputsToBlocks — live view fold-in", () => {
  it("carries sites/repr/visibility + camera into the structure block", () => {
    const live = {
      orientation: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
      structures: [{
        name: "1CRN", visible: true, representation: "licorice",
        color_scheme: "hydrophobicity", sites_on: true,
        site_compound: "501:A", filter_sele: "protein",
      }],
    }
    const blocks = nodeOutputsToBlocks("NGL Viewer", nglOut() as any, [], live)
    const b = blocks.find((x) => x.type === "nbkStructure")
    expect(b.attrs.view_state).toEqual({ orientation: live.orientation })
    const st = b.attrs.spec.structures[0]
    expect(st).toMatchObject({
      pdb_id: "1CRN", representation: "licorice",
      color_scheme: "hydrophobicity", sites_on: true,
      site_compound: "501:A", filter_sele: "protein",
    })
  })

  it("no live state → plain spec, null view_state", () => {
    const blocks = nodeOutputsToBlocks("NGL Viewer", nglOut() as any)
    const b = blocks.find((x) => x.type === "nbkStructure")
    expect(b.attrs.view_state).toBeNull()
    expect(b.attrs.spec.structures[0].sites_on).toBeUndefined()
  })
})
