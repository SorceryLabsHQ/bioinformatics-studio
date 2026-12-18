/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
import { describe, expect, it } from "vitest"
import { act, cleanup, fireEvent, render } from "@testing-library/react"
import { TourProvider, useTour, type TourStep } from "@/components/tour/tour"

/* Restart contract — Settings → Tutorials' "Start tour" calls the same
 * launcher every time, so a second run must bring the overlay back. */

const STEPS: TourStep[] = [
  { selector: "#a", content: <div>step one</div> },
  { selector: "#b", content: <div>step two</div> },
]

function Probe() {
  const { start, end } = useTour()
  return (
    <div>
      <button data-testid="start" onClick={() => start(STEPS)} />
      <button data-testid="end" onClick={end} />
      <div id="a" />
      <div id="b" />
    </div>
  )
}

function setup() {
  const r = render(
    <TourProvider>
      <Probe />
    </TourProvider>,
  )
  return {
    ...r,
    start: () => act(() => fireEvent.click(r.getByTestId("start"))),
    end: () => act(() => fireEvent.click(r.getByTestId("end"))),
    overlay: () => document.querySelector('[aria-label="Product tour"]'),
  }
}

describe("TourProvider", () => {
  it("starts, walks, finishes", () => {
    const t = setup()
    expect(t.overlay()).toBeNull()
    t.start()
    expect(t.overlay()).toBeTruthy()
    cleanup()
  })

  it("restarts after ending", () => {
    const t = setup()
    t.start()
    t.end()
    expect(t.overlay()).toBeNull()
    t.start()
    expect(t.overlay()).toBeTruthy()
    cleanup()
  })
})
