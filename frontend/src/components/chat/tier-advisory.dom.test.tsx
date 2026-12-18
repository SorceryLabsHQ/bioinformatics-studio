/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
/* TierAdvisory — shows for interpretation-intent drafts on free-tier
   models only; dismiss hides it for the session; never blocks send. */

import { beforeEach, describe, expect, it } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { TierAdvisory, interpretationIntent } from "./tier-advisory"

beforeEach(() => {
  cleanup()
  sessionStorage.clear()
})

describe("interpretationIntent", () => {
  it("flags result-judgement asks", () => {
    for (const t of [
      "did the model pass the qed threshold?",
      "is mord-482 a good candidate?",
      "what do these results mean?",
      "should i keep this compound?",
      "interpret the run output",
    ])
      expect(interpretationIntent(t), t).toBe(true)
  })
  it("ignores build/fetch/edit instructions", () => {
    for (const t of [
      "build a pipeline that docks these ligands",
      "fetch the fasta for P04637",
      "add a data node called smiles",
      "run the runbook",
      "rename the output file",
      "",
    ])
      expect(interpretationIntent(t), t).toBe(false)
  })
})

describe("TierAdvisory", () => {
  it("renders for free model + interpretation draft", () => {
    render(
      <TierAdvisory model="qwen3.5:0.8b" draft="did it pass the screen?" />
    )
    expect(screen.getByRole("note").textContent).toContain("free-tier")
  })
  it("hidden for paid models, non-intent drafts, empty draft", () => {
    const { rerender } = render(
      <TierAdvisory model={null} draft="did it pass?" />
    )
    expect(screen.queryByRole("note")).toBeNull()
    rerender(<TierAdvisory model="qwen3.5:0.8b" draft="build a flow" />)
    expect(screen.queryByRole("note")).toBeNull()
    rerender(<TierAdvisory model="qwen3.5:0.8b" draft="" />)
    expect(screen.queryByRole("note")).toBeNull()
  })
  it("dismiss hides it for the rest of the session", () => {
    render(
      <TierAdvisory model="qwen3.5:0.8b" draft="did it pass?" />
    )
    fireEvent.click(screen.getByLabelText("dismiss advisory"))
    expect(screen.queryByRole("note")).toBeNull()
    // a fresh mount in the same session stays dismissed
    render(
      <TierAdvisory model="qwen3.5:0.8b" draft="is it significant?" />
    )
    expect(screen.queryByRole("note")).toBeNull()
    // a different model is not covered by the dismissal
    render(<TierAdvisory model="tinyllama" draft="did it pass?" />)
    expect(screen.getByRole("note")).toBeTruthy()
  })
})
