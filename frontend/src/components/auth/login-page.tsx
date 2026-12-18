/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useEffect, useState, type CSSProperties } from "react"
import {
  Loader2, LogIn, Server, TriangleAlert, CircleUserRound,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { api, ApiError, authToken, backendUrl, tunActive } from "@/lib/api"
import { LABS_URL } from "@/lib/config"
import { track } from "@/lib/posthog"
import { useAuth } from "@/stores/auth"
import { clearTunCreds, parseTunUrl, trustedBackends, tunCode } from "@/lib/tun"
import {
  discardFirebaseUser,
  firebaseIdToken,
  firebaseReady,
  signInAnonymous,
  signInWithProvider,
  type FirebaseProvider,
} from "@/lib/firebase"
import {
  GitHubIcon,
  GoogleIcon,
} from "@/components/auth/provider-icons"

/* Full-screen auth gate — Sorcery account (Firebase) sign-in only.
 * Accounts are created on Sorcery Labs (Firestore users/{uid} is the
 * canonical profile); a firebase sign-in with no Labs doc bounces there
 * via labs_account_required. Firebase token verify is public-cert only —
 * nothing secret ships in the app.
 *
 * Type follows the Sorcery-Studio family — Archivo for UI
 * and the wordmark (the editorial base style). */

export function LoginPage() {
  const loginFirebase = useAuth((s) => s.loginFirebase)
  const loginGuest = useAuth((s) => s.loginGuest)
  const loginPair = useAuth((s) => s.loginPair)
  const guestEnabled = useAuth((s) => s.guestEnabled)
  const [fbMode, setFbMode] = useState<"signin" | "signup">("signin")
  const [err, setErr] = useState<unknown>(null)
  const [busy, setBusy] = useState(false)
  const [serverUp, setServerUp] = useState<boolean | null>(null)
  const [pairing, setPairing] = useState(
    () => !!(tunCode.get() && tunActive())
  )
  /* Sorcery account creation lives on Labs — the backend reports its
   * origin via /api/auth/mode and bounces firebase sign-ins that have
   * no Labs users/{uid} doc with labs_account_required + a signup_url */
  const [labsUrl, setLabsUrl] = useState<string | null>(null)
  const [labsRequired, setLabsRequired] = useState<string | null>(null)
  /* custom backend override — lets a user point this window at a
   * tunneled/team Sorcery backend BEFORE signing in (the override
   * already exists for Settings → Integrations, but that surface is
   * post-auth). Empty input = back to the served backend. */
  const [showBackend, setShowBackend] = useState(false)
  const [backendInput, setBackendInput] = useState(() => backendUrl.get() ?? "")
  const activeBackend = backendUrl.get()

  /* Backend reachability — /health is unauthenticated. A dead server
   * otherwise surfaces only as a bare fetch TypeError (or a proxy 500
   * in dev) with no readable detail; poll fast while down, slow while up. */
  useEffect(() => {
    let live = true
    const ping = async () => {
      /* a tunnel link needs a credential to attach — with no share code
       * and no firebase session there's nothing to probe, and every
       * attempt 502s (sign-in itself mints the credential) */
      if (
        tunActive() && !tunCode.get() &&
        !(await firebaseIdToken().catch(() => null))
      ) return
      try {
        await api.health()
        if (live) setServerUp(true)
      } catch {
        if (live) setServerUp(false)
      }
    }
    void ping()
    const t = setInterval(ping, serverUp === false ? 3000 : 15000)
    return () => {
      live = false
      clearInterval(t)
    }
  }, [serverUp])

  /* /api/auth/mode is public — reports the Sorcery Labs origin account
   * creation lives on. Firebase sign-ins with no Labs users/{uid} doc
   * bounce there via labs_account_required + a signup_url. */
  useEffect(() => {
    let live = true
    api.authMode()
      .then((m) => {
        if (live) setLabsUrl(m.labs_url ?? null)
      })
      .catch(() => {})
    return () => {
      live = false
    }
  }, [])

  /* A pasted tunnel link carrying ?code=<share code> self-signs:
   * attach with the code, then redeem it for a session as the user who
   * minted it (/api/remote/pair — the code IS the credential). Burned
   * or expired codes drop back to the normal sign-in surface. */
  useEffect(() => {
    const code = tunCode.get()
    if (!code || !tunActive()) return
    loginPair(code)
      .catch((e) => {
        tunCode.set(null)
        setErr(e)
      })
      .finally(() => setPairing(false))
  }, [loginPair])

  /* The gate needs a configured Firebase client — a deployment without
   * VITE_FIREBASE_* has no sign-in surface at all, so say so instead of
   * rendering a blank card. */
  const showFirebase = firebaseReady

  /* 403 + detail.code "labs_account_required" — the Firebase identity
   * is real but there's no Sorcery Labs users/{uid} doc behind it.
   * Returns the Labs signup URL to send the user to, else null. */
  const labsSignupFor = (e: unknown): string | null => {
    if (!(e instanceof ApiError) || e.status !== 403) return null
    const d = e.data?.detail
    if (typeof d !== "object" || d === null) return null
    const detail = d as { code?: string; signup_url?: string }
    if (detail.code !== "labs_account_required") return null
    return detail.signup_url ?? labsUrl ?? `${LABS_URL}/login`
  }

  /* sign-in denied because there's no Labs account — drop the orphan
   * Firebase auth user (so Labs' own signup can reuse the email) and
   * point the user at Labs to create the account properly */
  const handleFirebaseErr = (e: unknown) => {
    const url = labsSignupFor(e)
    if (url) {
      setLabsRequired(url)
      void discardFirebaseUser()
      return true
    }
    return false
  }

  /* Point the whole app at a different backend, then reload — sockets,
   * buffers and any cached session all re-target at once (same pattern
   * as Settings → Integrations). The session token is per-backend, so
   * drop it: the user signs in fresh on the new server.
   *
   * A /tun/<device_id> link is a sorcery-relay tunnel, not an HTTP
   * backend — api.ts detects it and runs the WS tunnel transport
   * (lib/tun.ts). A trailing ?code=<share code> is the attach +
   * redeem credential; it's stored separately and stripped from the
   * URL so it never rides in every request's address bar history. */
  const connectBackend = () => {
    const trimmed = backendInput.trim()
    if (trimmed && !/^https?:\/\//.test(trimmed)) return
    try {
      const u = new URL(trimmed)
      if (/^\/tun\/[A-Za-z0-9_-]+\/?$/.test(u.pathname)) {
        const clean = `${u.origin}${u.pathname.replace(/\/+$/, "")}`
        if (!parseTunUrl(clean)) {
          setErr("tunnel links must be https — ws:// is loopback dev only")
          return
        }
        tunCode.set(u.searchParams.get("code"))
        backendUrl.set(clean)
        authToken.clear()
        location.reload()
        return
      }
    } catch { /* not a URL — the http(s) check above already ran */ }
    backendUrl.set(trimmed || null)
    authToken.clear()
    location.reload()
  }

  const provider = async (p: FirebaseProvider) => {
    if (busy) return
    /* A pasted backend link is user-chosen, but the token it harvests
     * is real — confirm the destination once per backend before the
     * id_token ever leaves the device. */
    if (activeBackend && !trustedBackends.has(activeBackend)) {
      const ok = window.confirm(
        `Sign in to\n\n    ${activeBackend}\n\n` +
        `Your Sorcery identity is sent to that server. ` +
        `Only continue if you trust it.`
      )
      if (!ok) return
      trustedBackends.add(activeBackend)
    }
    setBusy(true)
    setErr(null)
    setLabsRequired(null)
    try {
      await loginFirebase(await signInWithProvider(p))
    } catch (e) {
      track("login_failed", { via: "provider" })
      if (!handleFirebaseErr(e)) setErr(e)
    } finally {
      setBusy(false)
    }
  }

  /* standalone skip-login — Firebase anonymous auth first (each guest
   * gets their own uid → own account/data); when the anonymous provider
   * isn't enabled or Firebase isn't configured, the backend falls back
   * to the shared local guest account. Only offered when
   * /api/auth/mode reports guest:true (desktop edition). */
  const guest = async () => {
    if (busy) return
    setBusy(true)
    setErr(null)
    setLabsRequired(null)
    try {
      let idToken: string | undefined
      if (firebaseReady) {
        try {
          idToken = await signInAnonymous()
        } catch {
          /* anonymous provider disabled / emulator quirks — the
           * shared-guest fallback still gets the user in */
        }
      }
      await loginGuest(idToken)
    } catch (e) {
      track("login_failed", { via: "guest" })
      setErr(e)
    } finally {
      setBusy(false)
    }
  }

  const msg = (() => {
    if (typeof err === "string") return err
    if (err instanceof Error && "code" in err) {
      // FirebaseError — auth/invalid-credential, auth/email-already-in-use…
      const code = (err as { code?: string }).code ?? ""
      if (code.startsWith("auth/"))
        return err.message.replace(/^Firebase:\s*/, "").replace(/\s*\(auth.*$/, "")
    }
    if (!(err instanceof ApiError))
      return err ? "server unreachable — is the backend running?" : null
    if (err.status >= 500)
      return `server error (HTTP ${err.status}) — the backend may be down`
    // FastAPI 422s return detail as an array of objects — stringify
    // safely instead of rendering "[object Object]"
    // typed `unknown`, not `string` — FastAPI 422 detail is an array
    // of objects, so a string-only type would narrow the guard to never
    const d: unknown = err.data?.detail
    if (typeof d === "string") return d
    if (Array.isArray(d))
      return d.map((x) => x?.msg ?? String(x)).join("; ")
    return err.message || "sign in failed"
  })()

  /* The gate is always light — the art is a fixed asset, so the card is
   * pinned to the light palette locally (vars scoped to this subtree;
   * the app theme itself is untouched). */
  const light: CSSProperties = {
    // @ts-expect-error CSS custom properties
    "--background": "oklch(1 0 0)",
    "--foreground": "oklch(0.145 0 0)",
    "--card": "oklch(1 0 0)",
    "--card-foreground": "oklch(0.145 0 0)",
    "--primary": "oklch(0.205 0 0)",
    "--primary-foreground": "oklch(0.985 0 0)",
    "--secondary": "oklch(0.97 0 0)",
    "--secondary-foreground": "oklch(0.205 0 0)",
    "--muted": "oklch(0.97 0 0)",
    "--muted-foreground": "oklch(0.556 0 0)",
    "--accent": "oklch(0.97 0 0)",
    "--accent-foreground": "oklch(0.205 0 0)",
    "--destructive": "oklch(0.577 0.245 27.325)",
    "--border": "oklch(0.922 0 0)",
    "--input": "oklch(0.922 0 0)",
    "--ring": "oklch(0.708 0 0)",
    colorScheme: "light",
  }

  return (
    <div
      className="relative flex h-full w-full items-center justify-center overflow-hidden"
      style={light}
    >
      {/* PAGE BACKDROP — plain light wash (the gate is pinned light) */}
      <div aria-hidden className="absolute inset-0 bg-background" />

      {/* card — left art panel + right form */}
      <div className="relative flex w-[720px] max-w-[92vw] overflow-hidden rounded-2xl bg-card text-card-foreground shadow-2xl ring-1 ring-foreground/10">
        {/* BRAND PANEL — the wordmark on a cream field, matching the
            app icon. Hidden on narrow screens so the form stays usable. */}
        <div
          aria-hidden
          className="relative hidden w-[46%] shrink-0 items-center justify-center sm:flex"
          style={{ background: "#f4f0e6" }}
        >
          <img
            src="/logo.svg"
            alt=""
            className="w-[78%] select-none"
            draggable={false}
          />
        </div>

        {/* form side */}
        <div className="flex min-w-0 flex-1 flex-col justify-center gap-6 p-8 sm:p-10">
          <div className="flex flex-col gap-1">
            <div className="font-serif text-[30px] leading-tight tracking-tight">
              Console
            </div>
          </div>

          {pairing && (
            <div className="flex items-center justify-center gap-2 rounded-md border border-border bg-accent/50 px-3 py-3 text-[12.5px] text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" />
              Connecting to the shared studio…
            </div>
          )}

          {showFirebase && (
            <div className="flex w-full flex-col gap-3">
              {fbMode === "signup" ? (
                /* Sorcery accounts are only created on Labs — Firestore
                 * users/{uid} is the canonical profile the backend
                 * gates on. No Google button, no email form here: both
                 * are sign-IN actions that mint a Firebase user Labs
                 * doesn't know (→ labs_account_required + orphan). */
                <div className="flex w-full flex-col gap-3">
                  <p className="text-[12.5px] leading-relaxed text-muted-foreground">
                    Sorcery accounts are created on Sorcery Labs — your
                    profile lives there and follows you here.
                  </p>
                  <Button
                    type="button"
                    className="h-10 w-full gap-2"
                    data-track="login-via-labs"
                    onClick={() =>
                      window.open(
                        `${labsUrl ?? LABS_URL}/login`,
                        "_blank",
                        "noopener"
                      )
                    }
                  >
                    <LogIn className="h-4 w-4" />
                    Create account on Sorcery Labs
                  </Button>
                  <button
                    type="button"
                    onClick={() => {
                      setFbMode("signin")
                      setErr(null)
                    }}
                    className="mt-1 text-center text-[12px] leading-relaxed text-muted-foreground transition-colors hover:text-foreground"
                  >
                    Already have a Sorcery account?{" "}
                    <span className="font-medium text-foreground underline underline-offset-2">
                      Sign in
                    </span>
                  </button>
                </div>
              ) : (
              <>
              {(
                [
                  ["google", "Continue with Google", GoogleIcon],
                  ["github", "Continue with GitHub", GitHubIcon],
                ] as [FirebaseProvider, string, typeof GoogleIcon][]
              ).map(([p, label, Icon]) => (
                <Button
                  key={p}
                  type="button"
                  variant="outline"
                  className="h-10 w-full gap-2"
                  disabled={busy || serverUp === false}
                  data-track="login-provider"
                  onClick={() => void provider(p)}
                >
                  {busy ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Icon className="h-4 w-4" />
                  )}
                  {label}
                </Button>
              ))}

                <button
                  type="button"
                  onClick={() => {
                    setFbMode("signup")
                    setErr(null)
                  }}
                  className="mt-1 text-center text-[12px] leading-relaxed text-muted-foreground transition-colors hover:text-foreground"
                >
                  Don&apos;t have a Sorcery account?{" "}
                  <span className="font-medium text-foreground underline underline-offset-2">
                    Create one
                  </span>
                </button>
              </>
              )}
            </div>
          )}


          {/* standalone skip-login — desktop edition only (guestEnabled
              comes from /api/auth/mode). Sits below the account buttons
              so real sign-in stays the primary path. */}
          {guestEnabled && (
            <Button
              type="button"
              variant="outline"
              className="h-10 w-full gap-2"
              disabled={busy || serverUp === false}
              data-track="login-guest"
              onClick={() => void guest()}
            >
              {busy ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <CircleUserRound className="h-4 w-4" />
              )}
              Continue with a guest account
            </Button>
          )}

          {!showFirebase && (
            <div className="rounded-md border border-yellow-500/40 bg-yellow-500/10 px-3 py-2 text-center text-[12px] leading-relaxed text-yellow-600">
              sign-in isn&apos;t configured on this deployment — the
              Firebase client keys are missing.
            </div>
          )}

          {serverUp === false && (
            <div className="flex items-center justify-center gap-1.5 rounded-md border border-yellow-500/40 bg-yellow-500/10 px-2 py-1.5 text-[12px] text-yellow-600 dark:text-yellow-500">
              <TriangleAlert className="h-3.5 w-3.5 shrink-0" />
              <span>server not reachable — retrying…</span>
            </div>
          )}
          {labsRequired && (
            <div className="rounded-md border border-border bg-accent/50 px-3 py-2.5 text-center text-[12px] leading-relaxed text-muted-foreground">
              That sign-in isn&apos;t linked to a Sorcery Labs account.{" "}
              <a
                href={labsRequired}
                target="_blank"
                rel="noreferrer"
                className="font-medium text-foreground underline underline-offset-2"
              >
                Create one on the Sorcery Labs login page
              </a>
              , then sign in here.
            </div>
          )}
          {msg && (
            <div role="alert" className="text-center text-[12px] text-destructive">
              {msg}
            </div>
          )}

          {/* custom backend — tunnel/team server. The override lives in
              localStorage and apiBase()/wsBase() honor it on every
              request, so sign-in below lands on that backend. */}
          {activeBackend && (
            <div className="flex items-center justify-center gap-2 rounded-md border border-border bg-accent/50 px-3 py-2 text-[11.5px] text-muted-foreground">
              <Server className="h-3.5 w-3.5 shrink-0" />
              <span className="min-w-0 truncate font-mono" title={activeBackend}>
                {activeBackend}
              </span>
              {parseTunUrl(activeBackend) && (
                <span className="shrink-0 rounded bg-secondary px-1.5 py-0.5 text-[10px] font-medium">
                  tunnel
                </span>
              )}
              <button
                type="button"
                onClick={() => {
                  backendUrl.set(null)
                  clearTunCreds()
                  authToken.clear()
                  location.reload()
                }}
                className="shrink-0 font-medium text-foreground underline underline-offset-2"
              >
                reset
              </button>
            </div>
          )}
          {showBackend || activeBackend ? (
            <div className="flex flex-col gap-2">
              <div className="flex gap-2">
                <Input
                  value={backendInput}
                  onChange={(e) => setBackendInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") connectBackend()
                  }}
                  placeholder="https://backend… or relay…/tun/<id>"
                  className="h-9 font-mono text-xs"
                  aria-label="Backend server URL"
                />
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-9 shrink-0"
                  disabled={
                    !!backendInput.trim() &&
                    !/^https?:\/\//.test(backendInput.trim())
                  }
                  onClick={connectBackend}
                >
                  {activeBackend ? "Reconnect" : "Connect"}
                </Button>
              </div>
              {backendInput.trim() &&
                !/^https?:\/\//.test(backendInput.trim()) && (
                <p className="text-center text-[11.5px] text-destructive">
                  Must be a full http(s) URL
                </p>
              )}
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setShowBackend(true)}
              className="text-center text-[12px] leading-relaxed text-muted-foreground transition-colors hover:text-foreground"
            >
              Connect to a different backend
            </button>
          )}

          {/* brand footer — mirrors the reference's small mark + tagline */}
          <div className="mt-2 flex items-baseline justify-center gap-2 text-muted-foreground">
            <span className="whitespace-nowrap font-serif text-[14px] text-foreground">
              sorcery-studio
            </span>
            <span className="text-[10px]">
              Reproducible bioinformatics, run by hand.
            </span>
          </div>
        </div>
      </div>
    </div>
  )
}
