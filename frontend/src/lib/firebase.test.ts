/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  auth: {
    currentUser: null as null | { getIdToken: ReturnType<typeof vi.fn> },
    authStateReady: vi.fn(() => Promise.resolve()),
    signOut: vi.fn(() => Promise.resolve()),
  },
}))

vi.mock("firebase/app", () => ({
  getApps: vi.fn(() => [{}]),
  initializeApp: vi.fn(),
}))

vi.mock("firebase/auth", () => ({
  connectAuthEmulator: vi.fn(),
  getAuth: vi.fn(() => mocks.auth),
  GithubAuthProvider: vi.fn(),
  GoogleAuthProvider: vi.fn(function GoogleAuthProvider(this: {
    setCustomParameters: ReturnType<typeof vi.fn>
  }) {
    this.setCustomParameters = vi.fn()
  }),
  signInWithPopup: vi.fn(),
}))

async function loadModule() {
  vi.stubEnv("VITE_FIREBASE_API_KEY", "test-key")
  vi.stubEnv("VITE_FIREBASE_PROJECT_ID", "test-project")
  vi.stubEnv("VITE_FIREBASE_APP_ID", "test-app")
  return import("./firebase")
}

beforeEach(() => {
  vi.resetModules()
  vi.clearAllMocks()
  vi.unstubAllEnvs()
  mocks.auth.currentUser = null
  mocks.auth.authStateReady.mockResolvedValue(undefined)
  mocks.auth.signOut.mockResolvedValue(undefined)
})

describe("firebaseIdToken dead credential cleanup", () => {
  it("signs out an emulator-invalid refresh token", async () => {
    const getIdToken = vi.fn().mockRejectedValue({ code: "auth/invalid-refresh-token" })
    mocks.auth.currentUser = { getIdToken }
    const { firebaseIdToken } = await loadModule()

    await expect(firebaseIdToken()).resolves.toBeNull()
    expect(mocks.auth.signOut).toHaveBeenCalledTimes(1)
  })

  it("does not sign out a transient network failure", async () => {
    const getIdToken = vi.fn().mockRejectedValue({ code: "auth/network-request-failed" })
    mocks.auth.currentUser = { getIdToken }
    const { firebaseIdToken } = await loadModule()

    await expect(firebaseIdToken()).resolves.toBeNull()
    expect(mocks.auth.signOut).not.toHaveBeenCalled()
  })

  it("clears a dead credential surfaced while restoring auth state", async () => {
    mocks.auth.authStateReady.mockRejectedValue({ code: "auth/user-token-expired" })
    const { firebaseIdToken } = await loadModule()

    await expect(firebaseIdToken()).resolves.toBeNull()
    expect(mocks.auth.signOut).toHaveBeenCalledTimes(1)
  })
})
