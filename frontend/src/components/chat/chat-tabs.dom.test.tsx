/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
/* Chat tab strip — right-click context menu mirrors the file tab bar:
 * rename dialog → PATCH /sessions/{id}, open-in-window, close family
 * hitting DELETE /sessions/{id}, middle-click close. */

import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react"

const api = vi.hoisted(() => ({
  agentDeleteSession: vi.fn().mockResolvedValue({ ok: true }),
  agentPatchSession: vi.fn(),
  agentSession: vi
    .fn()
    .mockResolvedValue({ session: null, messages: [] }),
}))
vi.mock("@/lib/api", () => ({ api }))

import { useChat, type Chat } from "@/stores/chat"
import { useAgent } from "@/stores/agent"
import { ChatTabs } from "./chat-tabs"

const sess = (
  id: string,
  title: string | null = null,
  over: object = {}
) => ({
  id,
  title,
  model: "m1",
  user_id: "u1",
  created_at: "",
  ...over,
})
const chat = (session: ReturnType<typeof sess>): Chat => ({
  session,
  messages: [],
  loaded: true,
  sending: false,
  draft: "",
  error: null,
})

function seed(ids: string[], active = ids[0]) {
  useChat.setState({
    chats: Object.fromEntries(
      ids.map((id) => [id, chat(sess(id, `chat ${id}`))])
    ),
    order: ids,
    active,
  })
}

beforeEach(() => {
  cleanup()
  vi.clearAllMocks()
  // close/open go through PATCH — mirror the store's wire shape
  api.agentPatchSession.mockImplementation(
    async (id: string, patch: { archived?: boolean; title?: string }) => ({
      ...sess(id),
      ...patch,
      archived: patch.archived ? 1 : 0,
    })
  )
  useChat.setState({ chats: {}, order: [], active: null })
  useAgent.setState({ turns: {} })
})

