/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useEffect, useMemo, useRef, useState } from "react"
import {
  Bell,
  Check,
  CheckCheck,
  ChevronRight,
  CircleSlash,
  FileText,
  Info,
  Loader2,
  Package,
  ScrollText,
  Sparkles,
  Trash2,
  X,
} from "lucide-react"
import { cn } from "@/lib/utils"
import { api, type AppNotification } from "@/lib/api"
import { FIRED_BY, useNotifications } from "@/stores/notifications"
import { useAgents } from "@/stores/agents"
import { AgentAvatar } from "@/lib/avatar"
import { useUi } from "@/stores/ui"
import { useWorkbench } from "@/lib/workbench"
import { useNodePattern } from "@/lib/appearance"
import { patternFor } from "@/components/editor/canvas/model/dtypes"
import { TintedChip } from "@/components/ui/tinted-chip"
import { FAILED_PATTERN_TINT } from "@/lib/accent-tint"

/* The bell panel — a persisted, per-user feed, grouped like a real
 * inbox: a pinned "Running now" section for live runs, then day
 * groups (Today / Yesterday / dates) with sticky headers. Filter
 * pills scope the list without touching the store. A row carries a
 * kind chip with a status corner badge — what it is AND how it went
 * at a glance; unread rows get a left accent bar. */

type Filter = "all" | "unread" | "failed"

const KIND_ICON: Record<string, typeof Info> = {
  run: ScrollText,
  agent: Sparkles,
  pkg: Package,
  file: FileText,
  system: Info,
}

