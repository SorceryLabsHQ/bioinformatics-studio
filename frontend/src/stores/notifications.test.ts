/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest"

/* notifications store — REST pull + ws merge semantics. subscribeWs is
 * mocked to hand the test a direct event tap; api calls are mocked so
 * assertions stay on the merged state. */

const handlers = new Set<(ev: { type: string; data: unknown }) => void>()
const mocks = vi.hoisted(() => ({
  notifications: vi.fn(),
  markRead: vi.fn(() => Promise.resolve({})),
  markAllRead: vi.fn(() => Promise.resolve({})),
  deleteNotification: vi.fn(() => Promise.resolve({})),
  clearNotifications: vi.fn(() => Promise.resolve({})),
}))

vi.mock("@/lib/ws", () => ({
  subscribeWs: (h: (ev: { type: string; data: unknown }) => void) => {
    handlers.add(h)
    return () => handlers.delete(h)
  },
}))
vi.mock("@/lib/api", async (importOriginal) => {
  const orig = await importOriginal<typeof import("@/lib/api")>()
  return {
    ...orig,
    api: {
      ...orig.api,
      notifications: mocks.notifications,
      markNotificationRead: mocks.markRead,
      markAllNotificationsRead: mocks.markAllRead,
      deleteNotification: mocks.deleteNotification,
      clearNotifications: mocks.clearNotifications,
    },
  }
})
const toasts = vi.hoisted(() => ({
  info: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  warning: vi.fn(),
}))
vi.mock("sonner", () => ({ toast: toasts }))

import { syncNotifications, useNotifications } from "./notifications"
import { useAgents, type Agent } from "./agents"
import type { AppNotification } from "@/lib/api"

function row(id: string, over: Partial<AppNotification> = {}): AppNotification {
  return {
    id,
    kind: "run",
    title: "t",
    status: "running",
    created_at: "2026-01-01 00:00:00",
    updated_at: "2026-01-01 00:00:00",
    ...over,
  }
}

function emit(type: string, data: unknown) {
  for (const h of handlers) h({ type, data })
}

function agent(over: Partial<Agent> = {}): Agent {
  return {
    id: "r1",
    name: "Auri",
    description: "writes a poem each tick",
    instructions: "do the thing",
    personality: "",
    avatarSeed: "Auri",
    trigger: "schedule",
    triggerDetail: "every 5 s",
    context: "",
    model: "",
    hooks: [],
    mode: "auto",
    cooldown_s: 0,
    enabled: true,
    createdAt: 0,
    nextRunAt: null,
    lastRunAt: null,
    failStreak: 0,
    chatSessionId: null,
    triggerRaw: {},
    hooksRaw: [],
    ...over,
  }
}

beforeEach(() => {
  handlers.clear()
  Object.values(toasts).forEach((f) => f.mockClear())
  mocks.notifications.mockReset().mockResolvedValue({ items: [], unread: 0 })
  useNotifications.setState({ items: [], unread: 0, hydrated: false })
  useAgents.setState({ agents: [], selected: null, loaded: true, error: null })
})

