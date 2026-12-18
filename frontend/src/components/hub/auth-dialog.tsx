/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useEffect, useState } from "react"
import { api, ApiError } from "@/lib/api"
import { firebaseIdToken } from "@/lib/firebase"
import { useHub } from "@/stores/hub"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"

/* Hub sign-in — separate from the app's login. The token pair lands in
 * the backend's SecretService; this dialog only ever sees a boolean.
 *
 * A user signed in with a Sorcery (Firebase) account gets a one-click
 * "Continue with Sorcery" — the registry verifies the same ID token the
 * app session already holds and claims their Labs username as the hub
 * namespace. The username/password form remains for local-auth hubs. */

function detailMessage(e: unknown): { text: string; signupUrl?: string } {
  if (e instanceof ApiError) {
    const d = e.data?.detail
    if (typeof d === "string") return { text: d }
    if (d && typeof d === "object") {
      const dd = d as { message?: unknown; signup_url?: unknown }
      return {
        text: typeof dd.message === "string" ? dd.message : e.message,
        signupUrl:
          typeof dd.signup_url === "string" ? dd.signup_url : undefined,
      }
    }
    return { text: e.message }
  }
  return { text: "Couldn't reach the registry" }
}

export function HubAuthDialog({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (v: boolean) => void
}) {
  const refreshStatus = useHub((s) => s.refreshStatus)
  const [mode, setMode] = useState<"login" | "register">("login")
  const [username, setUsername] = useState("")
  const [password, setPassword] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<{ text: string; signupUrl?: string } | null>(null)
  const [fbToken, setFbToken] = useState<string | null>(null)
  const [showLocal, setShowLocal] = useState(false)

  useEffect(() => {
    if (!open) return
    let live = true
    void firebaseIdToken().then((t) => {
      if (live) {
        setFbToken(t)
        setError(null)
      }
    })
    return () => {
      live = false
    }
  }, [open])

  const submit = async () => {
    if (!username.trim() || !password) return
    setBusy(true)
    setError(null)
    try {
      if (mode === "register") {
        await api.hubRegister(username.trim(), password)
      }
      await api.hubLogin(username.trim(), password)
      await refreshStatus()
      onOpenChange(false)
      setPassword("")
    } catch (e) {
      setError(detailMessage(e))
    } finally {
      setBusy(false)
    }
  }

  const submitFirebase = async () => {
    if (!fbToken) return
    setBusy(true)
    setError(null)
    try {
      await api.hubFirebase(fbToken)
      await refreshStatus()
      onOpenChange(false)
    } catch (e) {
      setError(detailMessage(e))
    } finally {
      setBusy(false)
    }
  }

  const errBlock = error && (
    <div className="text-xs text-destructive" role="alert">
      <p>{error.text}</p>
      {error.signupUrl && (
        <a
          href={error.signupUrl}
          target="_blank"
          rel="noreferrer"
          className="underline underline-offset-2"
        >
          Create one on Sorcery Labs
        </a>
      )}
    </div>
  )

  const localForm = (
    <form
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault()
        void submit()
      }}
    >
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="hub-user">Username</Label>
        <Input
          id="hub-user"
          autoFocus={!fbToken}
          autoComplete="username"
          value={username}
          onChange={(e) => setUsername(e.target.value)}
        />
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="hub-pass">Password</Label>
        <Input
          id="hub-pass"
          type="password"
          autoComplete={mode === "login" ? "current-password" : "new-password"}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
      </div>
      <Button type="submit" disabled={busy || !username.trim() || !password}>
        {busy
          ? "Working…"
          : mode === "login"
            ? "Sign in"
            : "Create account & sign in"}
      </Button>
      <button
        type="button"
        className="text-xs text-muted-foreground underline-offset-2 hover:underline"
        onClick={() => {
          setMode(mode === "login" ? "register" : "login")
          setError(null)
        }}
      >
        {mode === "login"
          ? "No account? Register on the hub"
          : "Have an account? Sign in"}
      </button>
    </form>
  )

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>Sign in to Sorcery Hub</DialogTitle>
          <DialogDescription>
            {fbToken && !showLocal
              ? "Use your Sorcery account — one identity across Labs, Studio, and the hub."
              : mode === "login"
                ? "Publishing and pushing packages requires a hub account."
                : "A hub account is separate from your Sorcery sign-in."}
          </DialogDescription>
        </DialogHeader>

        {fbToken && !showLocal ? (
          <div className="flex flex-col gap-3">
            <Button onClick={() => void submitFirebase()} disabled={busy}>
              {busy ? "Signing you in…" : "Continue with Sorcery"}
            </Button>
            {errBlock}
            <button
              type="button"
              className="text-xs text-muted-foreground underline-offset-2 hover:underline"
              onClick={() => {
                setShowLocal(true)
                setError(null)
              }}
            >
              Use a hub username/password instead
            </button>
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            {localForm}
            {errBlock}
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
