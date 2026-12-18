/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useEffect } from "react"
import { useChat } from "@/stores/chat"
import { usePanes } from "@/stores/panes"
import { ChatTabs } from "./chat-tabs"
import { ChatConversation } from "./chat-conversation"
import { initChat } from "@/lib/chat-init"

export function ChatPanel() {
  const chats = useChat((s) => s.chats)
  const active = useChat((s) => s.active)

  useEffect(() => {
    void initChat()
  }, [])

  const chat = active ? chats[active] : null

  return (
    <div
      className="flex h-full min-h-0 flex-col bg-card"
      onDragOver={(e) => {
        /* a chat tab dragged back home — claim it before a wrapping
         * pane (this surface can itself be docked) shows split zones */
        const d = usePanes.getState().drag
        if (d?.tab.kind !== "chat") return
        e.preventDefault()
        e.stopPropagation()
        e.dataTransfer.dropEffect = "move"
      }}
      onDrop={(e) => {
        const s = usePanes.getState()
        const d = s.drag
        if (!d || d.tab.kind !== "chat") return
        e.preventDefault()
        e.stopPropagation()
        s.endDrag()
        /* the move's return leg — a session-bound tab restores to the
         * strip (un-archive); the whole-surface copy just closes */
        if (d.tab.sessionId) void useChat.getState().openChat(d.tab.sessionId)
        s.closeTab(d.fromArea, d.fromPane, d.tab.id)
      }}
    >
      <ChatTabs />

      {chat ? (
        <ChatConversation chat={chat} />
      ) : (
        <div className="flex flex-1 items-center justify-center text-xs text-muted-foreground">
          <button
            onClick={() => void useChat.getState().newChat()}
            className="rounded-md border border-border px-3 py-1.5 hover:bg-accent"
          >
            Start a chat
          </button>
        </div>
      )}
    </div>
  )
}
