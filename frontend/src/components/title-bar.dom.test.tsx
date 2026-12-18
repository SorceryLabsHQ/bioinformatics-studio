/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest"
import { render, cleanup, fireEvent, act } from "@testing-library/react"
import { createElement } from "react"

import { TitleBar } from "./title-bar"
import type { UpdateState } from "./update-banner"

declare global {
  interface Window {
    sorceryDesktop?: {
      platform?: string
      downloadUpdate: () => Promise<UpdateState>
      installUpdate: () => Promise<boolean>
      checkForUpdates: () => Promise<UpdateState>
      getUpdateState: () => Promise<UpdateState>
      onUpdateStatus: (cb: (s: UpdateState) => void) => () => void
    }
  }
}

const state = (over: Partial<UpdateState> = {}): UpdateState => ({
  status: "idle",
  update: { version: "9.9.9" },
  file: null,
  progress: 0,
  error: null,
  ...over,
})

function installBridge(initial: UpdateState, platform = "darwin") {
  let listener: ((s: UpdateState) => void) | null = null
  const b = {
    platform,
    downloadUpdate: vi.fn(async () => state({ status: "downloading" })),
    installUpdate: vi.fn(async () => true),
    checkForUpdates: vi.fn(async () => initial),
    getUpdateState: vi.fn(async () => initial),
    onUpdateStatus: vi.fn((cb: (s: UpdateState) => void) => {
      listener = cb
      return () => { listener = null }
    }),
  }
  window.sorceryDesktop = b
  return { b, push: (s: UpdateState) => act(() => listener?.(s)) }
}

beforeEach(() => { delete window.sorceryDesktop })
afterEach(cleanup)

describe("TitleBar", () => {
  it("renders nothing off-darwin", async () => {
    installBridge(state({ status: "downloaded" }), "linux")
    const { container } = render(createElement(TitleBar))
    await act(async () => {})
    expect(container.querySelector("[data-testid=title-bar]")).toBeNull()
  })

  it("shows Update pill then Restart to update", async () => {
    const { b, push } = installBridge(state({ status: "available" }))
    const { getByTestId } = render(createElement(TitleBar))
    await act(async () => {})

    const dl = getByTestId("title-bar-update")
    expect(dl.textContent).toMatch(/v9\.9\.9/)
    await act(async () => { fireEvent.click(dl) })
    expect(b.downloadUpdate).toHaveBeenCalledOnce()

    push(state({ status: "downloaded", file: "/u/x.zip" }))
    const install = getByTestId("title-bar-install")
    expect(install.textContent).toMatch(/Restart to update/)
    await act(async () => { fireEvent.click(install) })
    expect(b.installUpdate).toHaveBeenCalledOnce()
  })

  it("renders the strip with no badge while idle", async () => {
    installBridge(state({ update: null }))
    const { getByTestId, queryByTestId } = render(createElement(TitleBar))
    await act(async () => {})
    expect(getByTestId("title-bar")).toBeTruthy()
    expect(queryByTestId("title-bar-install")).toBeNull()
  })
})
