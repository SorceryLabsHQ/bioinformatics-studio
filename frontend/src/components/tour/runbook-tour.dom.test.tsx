/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
/* The "Your first runbook" tour — Settings → Tutorials wires it by id,
 * and its step list spotlights the real runbook targets. */

import { describe, expect, it, vi } from "vitest"
import { act, cleanup, render } from "@testing-library/react"

const api = vi.hoisted(() => ({
  getSetting: vi.fn(async () => ({ value: true })),
  setSetting: vi.fn(async () => ({})),
}))
vi.mock("@/lib/api", () => ({
  api,
  authToken: { get: () => null, set: () => {}, clear: () => {} },
}))
vi.mock("@/lib/ws", () => ({ subscribeWs: () => () => {} }))

import { TourProvider } from "@/components/tour/tour"
import { RunbookTour, runbookSteps } from "@/components/tour/runbook-tour"
import { startTutorial } from "@/components/tour/tutorials"

function overlay() {
  return document.querySelector('[aria-label="Product tour"]')
}

describe("runbook tour", () => {
  it("walks the four-step create → drag → save → run flow", () => {
    const selectors = runbookSteps().map((s) => s.selector)
    expect(selectors).toEqual([
      '[data-tour="files-new-file"]',
      '[data-tour="nodes-tile"]',
      '[data-tour="canvas-frame"]',
      '[data-tour="flow-run"]',
    ])
  })

  it("starts from the Tutorials card request", async () => {
    render(
      <TourProvider>
        <RunbookTour />
      </TourProvider>,
    )
    expect(overlay()).toBeNull()
    await act(async () => startTutorial("runbook"))
    expect(overlay()).toBeTruthy()
    cleanup()
  })

  it("does not answer another tour's request", async () => {
    render(
      <TourProvider>
        <RunbookTour />
      </TourProvider>,
    )
    await act(async () => startTutorial("quickstart"))
    expect(overlay()).toBeNull()
    cleanup()
  })
})
