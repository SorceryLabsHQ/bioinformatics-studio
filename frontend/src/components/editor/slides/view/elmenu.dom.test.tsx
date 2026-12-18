/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen } from "@testing-library/react"
import { createRoot } from "react-dom/client"

vi.mock("@/lib/workbench", () => ({
  useWorkbench: { getState: () => ({ noteEdit: vi.fn() }) },
}))
vi.mock("../collab", () => ({ publishDeck: vi.fn() }))

import { useSlides } from "../store"
import type { DeckDoc } from "../model/types"

const T = "file:w:x.pptx"
const deck1 = (): DeckDoc => ({
  v: 1, size: { w: 1280, h: 720 },
  slides: [{ id: "s1", elements: [
    { id: "a", type: "text", left: 0, top: 0, width: 10, height: 10,
      rotate: 0, paragraphs: [{ runs: [{ text: "a" }] }] },
    { id: "b", type: "text", left: 20, top: 20, width: 10, height: 10,
      rotate: 0, paragraphs: [{ runs: [{ text: "b" }] }] },
  ] }],
})

beforeEach(() => useSlides.setState({ docs: {} }))

describe("z-order menu ops", () => {
  it("send backward / bring forward reorder the element array", async () => {
    const { reorderElements } = await import("../model/ops")
    const st = useSlides.getState()
    st.ingest(T, deck1())
    st.mutate(T, (d) => reorderElements(d, "s1", ["b"], "backward"))
    let els = useSlides.getState().docs[T].deck.slides[0].elements
    expect(els.map((e) => e.id)).toEqual(["b", "a"])
    st.mutate(T, (d) => reorderElements(d, "s1", ["b"], "forward"))
    els = useSlides.getState().docs[T].deck.slides[0].elements
    expect(els.map((e) => e.id)).toEqual(["a", "b"])
  })

  it("portal-rendered menu item click mutates the deck", async () => {
    // render ElMenu the way the stage does — createPortal to body —
    // to catch React-tree propagation bugs (stage onPointerDown eating
    // the click)
    const { ElMenu } = await import("./stage")
    void createRoot
    useSlides.getState().ingest(T, deck1())
    useSlides.getState().select(T, "s1", ["b"])
    render(
      <ElMenu tabId={T} menu={{ x: 0, y: 0, elId: "b" }} close={vi.fn()} />
    )
    fireEvent.click(screen.getByText("send backward"))
    const els = useSlides.getState().docs[T].deck.slides[0].elements
    expect(els.map((e) => e.id)).toEqual(["b", "a"])
  })
})
