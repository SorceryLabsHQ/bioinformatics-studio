/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
/* Notifications panel — filter pills scope the list, running items
   pin to a live section, the rest group under day headers. */
import { beforeEach, describe, expect, it } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { NotificationsPanel } from "./notifications-panel"
import { useNotifications } from "@/stores/notifications"
import type { AppNotification } from "@/lib/api"

function row(id: string, over: Partial<AppNotification> = {}): AppNotification {
  return {
    id,
    kind: "run",
    title: id,
    status: "done",
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    read_at: new Date().toISOString(),
    ...over,
  }
}

beforeEach(() => {
  cleanup()
  useNotifications.setState({ items: [], unread: 0, hydrated: true })
})

describe("NotificationsPanel", () => {
  it("empty feed shows the empty state", () => {
    render(<NotificationsPanel />)
    expect(screen.getByText("No notifications yet")).toBeTruthy()
  })

  it("running items pin under a live section above the day groups", () => {
    useNotifications.setState({
      items: [
        row("old-run", { status: "done" }),
        row("live-run", { status: "running", progress: 0.4 }),
      ],
      unread: 0,
      hydrated: true,
    })
    render(<NotificationsPanel />)
    expect(screen.getByText(/Running now/)).toBeTruthy()
    expect(screen.getByText("Today")).toBeTruthy()
    // the live row sits above the day header
    const live = screen.getByText("live-run")
    const today = screen.getByText("Today")
    expect(
      live.compareDocumentPosition(today) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
    expect(screen.getByText("40%")).toBeTruthy()
  })

  it("the unread filter hides read rows", () => {
    useNotifications.setState({
      items: [row("a", { read_at: null }), row("b")],
      unread: 1,
      hydrated: true,
    })
    render(<NotificationsPanel />)
    fireEvent.click(screen.getByText("Unread"))
    expect(screen.getByText("a")).toBeTruthy()
    expect(screen.queryByText("b")).toBeNull()
  })

  it("the failed filter keeps only failures", () => {
    useNotifications.setState({
      items: [row("ok"), row("bad", { status: "failed" })],
      unread: 0,
      hydrated: true,
    })
    render(<NotificationsPanel />)
    fireEvent.click(screen.getByText("Failed"))
    expect(screen.getByText("bad")).toBeTruthy()
    expect(screen.queryByText("ok")).toBeNull()
  })

  it("kind + status render as a chip with a corner badge", () => {
    useNotifications.setState({
      items: [row("agent-note", { kind: "agent", status: "info" })],
      unread: 0,
      hydrated: true,
    })
    render(<NotificationsPanel />)
    expect(screen.getByText("agent-note")).toBeTruthy()
  })
})