describe("ChatTabs", () => {
  it("renders tabs in order and marks the active one", () => {
    seed(["a", "b"])
    render(<ChatTabs />)
    const tabs = screen.getAllByRole("tab")
    expect(tabs.map((t) => t.textContent)).toEqual([
      "chat a",
      "chat b",
    ])
    expect(tabs[0].getAttribute("aria-selected")).toBe("true")
    expect(tabs[1].getAttribute("aria-selected")).toBe("false")
  })

  it("context menu offers rename / pop out / close ops", async () => {
    seed(["a", "b"])
    render(<ChatTabs />)
    fireEvent.contextMenu(screen.getAllByRole("tab")[0])
    await waitFor(() => expect(screen.getByText("Rename")).toBeTruthy())
    expect(screen.getByText("Open in New Window")).toBeTruthy()
    expect(screen.getByText("Close")).toBeTruthy()
    expect(screen.getByText("Close Others")).toBeTruthy()
    expect(screen.getByText("Close to the Right")).toBeTruthy()
    expect(screen.getByText("Close All")).toBeTruthy()
    expect(screen.getByText("Delete")).toBeTruthy()
    // "a" is first — nothing to its left to close it with
    expect(
      (screen.getByText("Close to the Right").closest("[role='menuitem']") as HTMLElement)
        .dataset.disabled
    ).toBeUndefined() // a has b to its right → enabled
  })

  it("rename dialog patches the session title", async () => {
    api.agentPatchSession.mockResolvedValue(sess("a", "new name"))
    seed(["a"])
    render(<ChatTabs />)
    fireEvent.contextMenu(screen.getByRole("tab"))
    fireEvent.click(await screen.findByText("Rename"))
    const input = await screen.findByPlaceholderText("Enter chat name")
    fireEvent.change(input, { target: { value: "  new name  " } })
    fireEvent.click(screen.getByText("Save"))
    await waitFor(() =>
      expect(api.agentPatchSession).toHaveBeenCalledWith("a", {
        title: "new name",
      })
    )
    await waitFor(() =>
      expect(useChat.getState().chats.a.session.title).toBe("new name")
    )
  })

  it("blank rename is a no-op — no patch goes out", async () => {
    seed(["a"])
    render(<ChatTabs />)
    fireEvent.contextMenu(screen.getByRole("tab"))
    fireEvent.click(await screen.findByText("Rename"))
    const input = await screen.findByPlaceholderText("Enter chat name")
    fireEvent.change(input, { target: { value: "   " } })
    fireEvent.click(screen.getByText("Save"))
    expect(api.agentPatchSession).not.toHaveBeenCalled()
    expect(useChat.getState().chats.a.session.title).toBe("chat a")
  })

  it("Open in New Window targets ?chat-window=<session>", async () => {
    seed(["a"])
    const open = vi.fn()
    vi.stubGlobal("open", open)
    render(<ChatTabs />)
    fireEvent.contextMenu(screen.getByRole("tab"))
    fireEvent.click(await screen.findByText("Open in New Window"))
    expect(open).toHaveBeenCalledWith(
      `${location.origin}/?chat-window=a`,
      "_blank",
      "width=520,height=720"
    )
    // open — not move: the tab + session stay
    expect(useChat.getState().order).toEqual(["a"])
    expect(api.agentDeleteSession).not.toHaveBeenCalled()
    vi.unstubAllGlobals()
  })

  it("Close Others archives every session except the target", async () => {
    seed(["a", "b", "c"], "b")
    render(<ChatTabs />)
    fireEvent.contextMenu(screen.getAllByRole("tab")[1])
    fireEvent.click(await screen.findByText("Close Others"))
    await waitFor(() =>
      expect(useChat.getState().order).toEqual(["b"])
    )
    // archived, not destroyed — the chats stay reachable in history
    expect(api.agentDeleteSession).not.toHaveBeenCalled()
    expect(api.agentPatchSession).toHaveBeenCalledWith("a", {
      archived: true,
    })
    expect(api.agentPatchSession).toHaveBeenCalledWith("c", {
      archived: true,
    })
    expect(useChat.getState().chats["a"]).toBeDefined()
    expect(useChat.getState().chats["c"]).toBeDefined()
  })

  it("Close to the Right archives only tabs after the target", async () => {
    seed(["a", "b", "c"])
    render(<ChatTabs />)
    fireEvent.contextMenu(screen.getAllByRole("tab")[0])
    fireEvent.click(await screen.findByText("Close to the Right"))
    await waitFor(() =>
      expect(useChat.getState().order).toEqual(["a"])
    )
    expect(api.agentPatchSession).not.toHaveBeenCalledWith(
      "a",
      expect.anything()
    )
    expect(api.agentPatchSession).toHaveBeenCalledTimes(2)
    expect(api.agentDeleteSession).not.toHaveBeenCalled()
  })

  it("Close All clears the strip and the active chat", async () => {
    seed(["a", "b"])
    render(<ChatTabs />)
    fireEvent.contextMenu(screen.getAllByRole("tab")[0])
    fireEvent.click(await screen.findByText("Close All"))
    await waitFor(() =>
      expect(useChat.getState().order).toEqual([])
    )
    expect(useChat.getState().active).toBeNull()
    expect(api.agentPatchSession).toHaveBeenCalledTimes(2)
    expect(api.agentDeleteSession).not.toHaveBeenCalled()
  })

  it("middle-click closes (archives) the tab", async () => {
    seed(["a", "b"])
    render(<ChatTabs />)
    fireEvent(
      screen.getAllByRole("tab")[0],
      new MouseEvent("auxclick", { bubbles: true, button: 1 })
    )
    await waitFor(() =>
      expect(api.agentPatchSession).toHaveBeenCalledWith("a", {
        archived: true,
      })
    )
  })

  it("Delete asks for confirmation, then destroys the session", async () => {
    seed(["a", "b"])
    render(<ChatTabs />)
    fireEvent.contextMenu(screen.getAllByRole("tab")[0])
    fireEvent.click(await screen.findByText("Delete"))
    // confirm dialog — cancel is a no-op
    fireEvent.click(await screen.findByText("Cancel"))
    expect(api.agentDeleteSession).not.toHaveBeenCalled()
    // reopen and confirm for real
    fireEvent.contextMenu(screen.getAllByRole("tab")[0])
    fireEvent.click(await screen.findByText("Delete"))
    fireEvent.click(
      await screen.findByText("Delete", { selector: "button" })
    )
    await waitFor(() =>
      expect(api.agentDeleteSession).toHaveBeenCalledWith("a")
    )
    await waitFor(() => expect(useChat.getState().order).toEqual(["b"]))
    expect(useChat.getState().chats["a"]).toBeUndefined()
  })

  it("the history menu lists archived chats and reopens them", async () => {
    seed(["a"])
    useChat.setState((s) => ({
      chats: {
        ...s.chats,
        old: chat(sess("old", "archived chat", { archived: 1 })),
      },
    }))
    render(<ChatTabs />)
    // Radix dropdowns open on pointerdown, not click
    fireEvent.pointerDown(screen.getByLabelText("chat history"), {
      button: 0,
      ctrlKey: false,
    })
    const item = await screen.findByText("archived chat")
    // open chats list in the menu too — once as a tab, once as history
    expect(screen.getAllByText("chat a")).toHaveLength(2)
    fireEvent.click(item)
    await waitFor(() =>
      expect(api.agentPatchSession).toHaveBeenCalledWith("old", {
        archived: false,
      })
    )
    await waitFor(() =>
      expect(useChat.getState().order).toContain("old")
    )
    expect(useChat.getState().active).toBe("old")
  })

  it("history shows relative time, not the message count", async () => {
    useChat.setState({
      chats: {
        a: chat(
          sess("a", "recent", {
            archived: 1,
            message_count: 42,
            created_at: "2020-01-01 00:00:00",
            last_activity: new Date(Date.now() - 15 * 60_000)
              .toISOString()
              .replace("T", " ")
              .slice(0, 19),
          })
        ),
      },
      order: [],
      active: null,
    })
    render(<ChatTabs />)
    fireEvent.pointerDown(screen.getByLabelText("chat history"), {
      button: 0,
      ctrlKey: false,
    })
    await screen.findByText("recent")
    expect(screen.getByText("15 mins ago")).toBeTruthy()
    expect(screen.queryByText(/msgs/)).toBeNull()
  })

  it("history badges forked chats with a fork icon", async () => {
    useChat.setState({
      chats: {
        a: chat(sess("a", "origin", { archived: 1 })),
        b: chat(
          sess("b", "origin", { archived: 1, forked_from: "a" })
        ),
      },
      order: [],
      active: null,
    })
    render(<ChatTabs />)
    fireEvent.pointerDown(screen.getByLabelText("chat history"), {
      button: 0,
      ctrlKey: false,
    })
    await screen.findAllByText("origin")
    const badge = screen.getByLabelText("forked chat")
    expect(
      screen
        .getAllByText("origin")
        .map((t) => t.closest("[role='menuitem']"))
        .find((el) => el?.contains(badge))
    ).toBeTruthy()
  })

  it("history shows a running spinner for a closed streaming chat", async () => {
    useChat.setState({
      chats: {
        a: chat(sess("a", "streaming", { archived: 1 })),
        b: chat(sess("b", "settled", { archived: 1 })),
      },
      order: [],
      active: null,
    })
    // the turn outlives its tab — live state comes from the agent
    // store, seeded by ws events or GET /agent/running on refresh
    useAgent.setState({
      turns: {
        a: {
          running: true, stream: "mid", thinking: "", asks: [],
          phase: null, tools: {}, queued: [], steered: [],
        },
        b: {
          running: false, stream: "", thinking: "", asks: [],
          phase: null, tools: {}, queued: [], steered: [],
        },
      },
    })
    render(<ChatTabs />)
    fireEvent.pointerDown(screen.getByLabelText("chat history"), {
      button: 0,
      ctrlKey: false,
    })
    await screen.findByText("streaming")
    const spinners = screen.getAllByLabelText("running")
    expect(spinners).toHaveLength(1)
    expect(
      screen.getByText("streaming").closest("[role='menuitem']")
        ?.contains(spinners[0])
    ).toBe(true)
  })
})
