/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
/* The Settings → Tutorials "Start tour" path — the registry launcher
 * must bring the overlay up every time it's fired. */

import { describe, expect, it, vi } from "vitest"
import { act, cleanup, render } from "@testing-library/react"

const api = vi.hoisted(() => ({
  getSetting: vi.fn(async () => ({ value: true })), // done → no welcome
  setSetting: vi.fn(async () => ({})),
}))
vi.mock("@/lib/api", () => ({
  api,
  authToken: { get: () => null, set: () => {}, clear: () => {} },
}))
vi.mock("@/lib/ws", () => ({ subscribeWs: () => () => {} }))

import { TourProvider } from "@/components/tour/tour"
import { QuickstartTour } from "@/components/tour/quickstart-tour"
import { startTutorial } from "@/components/tour/tutorials"
import { TutorialsSection } from "@/components/settings/tutorials-section"
import { Dialog, DialogContent } from "@/components/ui/dialog"
import { useUi } from "@/stores/ui"

function overlay() {
  return document.querySelector('[aria-label="Product tour"]')
}

function setup() {
  render(
    <TourProvider>
      <QuickstartTour expandTerminal={() => {}} />
    </TourProvider>,
  )
}

/* the real Settings path — the card's button lives inside a radix
 * modal (scroll-locked body), and "Start tour" closes it + launches */
function setupDialog() {
  useUi.setState({ settingsOpen: true, settingsSection: "tutorials" })
  function Harness() {
    const open = useUi((s) => s.settingsOpen)
    return (
      <TourProvider>
        <QuickstartTour expandTerminal={() => {}} />
        <Dialog
          open={open}
          onOpenChange={(v) => useUi.getState().setSettingsOpen(v)}
        >
          <DialogContent>
            <TutorialsSection />
          </DialogContent>
        </Dialog>
      </TourProvider>
    )
  }
  return render(<Harness />)
}

describe("startTutorial", () => {
  it("starts the tour from the registry", async () => {
    setup()
    expect(overlay()).toBeNull()
    await act(async () => startTutorial("quickstart"))
    expect(overlay()).toBeTruthy()
    cleanup()
  })

  it("restarts the tour after it ends", async () => {
    setup()
    await act(async () => startTutorial("quickstart"))
    expect(overlay()).toBeTruthy()
    // end via Escape — same path as the X button
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))
    })
    expect(overlay()).toBeNull()
    await act(async () => startTutorial("quickstart"))
    expect(overlay()).toBeTruthy()
    cleanup()
  })

  it("starts from inside an open modal dialog", async () => {
    const r = setupDialog()
    // several tutorial cards — the catalog order pins quickstart first;
    // match "Start tour" OR "Replay tour" since hydration flips the
    // label once the done-flag loads
    const btn = (await r.findAllByRole("button", { name: /tour$/i }))[0]
    await act(async () => btn.click())
    expect(overlay()).toBeTruthy()
    cleanup()
  })
})
