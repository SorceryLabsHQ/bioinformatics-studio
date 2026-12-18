/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Notifications store — the bell panel's feed. The backend owns the
 * truth (per-user notifications table); this store is a live mirror:
 * REST pulls the list, ws events merge changes in place.
 *
 *   notification.upsert   — row create/update (a run's notice flips
 *                           running → done on the same id)
 *   notification.deleted  — {id}
 *   notifications.reset   — bulk change (read-all / clear) → refetch
 *   ws.open               — reconnect → refetch
 */

import { create } from "zustand"
import { createElement } from "react"
import { toast } from "sonner"
import { api, type AppNotification } from "@/lib/api"
import { subscribeWs } from "@/lib/ws"
import { AgentAvatar } from "@/lib/avatar"
import { useAgents } from "@/stores/agents"
import { track } from "@/lib/posthog"

/* run.fired_by → the trigger line under the agent's name */
export const FIRED_BY: Record<string, string> = {
  schedule: "on its schedule",
  watch: "folder watch",
  manual: "run by hand",
  chat_mention: "@-mention in chat",
  mention_requeue: "@-mention in chat",
  file_created: "new file in context",
  run_finished: "a finished run",
  run_failed: "a failed run",
}

interface NotificationsState {
  items: AppNotification[]
  unread: number
  hydrated: boolean
  markRead: (id: string) => void
  markAllRead: () => void
  remove: (id: string) => void
  clear: () => void
}

function unreadOf(items: AppNotification[]): number {
  return items.reduce((n, i) => n + (i.read_at ? 0 : 1), 0)
}

export const useNotifications = create<NotificationsState>((set) => ({
  items: [],
  unread: 0,
  hydrated: false,

  markRead: (id) => {
    void api.markNotificationRead(id).catch(() => {})
    set((s) => {
      const items = s.items.map((i) =>
        i.id === id && !i.read_at
          ? { ...i, read_at: new Date().toISOString() }
          : i
      )
      return { items, unread: unreadOf(items) }
    })
  },
  markAllRead: () => {
    void api.markAllNotificationsRead().catch(() => {})
    set((s) => {
      const now = new Date().toISOString()
      const items = s.items.map((i) => (i.read_at ? i : { ...i, read_at: now }))
      return { items, unread: 0 }
    })
  },
  remove: (id) => {
    void api.deleteNotification(id).catch(() => {})
    set((s) => {
      const items = s.items.filter((i) => i.id !== id)
      return { items, unread: unreadOf(items) }
    })
  },
  clear: () => {
    void api.clearNotifications().catch(() => {})
    set({ items: [], unread: 0 })
  },
}))

/** Fetch once + live-merge ws events. Returns an unsubscribe — call it
 *  from a mount effect (App does, once authed). */