function timeAgo(iso?: string): string {
  if (!iso) return ""
  // sqlite timestamps are UTC without a zone marker — parse as UTC
  const t = Date.parse(iso.includes("T") ? iso : iso.replace(" ", "T") + "Z")
  if (Number.isNaN(t)) return ""
  const s = Math.max(0, (Date.now() - t) / 1000)
  if (s < 60) return "just now"
  if (s < 3600) return `${Math.floor(s / 60)}m ago`
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`
  return `${Math.floor(s / 86400)}d ago`
}

function dayLabel(iso?: string): string {
  if (!iso) return "Earlier"
  const t = Date.parse(iso.includes("T") ? iso : iso.replace(" ", "T") + "Z")
  if (Number.isNaN(t)) return "Earlier"
  const d = new Date(t)
  const today = new Date()
  const yest = new Date(today)
  yest.setDate(yest.getDate() - 1)
  const sameDay = (a: Date, b: Date) =>
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  if (sameDay(d, today)) return "Today"
  if (sameDay(d, yest)) return "Yesterday"
  return d.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: d.getFullYear() === today.getFullYear() ? undefined : "numeric",
  })
}

/* the status reads as a corner badge on the kind chip — the chip says
   WHAT (a run, an agent notice, a file event), the badge says HOW */
function StatusBadge({ n }: { n: AppNotification }) {
  const cls = "h-2 w-2"
  if (n.status === "running")
    return <Loader2 className={cn(cls, "animate-spin text-primary")} />
  if (n.status === "completed" || n.status === "done")
    return <Check className={cn(cls, "text-green-500")} />
  if (n.status === "failed")
    return <X className={cn(cls, "text-destructive")} />
  if (n.status === "cancelled")
    return <CircleSlash className={cn(cls, "text-muted-foreground")} />
  return null
}

function statusWord(n: AppNotification): string | null {
  if (n.status === "completed" || n.status === "done") return "done"
  if (n.status === "info") return null
  return n.status || null
}

async function follow(n: AppNotification) {
  const d = n.data ?? {}
  if (d.runbook) {
    // the runbook path is absolute — find the workspace root that owns
    // it and open the file relative to that root
    try {
      const folders = await api.workspaces()
      const hit = folders
        .filter((f) => d.runbook!.startsWith(f.path + "/"))
        .sort((a, b) => b.path.length - a.path.length)[0]
      if (hit) {
        const rel = d.runbook.slice(hit.path.length + 1)
        await useWorkbench.getState().openFile(hit.id, rel, { pinned: true })
        return
      }
    } catch {
      /* fall through to the run log */
    }
    if (d.run_id) useUi.getState().setSettingsOpen(true, "logs")
    return
  }
  if (d.session_id) useUi.getState().openItem("chat")
}

/* a routine's notices carry its face — the kind chip stays for
 * runbook/pkg/file/system rows. The agent face renders immediately: the
 * title IS the routine's name and the default stored seed is the name,
 * so waiting on the agents list just flashes a wrong icon first. The
 * roster still lazy-loads once so a renamed agent's real seed wins. */
let agentsLoading = false
function AgentFace({ n }: { n: AppNotification }) {
  const agent = useAgents((s) =>
    n.data?.routine_id
      ? s.agents.find((a) => a.id === n.data!.routine_id)
      : undefined
  )
  useEffect(() => {
    const st = useAgents.getState()
    if (!n.data?.routine_id || agent || st.loaded || agentsLoading)
      return
    agentsLoading = true
    void st.load().finally(() => {
      agentsLoading = false
    })
  }, [agent, n.data?.routine_id])
  if (n.data?.routine_id)
    return (
      <span className="mt-0.5 shrink-0 overflow-hidden rounded-full">
        <AgentAvatar
          name={
            /* the seed frozen at fire time — right even for a renamed
             * agent, before the roster ever loads */
            n.data.avatar_seed ||
            agent?.avatarSeed ||
            agent?.name ||
            n.title
          }
          size={28}
        />
      </span>
    )
  const KindIcon = KIND_ICON[n.kind] ?? Info
  return (
    <TintedChip seed={n.id} className="mt-0.5 h-7 w-7">
      <KindIcon className="h-3.5 w-3.5" />
    </TintedChip>
  )
}

function Row({ n }: { n: AppNotification }) {
  const markRead = useNotifications((s) => s.markRead)
  const remove = useNotifications((s) => s.remove)
  const unread = !n.read_at
  const word = statusWord(n)
  const ref = useRef<HTMLDivElement>(null)
  /* failed rows wear the Appearance node-pattern in red — the corner
   * badge stays for every other status */
  const failed = n.status === "failed"
  const nodePattern = useNodePattern()

  /* the middle column: what happened plus what fired it. The corner
   * badge already carries the status, so a bare status word only
   * fills in when there's no body at all */
  const fired = n.data?.fired_by
    ? `fired ${FIRED_BY[n.data.fired_by] ??
        `by ${n.data.fired_by.replace(/_/g, " ")}`}`
    : ""
  const mid = [n.body, fired].filter(Boolean).join(" · ") || word

  /* seen once = read — a row scrolled into view marks itself; the
   * unread accent fades as you actually look at each one. Rows never
   * brought on screen keep their unread state. */
  useEffect(() => {
    if (!unread || typeof IntersectionObserver === "undefined") return
    const el = ref.current
    if (!el) return
    const io = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) {
          markRead(n.id)
          io.disconnect()
        }
      },
      { threshold: 0.5 },
    )
    io.observe(el)
    return () => io.disconnect()
  }, [unread, n.id, markRead])

  return (
    <div
      ref={ref}
      role="button"
      tabIndex={0}
      onClick={() => {
        if (unread) markRead(n.id)
        void follow(n)
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          if (unread) markRead(n.id)
          void follow(n)
        }
      }}
      className={cn(
        "group relative flex w-full cursor-pointer gap-2.5 border-b border-border/40 px-3.5 py-2 text-left transition-colors last:border-b-0 hover:bg-accent/40",
        unread && "bg-accent/15",
        failed && "bg-red-500/[0.05] hover:bg-red-500/10",
      )}
      style={failed ? patternFor(nodePattern, FAILED_PATTERN_TINT) : undefined}
    >
      {/* unread accent — a bar, not a floating dot */}
      {unread && (
        <div className="absolute top-2.5 bottom-2.5 left-0 w-0.5 rounded-r bg-primary" />
      )}
      <div className="relative shrink-0">
        <AgentFace n={n} />
        {!failed && (
          <span className="absolute -right-1 -bottom-1 flex h-3.5 w-3.5 items-center justify-center rounded-full bg-popover">
            <StatusBadge n={n} />
          </span>
        )}
      </div>
      {/* one line: title · detail · when. The middle carries the body
       * plus what fired it — the corner badge already says how it
       * ended, so a bare status word only fills in when there's no
       * body at all */}
      <div className="min-w-0 flex-1 self-center">
        <div className="flex items-baseline gap-3">
          <span
            className={cn(
              "max-w-40 shrink-0 truncate text-xs",
              unread
                ? "font-medium text-foreground"
                : "text-muted-foreground",
            )}
          >
            {n.title}
          </span>
          {mid && (
            <span
              className={cn(
                "min-w-0 flex-1 truncate text-[11px]",
                n.status === "failed"
                  ? "text-destructive/80"
                  : "text-muted-foreground",
              )}
            >
              {mid}
            </span>
          )}
          <span
            className="ml-auto shrink-0 text-[10px] text-muted-foreground/70"
            title={n.created_at ?? ""}
          >
            {timeAgo(n.updated_at || n.created_at)}
          </span>
        </div>
        {n.status === "running" && n.progress != null && (
          <div className="mt-1 flex items-center gap-2">
            <div className="h-1 flex-1 overflow-hidden rounded-full bg-accent">
              <div
                className="h-full rounded-full bg-primary transition-[width]"
                style={{ width: `${Math.round(n.progress * 100)}%` }}
              />
            </div>
            <span className="shrink-0 text-[9px] tabular-nums text-muted-foreground">
              {Math.round(n.progress * 100)}%
            </span>
          </div>
        )}
      </div>
      {/* hover actions — mark read / dismiss; the chevron hints the
          row follows a deep link */}
      <div className="absolute top-1.5 right-2 hidden items-center gap-0.5 rounded bg-popover/90 p-0.5 shadow-sm group-hover:flex">
        {unread && (
          <button
            aria-label={`Mark ${n.title} read`}
            title="Mark read"
            className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
            onClick={(e) => {
              e.stopPropagation()
              markRead(n.id)
            }}
          >
            <Check className="h-3 w-3" />
          </button>
        )}
        <button
          aria-label={`Dismiss ${n.title}`}
          title="Dismiss"
          className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
          onClick={(e) => {
            e.stopPropagation()
            remove(n.id)
          }}
        >
          <X className="h-3 w-3" />
        </button>
      </div>
      {(n.data?.run_id || n.data?.runbook || n.data?.session_id) && (
        <ChevronRight className="absolute right-1 bottom-1 h-2.5 w-2.5 text-muted-foreground/40" />
      )}
    </div>
  )
}

function GroupHeader({ label }: { label: string }) {
  return (
    <div className="sticky top-0 z-10 border-b border-border/60 bg-popover/95 px-3.5 py-1.5 text-[9px] font-medium tracking-wider text-muted-foreground uppercase backdrop-blur">
      {label}
    </div>
  )
}

export function NotificationsPanel() {
  const items = useNotifications((s) => s.items)
  const hydrated = useNotifications((s) => s.hydrated)
  const [filter, setFilter] = useState<Filter>("all")

  const counts = useMemo(
    () => ({
      all: items.length,
      unread: items.filter((i) => !i.read_at).length,
      failed: items.filter((i) => i.status === "failed").length,
    }),
    [items]
  )

  /* pinned live section + day groups */
  const { live, groups } = useMemo(() => {
    const visible = items.filter((n) =>
      filter === "unread"
        ? !n.read_at
        : filter === "failed"
          ? n.status === "failed"
          : true
    )
    const live = visible.filter((n) => n.status === "running")
    const rest = visible.filter((n) => n.status !== "running")
    const order: string[] = []
    const byLabel = new Map<string, AppNotification[]>()
    for (const n of rest) {
      const label = dayLabel(n.created_at)
      if (!byLabel.has(label)) {
        byLabel.set(label, [])
        order.push(label)
      }
      byLabel.get(label)!.push(n)
    }
    return { live, groups: order.map((l) => [l, byLabel.get(l)!] as const) }
  }, [items, filter])

  if (!hydrated)
    return (
      <div className="flex flex-1 items-center justify-center text-xs text-muted-foreground">
        Loading…
      </div>
    )

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {items.length > 0 && (
        <div className="flex items-center gap-1.5 border-b border-border px-3.5 py-2">
          {(["all", "unread", "failed"] as const).map((f) => (
            <button
              key={f}
              onClick={() => setFilter(f)}
              className={cn(
                "flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[10px] transition-colors",
                filter === f
                  ? "bg-accent font-medium text-foreground"
                  : "text-muted-foreground hover:bg-accent/60 hover:text-foreground"
              )}
            >
              {f === "all" ? "All" : f === "unread" ? "Unread" : "Failed"}
              <span className="text-[9px] tabular-nums opacity-60">
                {counts[f]}
              </span>
            </button>
          ))}
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {live.length + groups.reduce((n, [, l]) => n + l.length, 0) === 0 ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 py-16 text-muted-foreground">
            <div className="flex h-10 w-10 items-center justify-center rounded-full bg-accent/60">
              <Bell className="h-4 w-4 opacity-60" />
            </div>
            <span className="text-xs">
              {items.length === 0 ? "No notifications yet" : "Nothing here"}
            </span>
            <span className="max-w-44 text-center text-[10px] leading-snug text-muted-foreground/70">
              {items.length === 0
                ? "Run results, agent notices and file events land here."
                : "Try another filter."}
            </span>
          </div>
        ) : (
          <>
            {live.length > 0 && (
              <>
                <GroupHeader label={`Running now · ${live.length}`} />
                {live.map((n) => (
                  <Row key={n.id} n={n} />
                ))}
              </>
            )}
            {groups.map(([label, list]) => (
              <div key={label}>
                <GroupHeader label={label} />
                {list.map((n) => (
                  <Row key={n.id} n={n} />
                ))}
              </div>
            ))}
          </>
        )}
      </div>
    </div>
  )
}

export function NotificationsHeaderAction() {
  const unread = useNotifications((s) => s.unread)
  const markAllRead = useNotifications((s) => s.markAllRead)
  const clear = useNotifications((s) => s.clear)
  const empty = useNotifications((s) => s.items.length === 0)
  return (
    <div className="flex items-center gap-0.5">
      <button
        title="Mark all read"
        disabled={unread === 0}
        onClick={markAllRead}
        className="rounded p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-40"
      >
        <CheckCheck className="h-3.5 w-3.5" />
      </button>
      <button
        title="Clear all"
        disabled={empty}
        onClick={clear}
        className="rounded p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-40"
      >
        <Trash2 className="h-3.5 w-3.5" />
      </button>
    </div>
  )
}

/* Unread count bubble on the bell's rail button — sits on the corner
 * opposite the pin dot. */
export function NotificationBadge() {
  const unread = useNotifications((s) => s.unread)
  if (unread === 0) return null
  return (
    <span className="flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-primary px-1 text-[9px] font-medium text-primary-foreground">
      {unread > 99 ? "99+" : unread}
    </span>
  )
}
