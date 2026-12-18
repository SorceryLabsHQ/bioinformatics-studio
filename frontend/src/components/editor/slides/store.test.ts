/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { beforeEach, describe, expect, it, vi } from "vitest"

const noteEdit = vi.fn()
vi.mock("@/lib/workbench", () => ({
  useWorkbench: { getState: () => ({ noteEdit }) },
}))
vi.mock("./collab", () => ({ publishDeck: vi.fn() }))

import { useSlides } from "./store"
import { canonical, updateElement } from "./model/ops"
import type { DeckDoc } from "./model/types"

const T = "file:w:x.pptx"
const deck1 = (): DeckDoc => ({
  v: 1, size: { w: 1280, h: 720 },
  slides: [{ id: "s1", elements: [
    { id: "a", type: "text", left: 0, top: 0, width: 10, height: 10,
      rotate: 0, paragraphs: [{ runs: [{ text: "x" }] }] },
  ] }],
})

beforeEach(() => {
  useSlides.setState({ docs: {} })
  noteEdit.mockClear()
})

describe("slides store", () => {
  it("own-edit echo does not wipe history (undo keeps working)", () => {
    const st = useSlides.getState()
    st.ingest(T, deck1())
    st.mutate(T, (d) => updateElement(d, "s1", "a", { left: 99 }))
    // workbench wrote backups[T]=canonical — the view re-parses and
    // re-ingests it; it must be a no-op or the undo stack dies
    st.ingest(T, JSON.parse(canonical(useSlides.getState().docs[T].deck)))
    const doc = useSlides.getState().docs[T]
    expect(doc.history.length).toBe(2)
    expect(useSlides.getState().canUndo(T)).toBe(true)
  })

  it("undo/redo round-trips and notifies the workbench", () => {
    const st = useSlides.getState()
    st.ingest(T, deck1())
    st.mutate(T, (d) => updateElement(d, "s1", "a", { left: 99 }))
    st.undo(T)
    expect(useSlides.getState().docs[T].deck.slides[0].elements[0].left).toBe(0)
    expect(noteEdit).toHaveBeenLastCalledWith(T, canonical(deck1()))
    st.redo(T)
    expect(useSlides.getState().docs[T].deck.slides[0].elements[0].left).toBe(99)
  })

  it("transient mutate skips history until commit", () => {
    const st = useSlides.getState()
    st.ingest(T, deck1())
    st.mutate(T, (d) => updateElement(d, "s1", "a", { left: 50 }), false)
    expect(useSlides.getState().docs[T].history.length).toBe(1)
    st.commit(T)
    expect(useSlides.getState().docs[T].history.length).toBe(2)
  })
})
