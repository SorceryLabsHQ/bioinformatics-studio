/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
/* VirtualRow — the long-chat memory bound. Rows far outside the
   viewport unmount into height-preserving placeholders; near rows
   render normally; unmeasured rows can never collapse (a 0px
   placeholder would corrupt scroll geometry). Driven through
   MessageList so the integration itself is what regresses. */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, render, screen } from "@testing-library/react"

const api = vi.hoisted(() => ({
  profile: vi.fn().mockResolvedValue({}),
}))
vi.mock("@/lib/api", () => ({
  api,
  /* the auth store reads these at module scope */
  authToken: { get: () => null, set: () => {}, clear: () => {} },
  TOKEN_KEY: "sorcery-token",
  ApiError: class ApiError extends Error {
    status = 0
  },
}))

import { MessageList } from "./message-list"
import type { AgentMessage } from "@/lib/api"

/* controllable stand-ins — happy-dom's own observers never fire
 * without real layout, so the collapse path can't be exercised
 * without driving the callbacks by hand */
class MockIO {
  static instances: MockIO[] = []
  cb: IntersectionObserverCallback
  elements = new Set<Element>()
  constructor(cb: IntersectionObserverCallback) {
    this.cb = cb
    MockIO.instances.push(this)
  }
  observe(el: Element) {
    this.elements.add(el)
  }
  unobserve(el: Element) {
    this.elements.delete(el)
  }
  disconnect() {
    this.elements.clear()
  }
  fire(isIntersecting: boolean) {
    for (const el of this.elements)
      this.cb(
        [{ isIntersecting, target: el } as IntersectionObserverEntry],
        this as unknown as IntersectionObserver
      )
  }
}

class MockRO {
  static instances: MockRO[] = []
  cb: ResizeObserverCallback
  elements = new Set<Element>()
  constructor(cb: ResizeObserverCallback) {
    this.cb = cb
    MockRO.instances.push(this)
  }
  observe(el: Element) {
    this.elements.add(el)
  }
  unobserve(el: Element) {
    this.elements.delete(el)
  }
  disconnect() {
    this.elements.clear()
  }
  fire() {
    for (const el of this.elements)
      this.cb(
        [{ target: el } as ResizeObserverEntry],
        this as unknown as ResizeObserver
      )
  }
}

const msg = (id: number, content: string): AgentMessage => ({
  id,
  session_id: "s1",
  role: "assistant",
  content,
  tool_calls: null,
  meta: null,
  created_at: "",
})

describe("VirtualRow", () => {
  beforeEach(() => {
    MockIO.instances = []
    MockRO.instances = []
    vi.stubGlobal("IntersectionObserver", MockIO)
    vi.stubGlobal("ResizeObserver", MockRO)
    /* happy-dom reports 0 for every layout box — measurement has to
     * see a height or the collapse guard (measured > 0) never opens */
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
      configurable: true,
      get() {
        return 80
      },
    })
  })
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    delete (HTMLElement.prototype as { offsetHeight?: number }).offsetHeight
  })

  it("far rows unmount their content behind a measured placeholder", () => {
    render(<MessageList messages={[msg(1, "the answer")]} />)
    expect(screen.getByText("the answer")).toBeTruthy()
    // first layout pass measures the row…
    act(() => MockRO.instances.forEach((ro) => ro.fire()))
    // …then the observer reports it far outside the viewport
    act(() => MockIO.instances.forEach((io) => io.fire(false)))
    expect(screen.queryByText("the answer")).toBeNull()
    // the placeholder holds the measured height so scroll geometry
    // never moves
    const holder = document.querySelector("[style*='height']")
    expect(holder).toBeTruthy()
    expect((holder as HTMLElement).style.height).toBe("80px")
  })

  it("content remounts when the row re-approaches the viewport", () => {
    render(<MessageList messages={[msg(1, "the answer")]} />)
    act(() => MockRO.instances.forEach((ro) => ro.fire()))
    act(() => MockIO.instances.forEach((io) => io.fire(false)))
    expect(screen.queryByText("the answer")).toBeNull()
    act(() => MockIO.instances.forEach((io) => io.fire(true)))
    expect(screen.getByText("the answer")).toBeTruthy()
  })

  it("an unmeasured row never collapses", () => {
    render(<MessageList messages={[msg(1, "the answer")]} />)
    // IO reports far BEFORE any RO measurement landed — the race
    // real browsers can hit on first paint
    act(() => MockIO.instances.forEach((io) => io.fire(false)))
    expect(screen.getByText("the answer")).toBeTruthy()
  })

  it("near rows render normally", () => {
    render(<MessageList messages={[msg(1, "the answer")]} />)
    act(() => MockRO.instances.forEach((ro) => ro.fire()))
    act(() => MockIO.instances.forEach((io) => io.fire(true)))
    expect(screen.getByText("the answer")).toBeTruthy()
  })
})

describe("VirtualRow — no observers (fallback)", () => {
  afterEach(() => cleanup())

  it("renders everything when the observers are unavailable", () => {
    /* happy-dom DOES carry the observers — strip them to pin the
     * no-support path old browsers and test environments take */
    vi.stubGlobal("IntersectionObserver", undefined)
    vi.stubGlobal("ResizeObserver", undefined)
    render(<MessageList messages={[msg(1, "the answer")]} />)
    expect(screen.getByText("the answer")).toBeTruthy()
    vi.unstubAllGlobals()
  })
})
