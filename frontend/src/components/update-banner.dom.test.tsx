/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest"
import { render, cleanup, fireEvent, act } from "@testing-library/react"
import { createElement } from "react"

import { UpdateBanner, type UpdateState } from "./update-banner"

declare global {
  interface Window {
    sorceryDesktop?: {
      platform?: string
      checkForUpdates: () => Promise<UpdateState>
      downloadUpdate: () => Promise<UpdateState>
      installUpdate: () => Promise<boolean>
      getUpdateState: () => Promise<UpdateState>
      onUpdateStatus: (cb: (s: UpdateState) => void) => () => void
    }
  }
}

const state = (over: Partial<UpdateState> = {}): UpdateState => ({
  status: "idle",
  update: { version: "0.4.0", notes: "new stuff" },
  file: null,
  progress: 0,
  error: null,
  ...over,
})

function installBridge(initial: UpdateState) {
  let listener: ((s: UpdateState) => void) | null = null
  const b = {
    checkForUpdates: vi.fn(async () => initial),
    downloadUpdate: vi.fn(async () => state({ status: "downloaded", file: "/u/x.dmg" })),
    installUpdate: vi.fn(async () => true),
    getUpdateState: vi.fn(async () => initial),
    onUpdateStatus: vi.fn((cb: (s: UpdateState) => void) => {
      listener = cb
      return () => {
        listener = null
      }
    }),
  }
  window.sorceryDesktop = b
  return { b, push: (s: UpdateState) => act(() => listener?.(s)) }
}

beforeEach(() => {
  delete window.sorceryDesktop
})
afterEach(cleanup)

describe("UpdateBanner", () => {
  it("renders nothing without the Electron bridge", () => {
    const { container } = render(createElement(UpdateBanner))
    expect(container.firstChild).toBeNull()
  })

  it("renders nothing while idle", async () => {
    installBridge(state({ status: "idle", update: null }))
    const { container } = render(createElement(UpdateBanner))
    await act(async () => {})
    expect(container.querySelector("[data-testid=update-banner]")).toBeNull()
  })

  it("shows the update and downloads on click", async () => {
    const { b, push } = installBridge(state({ status: "available" }))
    const { getByTestId, getByText } = render(createElement(UpdateBanner))
    await act(async () => {})
    expect(getByText(/v0\.4\.0/)).toBeTruthy()

    await act(async () => {
      fireEvent.click(getByTestId("update-download"))
    })
    expect(b.downloadUpdate).toHaveBeenCalledOnce()

    // main process pushes the downloaded state → restart button
    push(state({ status: "downloaded", file: "/u/x.dmg" }))
    const install = getByTestId("update-install")
    expect(install.textContent).toMatch(/Restart to update/)
    await act(async () => {
      fireEvent.click(install)
    })
    expect(b.installUpdate).toHaveBeenCalledOnce()
  })

  it("shows download progress", async () => {
    const { push } = installBridge(state({ status: "available" }))
    const { getByText } = render(createElement(UpdateBanner))
    await act(async () => {})
    push(state({ status: "downloading", progress: 42 }))
    expect(getByText(/42%/)).toBeTruthy()
  })

  it("dismiss hides an available update", async () => {
    installBridge(state({ status: "available" }))
    const { getByTestId, queryByTestId } = render(createElement(UpdateBanner))
    await act(async () => {})
    fireEvent.click(getByTestId("update-dismiss"))
    expect(queryByTestId("update-banner")).toBeNull()
  })
})
