/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render } from "@testing-library/react"

vi.mock("@/lib/workbench", () => ({
  useWorkbench: { getState: () => ({ noteEdit: vi.fn() }) },
}))
vi.mock("@/lib/api", () => ({ api: { downloadUrl: () => "" } }))
vi.mock("../collab", () => ({ publishDeck: vi.fn() }))

import { useSlides } from "../store"
import { SlidesRail } from "./rail"
import { SlideStage } from "./stage"
import type { DeckDoc } from "../model/types"

const T = "file:w:x.pptx"
const deck = (): DeckDoc => ({
  v: 1, size: { w: 1280, h: 720 },
  slides: [
    { id: "s1", elements: [{ id: "a", type: "text", left: 0, top: 0, width: 10, height: 10, rotate: 0, paragraphs: [{ runs: [{ text: "SLIDE_ONE" }] }] }] },
    { id: "s2", elements: [{ id: "c", type: "text", left: 0, top: 0, width: 10, height: 10, rotate: 0, paragraphs: [{ runs: [{ text: "SLIDE_TWO" }] }] }] },
  ],
})

beforeEach(() => useSlides.setState({ docs: {} }))

describe("rail → stage selection", () => {
  it("pointerdown on a thumbnail switches the stage slide", () => {
    useSlides.getState().ingest(T, deck())
    render(<><SlidesRail tabId={T} /><SlideStage tabId={T} scale={1} /></>)
    const stage = document.querySelector("[data-stage]")!
    expect(stage.textContent).toContain("SLIDE_ONE")
    const thumbs = document.querySelectorAll(".cursor-pointer")
    expect(thumbs.length).toBeGreaterThanOrEqual(2)
    fireEvent.pointerDown(thumbs[thumbs.length - 1])
    expect(useSlides.getState().docs[T].slideId).toBe("s2")
    expect(stage.textContent).toContain("SLIDE_TWO")
  })

  it("stale slideId re-selects the first slide instead of a blank stage", () => {
    useSlides.getState().ingest(T, deck())
    render(<SlideStage tabId={T} scale={1} />)
    // simulate a remote op removing the selected slide
    act(() => {
      useSlides.getState().mutate(T, (d) => ({ ...d, slides: d.slides.slice(1) }), false)
    })
    // doc.slideId still points at removed "s1" → stage should self-heal
    expect(useSlides.getState().docs[T].slideId).toBe("s2")
    expect(document.querySelector("[data-stage]")!.textContent).toContain("SLIDE_TWO")
  })
})
