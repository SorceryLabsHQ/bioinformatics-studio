/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, render, screen } from "@testing-library/react"

const mocks = vi.hoisted(() => ({
  health: vi.fn(() => Promise.resolve({ ok: true })),
  me: vi.fn(),
  authMode: vi.fn(() => Promise.resolve({
    desktop: true, signup: false, auth_mode: "firebase",
    firebase: true, labs_url: "https://labs.example.com",
  })),
}))

vi.mock("@/lib/api", async (importOriginal) => {
  const orig = await importOriginal<typeof import("@/lib/api")>()
  return {
    ...orig,
    api: { ...orig.api, health: mocks.health, me: mocks.me, authMode: mocks.authMode },
  }
})

vi.mock("@/lib/firebase", () => ({
  firebaseReady: true,
  signInWithProvider: vi.fn(),
  discardFirebaseUser: vi.fn(),
}))

import { authToken } from "@/lib/api"
import { useAuth } from "@/stores/auth"
import { LoginPage } from "./login-page"

beforeEach(() => {
  cleanup()
  vi.clearAllMocks()
  localStorage.clear()
  useAuth.setState({ status: "anon", user: null })
  authToken.clear()
})

describe("LoginPage (firebase-only)", () => {
  it("renders the provider buttons", () => {
    render(<LoginPage />)
    expect(screen.getByText("Continue with Google")).toBeTruthy()
    expect(screen.getByText("Continue with GitHub")).toBeTruthy()
  })

  it("has no username or password inputs — manual sign-in is gone", () => {
    const { container } = render(<LoginPage />)
    expect(container.querySelector('input[name="username"]')).toBeNull()
    expect(container.querySelector('input[type="password"]')).toBeNull()
  })

  it("points account creation at Sorcery Labs, not a local form", () => {
    render(<LoginPage />)
    expect(screen.getByText(/Create one/i)).toBeTruthy()
    expect(screen.queryByText(/local account/i)).toBeNull()
  })
})
