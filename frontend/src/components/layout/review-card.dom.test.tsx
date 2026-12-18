/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
/* ReviewCard — the survey prompt above the Help pill. No built-in
 * set: it renders only an admin-published prompt; Cancel registers a
 * permanent dismiss on the user's Firestore doc, "Remind me later" a
 * 24h snooze — both via dismissReviewPrompt. */

import { describe, it, expect, afterEach, beforeEach, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"

vi.mock("@/lib/firebase", () => ({
  firebaseIdToken: () => Promise.resolve("tok"),
}))
vi.mock("@/lib/ws", () => ({ subscribeWs: () => () => {} }))

import { ReviewCard } from "./review-card"
import { api } from "@/lib/api"

const PROMPT = {
  id: "survey-42",
  title: "Robot survey",
  questions: [
    { id: "rating", kind: "rating" as const, prompt: "Rate the studio" },
    {
      id: "robot",
      kind: "choice" as const,
      prompt: "Which robot first?",
      options: ["Arm", "Plate reader"],
    },
    { id: "notes", kind: "text" as const, prompt: "Anything else?" },
  ],
}

beforeEach(() => {
  localStorage.clear()
  vi.useFakeTimers({ shouldAdvanceTime: true })
  vi.spyOn(api, "labsReviewPrompt").mockResolvedValue({ prompt: PROMPT })
  vi.spyOn(api, "dismissReviewPrompt").mockResolvedValue({ ok: true })
  vi.spyOn(api, "getSetting").mockResolvedValue({
    key: "ui.review.state",
    scope: "user",
    value: null,
  })
  vi.spyOn(api, "setSetting").mockResolvedValue(undefined as never)
})
afterEach(() => {
  vi.useRealTimers()
  cleanup()
  vi.restoreAllMocks()
})

const appear = async () => {
  // the prompt fetch is async — flush it so this mount's show-delay
  // timer is armed before time advances
  await act(async () => {})
  await act(async () => {
    vi.advanceTimersByTime(4500)
  })
  return screen.findByText("Robot survey")
}

describe("review card", () => {
  it("shows the admin-published prompt with all question kinds", async () => {
    render(<ReviewCard />)
    await appear()
    expect(api.labsReviewPrompt).toHaveBeenCalledWith("tok")
    expect(screen.getByText("Rate the studio")).toBeTruthy()
    expect(screen.getByText("Which robot first?")).toBeTruthy()
    expect(screen.getByText("Anything else?")).toBeTruthy()
  })

  it("renders nothing when no prompt is published", async () => {
    vi.mocked(api.labsReviewPrompt).mockResolvedValue({ prompt: null })
    const { container } = render(<ReviewCard />)
    await act(async () => {
      vi.advanceTimersByTime(4500)
    })
    expect(container.childElementCount).toBe(0)
  })

  it("renders nothing when the prompt fetch fails", async () => {
    vi.mocked(api.labsReviewPrompt).mockRejectedValue(new Error("boom"))
    const { container } = render(<ReviewCard />)
    await act(async () => {
      vi.advanceTimersByTime(4500)
    })
    expect(container.childElementCount).toBe(0)
  })

  it("requires rating + choice answers before submit", async () => {
    render(<ReviewCard />)
    await appear()
    const submit = screen.getByRole("button", { name: "Submit" })
    expect(submit).toHaveProperty("disabled", true)
    fireEvent.click(screen.getByRole("button", { name: "4 stars" }))
    fireEvent.click(screen.getByText("Arm"))
    expect(submit).toHaveProperty("disabled", false)
  })

  it("submit files the answers and retires the prompt", async () => {
    const submit = vi
      .spyOn(api, "submitReviewResponse")
      .mockResolvedValue({ ok: true, id: "r1" })
    render(<ReviewCard />)
    await appear()
    fireEvent.click(screen.getByRole("button", { name: "5 stars" }))
    fireEvent.click(screen.getByText("Arm"))
    fireEvent.click(screen.getByRole("button", { name: "Submit" }))
    await vi.waitFor(() =>
      expect(submit).toHaveBeenCalledWith(
        "survey-42",
        expect.objectContaining({ rating: 5, robot: "Arm" }),
        "tok"
      )
    )
    expect(localStorage.getItem("sorcery-review-state.anon")).toContain(
      "submitted"
    )
  })

  it("Cancel registers a dismiss on the user doc and stays hidden", async () => {
    render(<ReviewCard />)
    await appear()
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
    expect(screen.queryByText("Robot survey")).toBeNull()
    await vi.waitFor(() =>
      expect(api.dismissReviewPrompt).toHaveBeenCalledWith(
        "survey-42",
        "dismiss",
        "tok"
      )
    )

    // days later — a cancelled prompt never comes back
    vi.setSystemTime(Date.now() + 7 * 24 * 60 * 60 * 1000)
    render(<ReviewCard />)
    await act(async () => {
      vi.advanceTimersByTime(4500)
    })
    expect(screen.queryByText("Robot survey")).toBeNull()
  })

  it("Remind me later snoozes for the day and returns tomorrow", async () => {
    const { unmount } = render(<ReviewCard />)
    await appear()
    fireEvent.click(screen.getByRole("button", { name: "Remind me later" }))
    expect(screen.queryByText("Robot survey")).toBeNull()
    await vi.waitFor(() =>
      expect(api.dismissReviewPrompt).toHaveBeenCalledWith(
        "survey-42",
        "snooze",
        "tok"
      )
    )
    unmount()

    // same day — stays hidden
    const remount = render(<ReviewCard />)
    vi.advanceTimersByTime(4500)
    expect(screen.queryByText("Robot survey")).toBeNull()
    remount.unmount()

    // next day — back again
    vi.setSystemTime(Date.now() + 24 * 60 * 60 * 1000)
    render(<ReviewCard />)
    await appear()
  })

  it("a new prompt id re-asks even after dismissing an old one", async () => {
    render(<ReviewCard />)
    await appear()
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }))

    vi.mocked(api.labsReviewPrompt).mockResolvedValue({
      prompt: { ...PROMPT, id: "survey-43" },
    })
    vi.setSystemTime(Date.now() + 24 * 60 * 60 * 1000)
    render(<ReviewCard />)
    await appear()
  })
})
