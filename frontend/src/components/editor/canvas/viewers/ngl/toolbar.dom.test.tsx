/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { ViewerToolbar, type ToolbarProps } from "./toolbar"

afterEach(cleanup)

function props(over: Partial<ToolbarProps> = {}): ToolbarProps {
  return {
    panelOpen: false,
    onTogglePanel: vi.fn(),
    sequenceOpen: false,
    sequenceDisabled: false,
    onToggleSequence: vi.fn(),
    networkOpen: false,
    networkDisabled: true,
    onToggleNetwork: vi.fn(),
    onResetView: vi.fn(),
    spinOn: false,
    onToggleSpin: vi.fn(),
    measureOn: false,
    onToggleMeasure: vi.fn(),
    rockOn: false,
    onToggleRock: vi.fn(),
    sceneBg: "theme",
    onSceneBgChange: vi.fn(),
    onScreenshot: vi.fn(),
    isFullscreen: false,
    onToggleFullscreen: vi.fn(),
    onPopOut: vi.fn(),
    ...over,
  }
}

const btn = (name: string) => screen.getByRole("button", { name })

function openMore() {
  const trigger = btn("More options")
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false })
  return trigger
}

describe("ViewerToolbar", () => {
  it("is a labelled toolbar with named primary controls", () => {
    render(<ViewerToolbar {...props()} />)
    expect(screen.getByRole("toolbar", { name: "Viewer tools" })).toBeTruthy()
    for (const n of [
      "Controls panel",
      "Sequence",
      "Reset view",
      "Spin",
      "Measure distances",
      "More options",
    ])
      expect(btn(n)).toBeTruthy()
  })

  it("has far fewer top-level buttons than the old 9-icon strip", () => {
    render(<ViewerToolbar {...props()} />)
    expect(screen.getAllByRole("button").length).toBeLessThanOrEqual(6)
  })

  it("toggles expose state through aria-pressed, not colour alone", () => {
    render(
      <ViewerToolbar
        {...props({ panelOpen: true, spinOn: true, measureOn: false, sequenceOpen: false })}
      />,
    )
    expect(btn("Controls panel").getAttribute("aria-pressed")).toBe("true")
    expect(btn("Spin").getAttribute("aria-pressed")).toBe("true")
    expect(btn("Measure distances").getAttribute("aria-pressed")).toBe("false")
    expect(btn("Sequence").getAttribute("aria-pressed")).toBe("false")
  })

  it("each control fires exactly its own handler", () => {
    const p = props()
    render(<ViewerToolbar {...p} />)
    fireEvent.click(btn("Controls panel"))
    fireEvent.click(btn("Sequence"))
    fireEvent.click(btn("Reset view"))
    fireEvent.click(btn("Spin"))
    fireEvent.click(btn("Measure distances"))
    expect(p.onTogglePanel).toHaveBeenCalledTimes(1)
    expect(p.onToggleSequence).toHaveBeenCalledTimes(1)
    expect(p.onResetView).toHaveBeenCalledTimes(1)
    expect(p.onToggleSpin).toHaveBeenCalledTimes(1)
    expect(p.onToggleMeasure).toHaveBeenCalledTimes(1)
    expect(p.onScreenshot).not.toHaveBeenCalled()
    expect(p.onToggleFullscreen).not.toHaveBeenCalled()
  })

  it("disables the sequence toggle when no structure has chains", () => {
    const p = props({ sequenceDisabled: true })
    render(<ViewerToolbar {...p} />)
    expect((btn("Sequence") as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(btn("Sequence"))
    expect(p.onToggleSequence).not.toHaveBeenCalled()
  })

  it("overflow menu holds the secondary actions, once each", async () => {
    render(<ViewerToolbar {...props()} />)
    openMore()
    const items = await screen.findAllByRole("menuitem")
    const labels = items.map((i) => i.textContent)
    expect(labels).toEqual(["Save image (PNG)", "Fullscreen", "Open in new window"])
    // rock + the interaction diagram are checkbox items; the scene
    // background is a radio group
    expect(screen.getByRole("menuitemcheckbox", { name: "Rock" })).toBeTruthy()
    expect(screen.getByRole("menuitemcheckbox", { name: "Interaction diagram" })).toBeTruthy()
    expect(screen.getAllByRole("menuitemradio").map((i) => i.textContent)).toEqual([
      "Match app theme",
      "Light",
      "Dark",
    ])
  })

  it("overflow actions call their handlers", async () => {
    const p = props()
    render(<ViewerToolbar {...p} />)
    openMore()
    fireEvent.click(await screen.findByRole("menuitem", { name: "Save image (PNG)" }))
    expect(p.onScreenshot).toHaveBeenCalledTimes(1)

    openMore()
    fireEvent.click(await screen.findByRole("menuitem", { name: "Open in new window" }))
    expect(p.onPopOut).toHaveBeenCalledTimes(1)
  })

  it("fullscreen item label follows state", async () => {
    render(<ViewerToolbar {...props({ isFullscreen: true })} />)
    openMore()
    expect(await screen.findByRole("menuitem", { name: "Exit fullscreen" })).toBeTruthy()
  })

  it("reflects rock state on its checkbox item", async () => {
    render(<ViewerToolbar {...props({ rockOn: true })} />)
    openMore()
    const rock = await screen.findByRole("menuitemcheckbox", { name: "Rock" })
    expect(rock.getAttribute("aria-checked")).toBe("true")
  })

  it("scene background defaults to following the app theme", async () => {
    render(<ViewerToolbar {...props()} />)
    openMore()
    await screen.findByRole("menuitemradio", { name: "Match app theme" })
    const checked = screen.getAllByRole("menuitemradio").filter((r) => r.getAttribute("aria-checked") === "true")
    expect(checked.map((r) => r.textContent)).toEqual(["Match app theme"])
  })

  it("reflects an explicit override and reports a new choice", async () => {
    const p = props({ sceneBg: "light" })
    render(<ViewerToolbar {...p} />)
    openMore()
    const light = await screen.findByRole("menuitemradio", { name: "Light" })
    expect(light.getAttribute("aria-checked")).toBe("true")
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Dark" }))
    expect(p.onSceneBgChange).toHaveBeenCalledWith("dark")
  })

  it("there is no longer a standalone dark-mode switch in the viewer", async () => {
    render(<ViewerToolbar {...props()} />)
    openMore()
    await screen.findByRole("menuitemradio", { name: "Light" })
    expect(screen.queryByRole("menuitemcheckbox", { name: /dark/i })).toBeNull()
  })
})
