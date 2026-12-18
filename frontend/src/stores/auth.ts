/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { create } from "zustand"
import { api, ApiError, authToken, TOKEN_KEY, type MeInfo } from "@/lib/api"
import { signOutFirebase } from "@/lib/firebase"
import { deviceKey, storeRelayCred } from "@/lib/tun"
import { resetUserStores } from "@/lib/user-scope"
import { refreshProfileSeed } from "@/components/user-avatar"

/* App-wide session state. `anon` renders the login page; `authed` renders
 * the workbench. A 401 anywhere in api.req() fires `sorcery:unauth` and
 * drops us back to anon — sessions are backend-verified (Bearer →
 * hub.db sessions_registry), the frontend only holds the token. */

type Edition = "desktop" | "server" | "teams" | "enterprise"

type AuthState = {
  status: "loading" | "anon" | "authed"
  user: MeInfo | null
  /* true when the backend is the desktop single-user worker
   * (SORCERY_DESKTOP) — the UI hides the whole admin surface there;
   * desktop has no admin concept, just local accounts */
  desktop: boolean
  /* product tier from /api/auth/mode — the admin console only renders
   * on teams/enterprise; server keeps the API but hides the panel */
  edition: Edition
  /* /api/auth/mode extras — firebase = a Sorcery account tier exists
   * (plan upsells are meaningful); labsUrl = where billing lives */
  firebaseEnabled: boolean
  labsUrl: string | null
  /* desktop edition only — the login page offers a credential-free
   * guest session (POST /api/auth/guest); server tiers never do */
  guestEnabled: boolean
  check: () => Promise<void>
  loginFirebase: (idToken: string) => Promise<void>
  loginGuest: (idToken?: string) => Promise<void>
  /** Pair-code sign-in over a remote-access tunnel — the link's code
   *  is the credential; the backend session rides as the user who
   *  minted the QR/share code. */
  loginPair: (code: string) => Promise<void>
  logout: () => Promise<void>
}

/* transient failures keep status:"loading" — poll slowly until the
 * backend comes back so a restart during page load doesn't leave the
 * spinner up forever */
let retryTimer: ReturnType<typeof setTimeout> | null = null
function scheduleRetry() {
  if (retryTimer) return
  retryTimer = setTimeout(() => {
    retryTimer = null
    if (useAuth.getState().status === "loading")
      void useAuth.getState().check()
  }, 5000)
}

const refreshMode = (set: (p: Partial<AuthState>) => void) =>
  api
    .authMode()
    .then((m) =>
      set({
        desktop: m.desktop,
        edition: m.edition ?? (m.desktop ? "desktop" : "server"),
        firebaseEnabled: m.firebase,
        labsUrl: m.labs_url ?? null,
        guestEnabled: m.guest ?? false,
      })
    )
    .catch(() => {})

export const useAuth = create<AuthState>((set) => ({
  status: authToken.get() ? "loading" : "anon",
  user: null,
  desktop: false,
  edition: "server",
  firebaseEnabled: false,
  labsUrl: null,
  guestEnabled: false,

  check: async () => {
    void refreshMode(set)
    if (!authToken.get()) return set({ status: "anon", user: null })
    try {
      const user = await api.me()
      set({ status: "authed", user })
    } catch (e) {
      // only an auth rejection drops the session — a network blip or a
      // backend 5xx must not clear the token (the user would be logged
      // out by a momentary hiccup and lose their session entirely)
      if (e instanceof ApiError && (e.status === 401 || e.status === 403)) {
        authToken.clear()
        set({ status: "anon", user: null })
        return
      }
      // stay in limbo — keep the token, retry until the backend is
      // back; never flash the login page over a live session
      set({ status: "loading" })
      scheduleRetry()
    }
  },

  loginFirebase: async (idToken) => {
    void refreshMode(set)
    const res = await api.firebaseLogin(idToken)
    if (useAuth.getState().user?.id !== res.user.id) resetUserStores()
    authToken.set(res.token)
    refreshProfileSeed()
    set({
      status: "authed",
      user: {
        id: res.user.id,
        username: res.user.app_username,
        is_admin: res.user.is_admin,
        session_id: res.session_id,
        firebase_uid: res.user.firebase_uid ?? null,
        auth_provider: res.user.auth_provider ?? null,
      },
    })
  },

  loginGuest: async (idToken) => {
    void refreshMode(set)
    const res = await api.guestLogin(idToken)
    if (useAuth.getState().user?.id !== res.user.id) resetUserStores()
    authToken.set(res.token)
    refreshProfileSeed()
    set({
      status: "authed",
      user: {
        id: res.user.id,
        username: res.user.app_username,
        is_admin: res.user.is_admin,
        session_id: res.session_id,
        firebase_uid: res.user.firebase_uid ?? null,
        auth_provider: res.user.auth_provider ?? null,
      },
    })
  },

  loginPair: async (code) => {
    void refreshMode(set)
    const key = await deviceKey()
    if (!key)
      throw new Error("this browser can't hold a pairing credential")
    const res = await api.remotePair(code, key.pub)
    // the redeemed relay_code is the durable re-dial credential —
    // persist it so reconnects survive the burned bootstrap code
    if (res.relay_code) storeRelayCred(res.relay_code, key)
    if (useAuth.getState().user?.id !== res.user.id) resetUserStores()
    authToken.set(res.token)
    refreshProfileSeed()
    set({
      status: "authed",
      user: {
        id: res.user.id,
        username: res.user.app_username,
        is_admin: res.user.is_admin,
        session_id: res.session_id,
        firebase_uid: res.user.firebase_uid ?? null,
        auth_provider: res.user.auth_provider ?? null,
      },
    })
  },

  logout: async () => {
    /* anonymous guests keep their Firebase session on logout — the
     * persisted anonymous uid IS their identity; signing out would
     * mint a stranger on the next guest click. Real accounts still
     * sign out so the next login starts clean. */
    const keepAnon = useAuth.getState().user?.auth_provider === "anonymous"
    await api.logout().catch(() => {})
    if (!keepAnon) await signOutFirebase()
    authToken.clear()
    resetUserStores()
    refreshProfileSeed()
    set({ status: "anon", user: null })
  },
}))

// a 401 on any api call bounces the whole app to login
if (typeof window !== "undefined") {
  window.addEventListener("sorcery:unauth", () =>
    useAuth.setState({ status: "anon", user: null })
  )
  /* authToken.get() reads localStorage LIVE — without this listener a
   * login/logout in another window silently flips who our API calls
   * authenticate as while the UI still shows the previous user. Token
   * removed → drop to anon; token swapped → re-verify and become the
   * new user (user.id change triggers resetUserStores + remount). */
  window.addEventListener("storage", (e) => {
    if (e.key !== TOKEN_KEY) return
    void useAuth.getState().check()
  })
}
