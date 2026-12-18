/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
/* metered re-arm — a free-plan chat holding a metered model (picked
   while paid, or before the entitlement resolved) re-arms to the first
   runnable row; never fires while the plan is still loading, never
   fires for paid users, never clobbers a free/unflagged pick. */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, render, waitFor } from "@testing-library/react"
import { meteredRearmTarget, useMeteredRearm } from "./metered-rearm"
import { useChat } from "@/stores/chat"
import type { AgentModelInfo } from "@/lib/api"

const CATALOG: AgentModelInfo[] = [
  { name: "gateway:deepseek-v4", provider: "gateway", free: false },
  { name: "qwen3", provider: "ollama", free: true },
  { name: "bare-local-tag" },
]

beforeEach(cleanup)

/* the store is module-level — snapshot the pieces the hook touches and
 * restore them after each test */
let saved: { models: AgentModelInfo[]; setModel: unknown }
beforeEach(() => {
  saved = {
    models: useChat.getState().models,
    setModel: useChat.getState().setModel,
  }
})
afterEach(() => {
  useChat.setState({ models: saved.models, setModel: saved.setModel as never })
})

function Harness(props: {
  armed: string | null
  freePlan: boolean
  resolved: boolean
}) {
  useMeteredRearm("sess-1", props.armed, props.freePlan, props.resolved)
  return null
}

function spyOnSetModel() {
  const spy = vi.fn().mockResolvedValue(undefined)
  useChat.setState({ setModel: spy as never })
  return spy
}

describe("meteredRearmTarget", () => {
  it("metered armed model → first runnable row", () => {
    expect(meteredRearmTarget(CATALOG, "gateway:deepseek-v4")).toBe("qwen3")
  })
  it("unflagged rows count as runnable when nothing free exists", () => {
    const models: AgentModelInfo[] = [
      { name: "metered", free: false },
      { name: "bare-local-tag" },
    ]
    expect(meteredRearmTarget(models, "metered")).toBe("bare-local-tag")
  })
  it("free or unflagged armed rows are left alone", () => {
    expect(meteredRearmTarget(CATALOG, "qwen3")).toBeNull()
    expect(meteredRearmTarget(CATALOG, "bare-local-tag")).toBeNull()
    expect(meteredRearmTarget(CATALOG, "unknown-model")).toBeNull()
    expect(meteredRearmTarget(CATALOG, null)).toBeNull()
  })
  it("no runnable row → null (armed stays, sends error honestly)", () => {
    const models: AgentModelInfo[] = [
      { name: "metered", free: false },
      { name: "metered-2", free: false },
    ]
    expect(meteredRearmTarget(models, "metered")).toBeNull()
  })
})

describe("useMeteredRearm", () => {
  it("resolved free plan + metered armed → re-arms to the free row", async () => {
    useChat.setState({ models: CATALOG })
    const spy = spyOnSetModel()
    render(<Harness armed="gateway:deepseek-v4" freePlan resolved />)
    await waitFor(() =>
      expect(spy).toHaveBeenCalledWith("sess-1", "qwen3")
    )
  })

  it("never fires while the entitlement is still loading", async () => {
    useChat.setState({ models: CATALOG })
    const spy = spyOnSetModel()
    render(<Harness armed="gateway:deepseek-v4" freePlan resolved={false} />)
    await new Promise((r) => setTimeout(r, 30))
    expect(spy).not.toHaveBeenCalled()
  })

  it("never fires on a paid plan — the pro pick survives", async () => {
    useChat.setState({ models: CATALOG })
    const spy = spyOnSetModel()
    render(<Harness armed="gateway:deepseek-v4" freePlan={false} resolved />)
    await new Promise((r) => setTimeout(r, 30))
    expect(spy).not.toHaveBeenCalled()
  })

  it("never fires for a free/unflagged armed model", async () => {
    useChat.setState({ models: CATALOG })
    const spy = spyOnSetModel()
    render(<Harness armed="qwen3" freePlan resolved />)
    await new Promise((r) => setTimeout(r, 30))
    expect(spy).not.toHaveBeenCalled()
  })

  it("one attempt per (session, model) — a failed patch does not loop", async () => {
    useChat.setState({ models: CATALOG })
    const spy = spyOnSetModel()
    const { rerender } = render(
      <Harness armed="gateway:deepseek-v4" freePlan resolved />
    )
    await waitFor(() => expect(spy).toHaveBeenCalledTimes(1))
    /* the patch never lands (session.model stays metered) and a models
     * refresh re-runs the effect — still no second attempt */
    useChat.setState({ models: [...CATALOG] })
    rerender(<Harness armed="gateway:deepseek-v4" freePlan resolved />)
    await new Promise((r) => setTimeout(r, 30))
    expect(spy).toHaveBeenCalledTimes(1)
  })

  it("no runnable fallback → no call", async () => {
    useChat.setState({
      models: [{ name: "gateway:deepseek-v4", free: false }],
    })
    const spy = spyOnSetModel()
    render(<Harness armed="gateway:deepseek-v4" freePlan resolved />)
    await new Promise((r) => setTimeout(r, 30))
    expect(spy).not.toHaveBeenCalled()
  })
})
