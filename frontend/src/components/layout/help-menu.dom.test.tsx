/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
/* HelpMenu — the floating Help pill opens a card whose four exits fan
 * out into sub-views: the tutorial submenu and the three mail forms —
 * question / feature / reach all file into users/{uid}/feedback so the
 * admin support inbox answers them (questions do NOT go to the agent). */

import { describe, it, expect, afterEach, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"

// a Firebase session exists so the feedback forms post to Labs
vi.mock("@/lib/firebase", () => ({
  firebaseIdToken: () => Promise.resolve("tok"),
}))

import { HelpMenu } from "./help-menu"
import { api } from "@/lib/api"
import { useUi } from "@/stores/ui"

afterEach(cleanup)

describe("help menu", () => {
  it("opens the card with a greeting and all four options", async () => {
    render(<HelpMenu />)
    fireEvent.click(screen.getByRole("button", { name: "Help" }))
    expect(await screen.findByText("How can we help?")).toBeTruthy()
    for (const label of [
      "Get Started",
      "Ask a question",
      "Request a feature or package",
      "Reach out",
    ])
      expect(screen.getByText(label)).toBeTruthy()
  })

  it("Get Started opens the tutorial submenu and starts a tutorial", async () => {
    render(<HelpMenu />)
    fireEvent.click(screen.getByRole("button", { name: "Help" }))
    fireEvent.click(await screen.findByText("Get Started"))
    fireEvent.click(await screen.findByText("Quick tour"))
    expect(useUi.getState().tourRequest?.id).toBe("quickstart")
    expect(screen.queryByText("How can we help?")).toBeNull()
  })

  it("the back crumb returns to the main menu", async () => {
    render(<HelpMenu />)
    fireEvent.click(screen.getByRole("button", { name: "Help" }))
    fireEvent.click(await screen.findByText("Ask a question"))
    fireEvent.click((await screen.findAllByText("Ask a question"))[0])
    expect(await screen.findByText("How can we help?")).toBeTruthy()
  })

  it("Ask a question files into the feedback mailbox, not the chat", async () => {
    const submit = vi
      .spyOn(api, "submitFeedback")
      .mockResolvedValue({ ok: true, id: "f1" })
    render(<HelpMenu />)
    fireEvent.click(screen.getByRole("button", { name: "Help" }))
    fireEvent.click(await screen.findByText("Ask a question"))
    fireEvent.change(
      await screen.findByPlaceholderText(/Ask about a feature/),
      { target: { value: "how do I pin a node?" } }
    )
    fireEvent.click(screen.getByRole("button", { name: "Send" }))
    await vi.waitFor(() =>
      expect(submit).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "question",
          message: "how do I pin a node?",
        }),
        "tok"
      )
    )
  })

  it("Reach out posts the text to the Labs feedback endpoint", async () => {
    const submit = vi
      .spyOn(api, "submitFeedback")
      .mockResolvedValue({ ok: true, id: "f1" })
    render(<HelpMenu />)
    fireEvent.click(screen.getByRole("button", { name: "Help" }))
    fireEvent.click(await screen.findByText("Reach out"))
    fireEvent.change(
      await screen.findByPlaceholderText(/Say hi/),
      { target: { value: "love the canvas" } }
    )
    fireEvent.click(screen.getByRole("button", { name: "Send" }))
    await vi.waitFor(() =>
      expect(submit).toHaveBeenCalledWith(
        expect.objectContaining({ kind: "reach", message: "love the canvas" }),
        "tok"
      )
    )
  })
})