describe("syncNotifications", () => {
  it("pulls the list on start and on ws.open", async () => {
    mocks.notifications.mockResolvedValue({
      items: [row("a")],
      unread: 1,
    })
    const unsub = syncNotifications()
    await vi.waitFor(() =>
      expect(useNotifications.getState().items).toHaveLength(1)
    )
    emit("ws.open", null)
    expect(mocks.notifications).toHaveBeenCalledTimes(2)
    unsub()
  })

  it("upsert inserts new rows and updates existing in place", async () => {
    const unsub = syncNotifications()
    await vi.waitFor(() =>
      expect(useNotifications.getState().hydrated).toBe(true)
    )
    emit("notification.upsert", row("run:1", { status: "running" }))
    emit("notification.upsert", row("run:1", { status: "completed" }))
    const s = useNotifications.getState()
    expect(s.items).toHaveLength(1)
    expect(s.items[0].status).toBe("completed")
    expect(s.unread).toBe(1)
    unsub()
  })

  it("a routine run toasts as the agent — name, blurb, trigger", async () => {
    useAgents.setState({ agents: [agent()], loaded: true })
    const unsub = syncNotifications()
    await vi.waitFor(() =>
      expect(useNotifications.getState().hydrated).toBe(true)
    )
    emit(
      "notification.upsert",
      row("rrun:x", {
        title: "Auri",
        status: "running",
        body: "run started — schedule",
        data: { routine_id: "r1", run_id: "x", fired_by: "schedule" },
      })
    )
    expect(toasts.info).toHaveBeenCalledTimes(1)
    const [title, opts] = toasts.info.mock.calls[0]
    expect(title).toBe("Auri")
    expect(opts.icon).toBeTruthy()
    expect(opts.description).toContain("writes a poem each tick")
    expect(opts.description).toContain("on its schedule")
    expect(opts.duration).toBe(10_000)
    unsub()
  })

  it("an agent with no description falls back to its task text", async () => {
    useAgents.setState({
      agents: [agent({ description: "" })],
      loaded: true,
    })
    const unsub = syncNotifications()
    await vi.waitFor(() =>
      expect(useNotifications.getState().hydrated).toBe(true)
    )
    emit(
      "notification.upsert",
      row("rrun:x", {
        title: "Auri",
        status: "running",
        data: { routine_id: "r1", run_id: "x", fired_by: "watch" },
      })
    )
    const [, opts] = toasts.info.mock.calls[0]
    expect(opts.description).toContain("do the thing")
    expect(opts.description).toContain("folder watch")
    unsub()
  })

  it("a terminal run toast keeps the outcome body and the trigger", async () => {
    useAgents.setState({ agents: [agent()], loaded: true })
    const unsub = syncNotifications()
    await vi.waitFor(() =>
      expect(useNotifications.getState().hydrated).toBe(true)
    )
    const n = {
      title: "Auri",
      data: { routine_id: "r1", run_id: "x", fired_by: "watch" },
    }
    emit("notification.upsert", row("rrun:x", { ...n, status: "running" }))
    emit(
      "notification.upsert",
      row("rrun:x", { ...n, status: "failed", body: "run failed — boom" })
    )
    const [, opts] = toasts.error.mock.calls[0]
    expect(opts.description).toContain("run failed — boom")
    expect(opts.description).toContain("folder watch")
    unsub()
  })

  it("a non-routine notification still toasts plainly", async () => {
    const unsub = syncNotifications()
    await vi.waitFor(() =>
      expect(useNotifications.getState().hydrated).toBe(true)
    )
    emit("notification.upsert", row("n1", { title: "t", body: "hi" }))
    expect(toasts.info).toHaveBeenCalledWith("t", {
      icon: undefined,
      description: "hi",
    })
    unsub()
  })

  it("deleted removes; reset refetches", async () => {
    const unsub = syncNotifications()
    await vi.waitFor(() =>
      expect(useNotifications.getState().hydrated).toBe(true)
    )
    emit("notification.upsert", row("a"))
    emit("notification.deleted", { id: "a" })
    expect(useNotifications.getState().items).toHaveLength(0)
    emit("notifications.reset", {})
    await vi.waitFor(() =>
      expect(mocks.notifications).toHaveBeenCalledTimes(2)
    )
    unsub()
  })
})

describe("actions", () => {
  it("markRead flags locally + posts", async () => {
    useNotifications.setState({ items: [row("a"), row("b")], unread: 2 })
    useNotifications.getState().markRead("a")
    expect(mocks.markRead).toHaveBeenCalledWith("a")
    expect(useNotifications.getState().unread).toBe(1)
  })

  it("clear empties + posts", () => {
    useNotifications.setState({ items: [row("a")], unread: 1 })
    useNotifications.getState().clear()
    expect(mocks.clearNotifications).toHaveBeenCalled()
    expect(useNotifications.getState().items).toHaveLength(0)
  })
})