export function syncNotifications(): () => void {
  const pull = () =>
    api
      .notifications()
      .then((r) =>
        useNotifications.setState({
          items: r.items,
          unread: r.unread,
          hydrated: true,
        })
      )
      .catch(() => {})
  void pull()
  if (!useAgents.getState().prefsLoaded)
    void useAgents.getState().loadPrefs()
  return subscribeWs((ev) => {
    if (ev.type === "ws.open" || ev.type === "notifications.reset") {
      void pull()
      return
    }
    /* Settings tab toggles write through /api/settings — the bus
     * pushes them back so every live window honors them immediately */
    if (ev.type === "settings.changed") {
      const d = ev.data as { key?: string; scope?: string; value?: unknown }
      if (d?.scope === "user" && d.key)
        useAgents.getState().applyPrefKey(d.key, d.value)
      return
    }
    if (ev.type === "notification.upsert") {
      const row = ev.data as AppNotification
      if (!row?.id) return
      const prev = useNotifications.getState().items.find((x) => x.id === row.id)
      useNotifications.setState((s) => {
        const i = s.items.findIndex((x) => x.id === row.id)
        const items =
          i === -1
            ? [row, ...s.items]
            : s.items.map((x) => (x.id === row.id ? row : x))
        items.sort(
          (a, b) =>
            b.created_at.localeCompare(a.created_at) ||
            b.id.localeCompare(a.id)
        )
        return { items, unread: unreadOf(items) }
      })
      // toast on arrival, and when a live row lands in a terminal state —
      // the "run finished" ping is the one you actually want to see
      const terminal = ["completed", "done", "failed", "cancelled"]
      const becameTerminal =
        prev && prev.status !== row.status && terminal.includes(row.status)
      /* routine-run toasts honor the Agents → Settings switches —
       * everything else toasts as before */
      const rid0 = row.data?.routine_id
      /* scheduled/event-driven triggers surface here — a fresh running
       * row is a fire, a transition into a terminal status is the
       * outcome. Manual runs skip "started": stores/agents.run already
       * tracked it on click. */
      if (rid0) {
        if (!prev && row.status === "running" && row.data?.fired_by !== "manual")
          track("agent_run_started", {
            agent_id: rid0,
            fired_by: row.data?.fired_by,
          })
        else if (becameTerminal)
          track("agent_run_finished", {
            agent_id: rid0,
            fired_by: row.data?.fired_by,
            status: row.status,
          })
      }
      if (rid0) {
        const p = useAgents.getState().prefs
        const off =
          (!prev && !p.notifyFire) ||
          (becameTerminal &&
            (row.status === "failed" || row.status === "cancelled"
              ? !p.notifyFailed
              : !p.notifyDone))
        if (off) return
      }
      if (!prev || becameTerminal) {
        /* a routine run toasts as the agent — face, name, blurb, and
         * what fired it. The avatar seed falls back to the title (the
         * routine's name, which is also the default stored seed), so
         * the face is right even before the agents list loads. */
        const rid = row.data?.routine_id
        const show = () => {
          const agent = rid
            ? useAgents.getState().agents.find((a) => a.id === rid)
            : undefined
          const trigger = row.data?.fired_by
            ? `fired ${FIRED_BY[row.data.fired_by] ??
                `by ${row.data.fired_by.replace(/_/g, " ")}`}`
            : ""
          /* description is compiler-written and usually blank — fall
           * back to the task text so the toast always says what the
           * agent does */
          const blurb = (
            agent?.description?.trim() ||
            agent?.instructions?.trim() ||
            ""
          )
          const parts =
            row.status === "running"
              ? [blurb.length > 90 ? `${blurb.slice(0, 90)}…` : blurb,
                 trigger]
              : [row.body, trigger]
          const fn =
            row.status === "failed"
              ? toast.error
              : row.status === "cancelled"
                ? toast.warning
                : becameTerminal || row.status === "running"
                  ? toast.info
                  : toast.success
          fn(agent?.name || row.title, {
            icon: rid
              ? createElement(AgentAvatar, {
                  /* the fire-time seed beats the live lookup — a
                   * renamed agent still toasts with its own face */
                  name:
                    row.data?.avatar_seed ||
                    agent?.avatarSeed ||
                    agent?.name ||
                    row.title,
                  size: 20,
                })
              : undefined,
            description:
              parts.filter(Boolean).join(" · ") || row.body || undefined,
            /* Agents → Settings picks the linger; 0 = sonner's
             * ~4s default */
            duration: rid
              ? useAgents.getState().prefs.toastMs || undefined
              : undefined,
          })
        }
        /* cold start: wait for the agents list so the first toast
         * already carries the blurb — it's a one-time ~100ms delay */
        if (rid && !useAgents.getState().loaded)
          void useAgents.getState().load().finally(show)
        else show()
      }
      return
    }
    if (ev.type === "notification.deleted") {
      const { id } = ev.data as { id?: string }
      if (!id) return
      useNotifications.setState((s) => {
        const items = s.items.filter((i) => i.id !== id)
        return { items, unread: unreadOf(items) }
      })
    }
  })
}
