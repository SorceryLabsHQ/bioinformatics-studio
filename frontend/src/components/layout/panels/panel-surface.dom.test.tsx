/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render } from "@testing-library/react"

/* mounted panels kick off fetches — stub every api method to a
 * never-settling promise so the surface test is offline + deterministic */
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>()
  return {
    ...actual,
    api: new Proxy(actual.api, {
      get: (t, k) =>
        typeof (t as never)[k] === "function"
          ? () => new Promise(() => {})
          : (t as never)[k],
    }),
  }
})
import { PanelSurface } from "@/components/layout/panels/panel-surface"
import { useUi } from "@/stores/ui"
import type { PanelItemId } from "@/lib/rail-items"

/* an item renders identically no matter which rail hosts it — the
 * surface only cares about the item id. */

beforeEach(() => cleanup())

const titleRow = (c: HTMLElement) =>
  c.querySelector(".tracking-wide") as HTMLElement | null

describe("PanelSurface", () => {
  it("renders the item's title row + body", () => {
    const { container } = render(<PanelSurface item="files" />)
    expect(titleRow(container)?.textContent).toBe("File Explorer")
    // FileExplorer renders under the title row
    expect(container.textContent).not.toBe("File Explorer")
  })

  it("an item id with no registry entry falls back to id-as-title + placeholder", () => {
    const { container } = render(
      <PanelSurface item={"bogus" as PanelItemId} />,
    )
    expect(titleRow(container)?.textContent).toBe("bogus")
  })

  it("right-default items work on any side — same surface contract", () => {
    const { container } = render(<PanelSurface item="chat" />)
    expect(container.firstElementChild?.className).toContain("flex-col")
  })

  it("nodes exposes its header action and it opens the node-pack dialog", () => {
    const { container } = render(<PanelSurface item="nodes" />)
    const btn = container.querySelector(
      'button[title*="node pack"]',
    ) as HTMLButtonElement
    expect(btn).toBeTruthy()
    fireEvent.click(btn)
    expect(useUi.getState().nodePackOpen).toBe(true)
    useUi.getState().setNodePackOpen(false)
  })

  it("surface items own the whole panel — no standard title row", () => {
    const { container } = render(<PanelSurface item="chat" />)
    // ChatPanel renders its own tab strip instead of the title row
    expect(titleRow(container)).toBeNull()
    expect(container.firstElementChild?.className).toContain("flex-col")
  })

  it("unknown ids degrade to the id as title, no crash", () => {
    const { container } = render(
      <PanelSurface item={"bogus" as PanelItemId} />,
    )
    expect(titleRow(container)?.textContent).toBe("bogus")
  })
})
