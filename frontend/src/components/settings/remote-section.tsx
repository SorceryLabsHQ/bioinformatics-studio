/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useCallback, useEffect, useRef, useState } from "react"
import { Check, Copy, Lock, QrCode, RefreshCw, Sparkles, X } from "lucide-react"
import QRCode from "react-qr-code"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import { api, type RemoteStatus } from "@/lib/api"
import { LABS_URL } from "@/lib/config"
import { firebaseIdToken } from "@/lib/firebase"
import { track } from "@/lib/posthog"
import { usePlan, isPaidPlan } from "@/lib/plan"
import { cn } from "@/lib/utils"
import { useAuth } from "@/stores/auth"

const STATUS_LABEL: Record<RemoteStatus["status"], string> = {
  online: "Online",
  connecting: "Connecting…",
  error: "Connection error",
  reauth: "Sign-in needed",
  off: "Off",
}

function ago(ts: number): string {
  const s = Math.max(0, Math.floor(Date.now() / 1000 - ts))
  if (s < 60) return "just now"
  if (s < 3600) return `${Math.floor(s / 60)}m ago`
  return `${Math.floor(s / 3600)}h ago`
}

function dur(ts: number): string {
  const s = Math.max(0, Math.floor(Date.now() / 1000 - ts))
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`
}

const REASON_LABEL: Record<string, string> = {
  killed: "kicked",
  closed: "closed",
  client_gone: "left",
  idle: "idle timeout",
  link_lost: "link lost",
  desktop_offline: "link lost",
  superseded: "reconnected",
  byte_cap: "data cap",
}

export function RemoteSection() {
  const [st, setSt] = useState<RemoteStatus | null>(null)
  const [relay, setRelay] = useState("")
  const [name, setName] = useState("")
  const [busy, setBusy] = useState(false)
  const [copied, setCopied] = useState(false)
  const [qr, setQr] = useState<{ value: string; exp: number } | null>(null)
  const [qrBusy, setQrBusy] = useState(false)
  const [now, setNow] = useState(0)
  const [loadErr, setLoadErr] = useState<string | null>(null)
  const labsUrl = useAuth((s) => s.labsUrl)
  const user = useAuth((s) => s.user)
  const firebaseOn = useAuth((s) => s.firebaseEnabled)
  const plan = usePlan(user?.firebase_uid)
  /* paid-only surface — the same rule as the model picker's locked
   * rows: only a confirmed paid plan unlocks the toggle; free,
   * unlinked and unresolved plans all see the upsell (the relay's
   * PlanGate denies the same uids server-side, so even a forged
   * request can't slip through). Local-auth tiers carry no plan
   * concept — the gate only exists when Firebase sign-in is on. */
  const planLocked = firebaseOn && !isPaidPlan(plan)
  const seeded = useRef(false)
  const resumed = useRef(false)
  const qrAsked = useRef(false)

  const refresh = useCallback(async () => {
    try {
      const s = await api.remoteStatus()
      setSt(s)
      setLoadErr(null)
      if (!seeded.current) {
        seeded.current = true
        setRelay(
          s.relay_url ||
            (s.saved?.["remote.relay"] as string) ||
            s.configured_relay ||
            "ws://localhost:9200"
        )
        setName(s.name || (s.saved?.["remote.name"] as string) || "")
      }
    } catch (e) {
      /* best-effort — keep last known state, but show why the
       * controls look dead when status has NEVER loaded */
      setLoadErr(e instanceof Error ? e.message : "status check failed")
    }
  }, [])

  useEffect(() => {
    refresh()
  }, [refresh])

  /* poll while enabled OR while status has never loaded — a single
   * failed mount call (backend mid-restart) must not leave the
   * controls dead until the dialog is reopened */
  useEffect(() => {
    if (st && !st.enabled) return
    const t = setInterval(refresh, 3000)
    return () => clearInterval(t)
  }, [st, refresh])

  const apply = useCallback(
    async (enabled: boolean) => {
      setBusy(true)
      try {
        const token = (await firebaseIdToken()) ?? undefined
        const s = await api.setRemote({
          enabled,
          relay_url: relay || undefined,
          name: name || undefined,
          token,
        })
        setSt(s)
        track("remote_access_toggled", { enabled })
        toast.success(
          enabled ? "Remote access enabled" : "Remote access disabled"
        )
      } catch (e) {
        track("remote_toggle_failed", { enabled })
        toast.error(e instanceof Error ? e.message : "Remote toggle failed")
      } finally {
        setBusy(false)
      }
    },
    [relay, name]
  )

  const killSession = async (sid: string) => {
    try {
      setSt(await api.remoteKill(sid))
      toast.success("Client disconnected")
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Disconnect failed")
    }
  }

  const killAll = async () => {
    try {
      const r = await api.remoteKillAll()
      setSt(r)
      toast.success(`Signed out ${r.killed} device${r.killed === 1 ? "" : "s"}`)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Disconnect failed")
    }
  }

  // remote was left on before a restart — resume it silently (fresh
  // token, same stable device_id → same link)
  useEffect(() => {
    if (resumed.current || !st || st.enabled) return
    if (st.saved?.["remote.enabled"]) {
      resumed.current = true
      apply(true)
    }
  }, [st, apply])

  const copyLink = async () => {
    if (!st?.link) return
    await navigator.clipboard.writeText(st.link)
    setCopied(true)
    setTimeout(() => setCopied(false), 1500)
  }

  const showQr = useCallback(async () => {
    setQrBusy(true)
    try {
      const r = await api.remoteQr()
      setQr({ value: r.qr, exp: r.exp })
      setNow(Date.now())
      track("remote_pair_qr_shown")
    } catch (e) {
      track("remote_pair_failed")
      toast.error(e instanceof Error ? e.message : "Pairing failed")
    } finally {
      setQrBusy(false)
    }
  }, [])

  // expiry countdown — one ticker while a code is on screen
  useEffect(() => {
    if (!qr) return
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [qr])
  const qrLeft = qr ? Math.max(0, Math.ceil(qr.exp - now / 1000)) : 0
  const qrLeftLabel =
    qrLeft >= 60
      ? `${Math.floor(qrLeft / 60)}m ${qrLeft % 60}s`
      : `${qrLeft}s`

  const status = st?.status ?? "off"
  const on = st?.enabled ?? false
  const sessions = st?.session_list ?? []
  const recent = st?.recent_sessions ?? []

  /* auto-offer a pairing code whenever the link is live — enabling
   * remote access is only ever done to pair something, so don't make
   * the user click again. qrAsked re-arms each time the link drops. */
  useEffect(() => {
    if (!on || status !== "online") {
      qrAsked.current = false
      return
    }
    if (!qr && !qrAsked.current) {
      qrAsked.current = true
      void showQr()
    }
  }, [on, status, qr, showQr])

  return (
    <div className="space-y-8">
      {/* header — same flat title/subtitle as the agent pages */}
      <div>
        <h3 className="text-sm font-semibold">Remote access</h3>
        <p className="mt-1 max-w-md text-xs leading-relaxed text-muted-foreground">
          Reach this machine from the web or your phone — outbound
          tunnel via the relay, no ports to open.
        </p>
      </div>

      {/* connection fields — label + helper + input, agent-page style */}
      <div className="grid max-w-lg grid-cols-2 gap-4">
        <div className="flex flex-col">
          <label htmlFor="remote-name" className="text-xs font-medium">
            Device name
          </label>
          <p className="mt-0.5 flex-1 text-micro text-muted-foreground">
            Shown in your device list.
          </p>
          <Input
            id="remote-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            onBlur={() => on && name && apply(true)}
            placeholder="My Mac"
            className="mt-2.5 h-9 rounded-lg text-xs"
          />
        </div>

        <div className="flex flex-col">
          <label htmlFor="remote-relay" className="text-xs font-medium">
            Relay
          </label>
          <p className="mt-0.5 flex-1 text-micro text-muted-foreground">
            {st?.configured_relay
              ? <>Configured: <code className="font-mono">{st.configured_relay}</code></>
              : <>Prod: <code className="font-mono">wss://relay.&lt;env&gt;.&lt;domain&gt;</code></>}
          </p>
          <Input
            id="remote-relay"
            value={relay}
            onChange={(e) => setRelay(e.target.value)}
            onBlur={() => on && relay && apply(true)}
            placeholder={st?.configured_relay || "ws://localhost:9200"}
            className="mt-2.5 h-9 rounded-lg font-mono text-xs"
          />
        </div>
      </div>

      {/* state + its control on one line — always rendered so "Off" is
       * an explicit state, not a missing panel */}
      <div className="space-y-3">
        {on && status === "online" && st?.link && (
          <div className="max-w-lg space-y-2">
            <div className="flex items-center gap-1.5 rounded-lg border border-border py-1.5 pl-3 pr-1.5">
              <code className="flex-1 truncate font-mono text-xs">
                {st.link}
              </code>
              <Button
                variant="ghost"
                size="icon"
                className="h-6 w-6 shrink-0"
                onClick={copyLink}
                title="Copy link"
              >
                {copied ? (
                  <Check className="h-3.5 w-3.5 text-emerald-500" />
                ) : (
                  <Copy className="h-3.5 w-3.5" />
                )}
              </Button>
            </div>
            <p className="text-micro leading-relaxed text-muted-foreground">
              Clients sign in with your Sorcery account.
            </p>
          </div>
        )}

        <div className="flex max-w-lg items-center gap-2 whitespace-nowrap">
          <span
            className={cn(
              "h-2 w-2 shrink-0 rounded-full",
              !st
                ? "bg-muted-foreground/30"
                : status === "online"
                  ? "bg-emerald-500 shadow-[0_0_8px] shadow-emerald-500/60"
                  : status === "connecting"
                    ? "animate-pulse bg-amber-500"
                    : status === "off"
                      ? "bg-muted-foreground/30"
                      : "bg-destructive"
            )}
          />
          <span className="text-xs font-medium">
            {st ? STATUS_LABEL[status] : (loadErr ?? "Loading…")}
          </span>
          {status === "connecting" && (
            <RefreshCw className="h-3 w-3 animate-spin text-muted-foreground" />
          )}
          {on && st?.device_id && (
            <code className="font-mono text-micro text-muted-foreground">
              · {st.device_id}
            </code>
          )}
          <Button
            size="sm"
            variant={on ? "outline" : "default"}
            disabled={busy || !st || (planLocked && !on)}
            title={planLocked && !on ? "Paid plan required" : undefined}
            data-track="remote-toggle"
            onClick={() => apply(!on)}
            className="ml-auto h-7 px-3 text-xs"
          >
            {on ? "Disable" : "Enable"}
          </Button>
        </div>
        {planLocked ? (
          /* proactive gate — shown before any denial so a free user
           * never flips the toggle just to watch it fail */
          <div className="flex max-w-lg items-center gap-2.5 rounded-lg border border-border bg-muted/30 px-3 py-2.5">
            <Lock className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            <p className="flex-1 text-xs leading-relaxed text-muted-foreground">
              Remote access needs a{" "}
              <span className="font-medium text-amber-500">paid</span>{" "}
              plan — upgrade to reach this machine from the web or
              your phone.
            </p>
            <a
              data-track="upgrade-remote"
              href={`${labsUrl ?? LABS_URL}/pricing`}
              target="_blank"
              rel="noreferrer"
              className="flex shrink-0 items-center gap-1 font-mono text-micro text-primary underline-offset-2 hover:underline"
            >
              <Sparkles className="h-3 w-3" />
              upgrade ↗
            </a>
          </div>
        ) : st?.error === "plan_required" ? (
          <p className="text-xs text-destructive">
            Remote access requires a paid plan —{" "}
            <a
              data-track="upgrade-remote"
              href={`${labsUrl ?? LABS_URL}/pricing`}
              target="_blank"
              rel="noreferrer"
              className="underline underline-offset-2"
            >
              upgrade ↗
            </a>
          </p>
        ) : (
          st?.error && (
            <p className="text-xs text-destructive">{st.error}</p>
          )
        )}
      </div>

      {/* QR pairing — the code is a single-use credential scoped to
       * this device; scanning it in bio-bot signs the phone in with
       * no password. Only meaningful while the relay link is live. */}
      {on && status === "online" && (
        <div className="max-w-lg space-y-2">
          <h4 className="text-xs font-medium">Pair a device</h4>
          {qr ? (
            <div className="flex items-start gap-4">
              <div className="shrink-0 rounded-xl border border-border bg-white p-3">
                {/* level L + the compact payload keep module count low —
                 *  sparse codes scan at arm's length, dense ones make
                 *  phone cameras hunt for focus */}
                <QRCode value={qr.value} size={200} level="L" />
              </div>
              <div className="flex-1 space-y-2 pt-1">
                <p className="text-micro leading-relaxed text-muted-foreground">
                  Scan with bio-bot to connect this phone — no sign-in
                  needed.{" "}
                  {qrLeft > 0
                    ? `The code expires in ${qrLeftLabel}.`
                    : "This code expired."}
                </p>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={qrBusy}
                  onClick={showQr}
                  className="h-7 px-3 text-xs"
                >
                  <RefreshCw
                    className={cn(
                      "mr-1.5 h-3 w-3",
                      qrBusy && "animate-spin"
                    )}
                  />
                  New code
                </Button>
              </div>
            </div>
          ) : (
            <Button
              size="sm"
              variant="outline"
              disabled={qrBusy}
              onClick={showQr}
              className="h-7 px-3 text-xs"
            >
              <QrCode className="mr-1.5 h-3.5 w-3.5" />
              Show pairing QR
            </Button>
          )}
        </div>
      )}

      {/* sessions — the table lives at the bottom */}
      {on && (
        <div className="border-t border-border/60 pt-6">
          <div className="flex items-center justify-between">
            <h4 className="text-xs font-medium">Sessions</h4>
            {sessions.length > 0 && (
              <button
                onClick={() => void killAll()}
                className="text-micro text-muted-foreground hover:text-destructive"
              >
                Sign out all
              </button>
            )}
          </div>
          {sessions.length === 0 ? (
            <p className="mt-6 text-center text-xs text-muted-foreground">
              No active sessions
            </p>
          ) : (
            <Table className="mt-3">
              <TableHeader>
                <TableRow className="border-border/60 hover:bg-transparent">
                  <TableHead className="h-7 px-0 text-micro font-medium uppercase tracking-wide text-muted-foreground">
                    Client
                  </TableHead>
                  <TableHead className="h-7 px-2 text-micro font-medium uppercase tracking-wide text-muted-foreground">
                    Session
                  </TableHead>
                  <TableHead className="h-7 px-2 text-micro font-medium uppercase tracking-wide text-muted-foreground">
                    Opened
                  </TableHead>
                  <TableHead className="h-7 px-2 text-micro font-medium uppercase tracking-wide text-muted-foreground">
                    Duration
                  </TableHead>
                  <TableHead className="h-7 px-0 text-right text-micro font-medium uppercase tracking-wide text-muted-foreground">
                    {/* kill */}
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {sessions.map((s) => (
                  <TableRow
                    key={s.id}
                    className="border-0 hover:bg-transparent"
                  >
                    <TableCell className="max-w-28 truncate px-0 py-1.5 text-caption">
                      {s.client || "client"}
                      {(s.client_ip || s.geo || s.fp) && (
                        <span className="block font-mono text-micro text-muted-foreground">
                          {s.client_ip || s.addr}
                          {(s.client_ip || s.addr) && s.geo ? " · " : ""}
                          {s.geo && <>{s.geo}</>}
                        </span>
                      )}
                      {s.fp && (
                        <span className="block font-mono text-micro text-muted-foreground">
                          fp:{s.fp}
                        </span>
                      )}
                    </TableCell>
                    <TableCell className="px-2 py-1.5">
                      <code className="font-mono text-caption text-muted-foreground">
                        {s.id}
                      </code>
                    </TableCell>
                    <TableCell className="px-2 py-1.5 text-caption text-muted-foreground">
                      {ago(s.opened_at)}
                    </TableCell>
                    <TableCell className="px-2 py-1.5 font-mono text-caption text-muted-foreground">
                      {dur(s.opened_at)}
                    </TableCell>
                    <TableCell className="px-0 py-1.5 text-right">
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-6 w-6 text-muted-foreground hover:text-destructive"
                        title="Disconnect this client"
                        onClick={() => void killSession(s.id)}
                      >
                        <X className="h-3.5 w-3.5" />
                      </Button>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}

          {/* recent — closed sessions keep a trace so transient
           *  doorway/dev attaches don't look like "nothing happened" */}
          {recent.length > 0 && (
            <div className="mt-4">
              <p className="text-micro font-medium uppercase tracking-wide text-muted-foreground">
                Recent
              </p>
              <ul className="mt-1.5 space-y-1">
                {recent.map((s) => (
                  <li
                    key={`${s.id}-${s.closed_at}`}
                    className="flex items-baseline gap-2 text-caption text-muted-foreground"
                  >
                    <span className="max-w-32 truncate">
                      {s.client || "client"}
                    </span>
                    {(s.client_ip || s.addr) && (
                      <span className="font-mono opacity-60">
                        {s.client_ip || s.addr}
                        {s.geo ? ` · ${s.geo}` : ""}
                      </span>
                    )}
                    <code className="font-mono opacity-60">{s.id}</code>
                    <span className="ml-auto shrink-0">
                      {REASON_LABEL[s.reason] ?? s.reason ?? "closed"} ·{" "}
                      {ago(s.closed_at)}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
