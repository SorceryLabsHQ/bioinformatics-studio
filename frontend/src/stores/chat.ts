/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Chat foundation — one store, many isolated conversations.

Backend is the authority: sessions live in agent_sessions, messages in
agent_messages keyed by session_id. This store mirrors that shape —
chats[id] holds ONLY that session's state, so tabs can never
contaminate each other: sending in chat A touches chats[A] alone, and
live ws events route to their session by session_id.

Message ordering is by row id (backend AUTOINCREMENT), not arrival
time — the REST response and the ws broadcast can arrive in either
order, so every append dedupes by id and re-sorts.
*/

import { create } from "zustand"
import {
  api,
  type AgentFlags,
  type AgentMessage,
  type AgentModelInfo,
  type AgentSession,
  type MessageMeta,
  type PermissionMode,
} from "@/lib/api"
import { subscribeWs, type WsEvent } from "@/lib/ws"
import { appendToken } from "@/lib/mentions"
import { track } from "@/lib/posthog"
import { useAgent } from "@/stores/agent"

export interface Chat {
  session: AgentSession
  messages: AgentMessage[]
  /** messages were fetched at least once — ws rows only merge into
   *  loaded chats (an unloaded chat refetches on activate) */
  loaded: boolean
  sending: boolean
  draft: string
  error: string | null
}

const DEFAULT_FLAGS: AgentFlags = {
  permission_mode: "adept",
  db_queries_enabled: true,
  compaction_enabled: true,
  memory_enabled: true,
  ingest_mode: "auto",
}

interface ChatStore {
  chats: Record<string, Chat>
  /** tab order — order[], not chats keys, so object enumeration order
   *  (which reorders integer-like keys) can never scramble the strip */
  order: string[]
  active: string | null
  flags: AgentFlags
  models: AgentModelInfo[]
  /** paid-tier cloud catalog from /api/agent/models — the picker
   *  renders it as locked upsell rows when the plan is free */
  hosted: AgentModelInfo[]
  /** last-picked model, user-scope backend setting (agent.model) —
   *  the default new chats arm with; the per-chat pick still lives on
   *  the session row */
  defaultModel: string | null
  wsLive: boolean

  init: () => Promise<void>
  newChat: (model?: string) => Promise<string>
  /** close = archive: the tab leaves but the chat stays in history */
  closeChat: (id: string) => Promise<void>
  /** delete = destroy: session + messages are gone server-side */
  deleteChat: (id: string) => Promise<void>
  /** pull a chat out of history — un-archives and focuses the tab */
  openChat: (id: string) => Promise<void>
  /** duplicate a chat (session + messages cloned server-side) and
   *  switch to the copy — the new tab lands last. `until` branches
   *  mid-chat — clones only up to that message id */
  forkChat: (id: string, until?: number) => Promise<void>
  closeOthers: (id: string) => Promise<void>
  closeRight: (id: string) => Promise<void>
  closeAll: () => Promise<void>
  activate: (id: string) => Promise<void>
  /** fetch a session's transcript WITHOUT touching `active` — for
   *  off-strip views (a chat docked as a pane tab); activate() would
   *  also focus the rail's copy and re-duplicate the surface */
  loadChat: (id: string) => Promise<void>
  setDraft: (id: string, draft: string) => void
  /** surface a client-side block on the conversation row (plan gates,
   *  pre-send rejections) — the same slot send() errors use */
  setError: (id: string, error: string | null) => void
  /** drop a mention token into the draft (Cmd+L, Send to AI) — the
   *  token IS the attachment; deduped, space-appended */
  appendDraftToken: (id: string, token: string) => void
  send: (id: string, content: string, meta?: MessageMeta) => Promise<void>
  /** cancel the session's running turn — turn_end over ws settles
   *  the live state; this just fires the request */
  stop: (id: string) => Promise<void>
  setModel: (id: string, model: string) => Promise<void>
  /** auto=true marks a machine-derived title the backend titler may
   *  still revise; any other write is user-owned permanently */
  setTitle: (id: string, title: string, auto?: boolean) => Promise<void>
  patchFlags: (patch: Partial<AgentFlags>) => Promise<void>
  /** re-probe the model catalog — daemons/providers come and go after
   *  init, so the picker refetches every time it opens */
  refreshModels: () => Promise<void>
}

/** registry returns capability dicts, the offline ollama fallback
 *  returns bare names — one shape for consumers */
function toModelInfos(
  models: (string | AgentModelInfo)[]
): AgentModelInfo[] {
  return models.map((m) => (typeof m === "string" ? { name: m } : m))
}

function putChat(
  chats: Record<string, Chat>,
  id: string,
  fn: (c: Chat) => Chat
): Record<string, Chat> {
  const cur = chats[id]
  if (!cur) return chats
  return { ...chats, [id]: fn(cur) }
}

/** remove a tab and pick a sane next active — the neighbor left of the
 *  closed tab, same as the file tab bar */
function dropTab(
  order: string[],
  active: string | null,
  id: string
): { order: string[]; active: string | null } {
  const next = order.filter((x) => x !== id)
  return {
    order: next,
    active:
      active === id
        ? (next[Math.max(0, order.indexOf(id) - 1)] ?? null)
        : active,
  }
}

/** append-or-merge by row id, sorted — ws broadcast and REST response
 *  can land in either order, id sort makes the result identical */
function mergeMessages(
  existing: AgentMessage[],
  incoming: AgentMessage[]
): AgentMessage[] {
  const byId = new Map(existing.map((m) => [m.id, m]))
  for (const m of incoming) byId.set(m.id, m)
  return [...byId.values()].sort((a, b) => a.id - b.id)
}

/* one in-flight create shared by every caller — Ctrl+L pressed twice
 * while the POST is pending (or StrictMode's double init on an empty
 * store) must not mint two sessions */
let newChatInFlight: Promise<string> | null = null
let initInFlight: Promise<void> | null = null

export const useChat = create<ChatStore>((set, get) => ({
  chats: {},
  order: [],
  active: null,
  flags: DEFAULT_FLAGS,
  models: [],
  hosted: [],
  defaultModel: null,
  wsLive: false,

  init: () => {
    if (!initInFlight)
      initInFlight = _init(set, get).finally(() => {
        initInFlight = null
      })
    return initInFlight
  },

  newChat: (model) => {
    // callers that raced an in-flight create share its session instead
    // of minting a second tab
    if (newChatInFlight) return newChatInFlight
    newChatInFlight = _newChat(set, get, model).finally(() => {
      newChatInFlight = null
    })
    return newChatInFlight
  },

  closeChat: async (id) => {
    // archive, not delete — the chat stays reachable via History.
    // Best-effort: if the PATCH fails (gone row, network hiccup) the
    // tab still drops — a failed server sync must never strand it.
    try {
      const session = await api.agentPatchSession(id, { archived: true })
      set((s) => ({
        chats: putChat(s.chats, id, (c) => ({ ...c, session })),
        ...dropTab(s.order, s.active, id),
      }))
    } catch {
      set((s) => dropTab(s.order, s.active, id))
    }
  },

  deleteChat: async (id) => {
    // server-side delete first — a vanished row can't leave a zombie
    // tab. The tab drops either way (a 404 row is already gone; on a
    // real failure History's server-driven list keeps it reachable),
    // and the error still propagates so the caller can surface it.
    try {
      await api.agentDeleteSession(id)
    } finally {
      set((s) => {
        const chats = { ...s.chats }
        delete chats[id]
        return { chats, ...dropTab(s.order, s.active, id) }
      })
    }
  },

  openChat: async (id) => {
    const chat = get().chats[id]
    if (chat && !chat.session.archived) {
      // already open — just focus it; ensure the strip still lists it
      // (a docked-tab restore can race a locally-dropped chip entry)
      set((s) => ({
        active: id,
        order: s.order.includes(id) ? s.order : [...s.order, id],
      }))
      return get().activate(id)
    }
    const session = await api.agentPatchSession(id, { archived: false })
    set((s) => ({
      chats: putChat(s.chats, id, (c) => ({ ...c, session })),
      order: s.order.includes(id) ? s.order : [...s.order, id],
      active: id,
    }))
    await get().activate(id)
  },

  forkChat: async (id, until) => {
    const session = await api.agentForkSession(id, until)
    // register + focus; activate fetches the cloned history on demand
    // (loaded:false) so the fork shows the full transcript
    set((s) => ({
      chats: {
        ...s.chats,
        [session.id]:
          s.chats[session.id] ??
          {
            session,
            messages: [],
            loaded: false,
            sending: false,
            draft: "",
            error: null,
          },
      },
      order: s.order.includes(session.id) ? s.order : [...s.order, session.id],
      active: session.id,
    }))
    await get().activate(session.id)
  },

  // close-ops for the tab context menu — each archive is a server round
  // trip; allSettled keeps one failure from stranding the rest
  closeOthers: async (id) => {
    await Promise.allSettled(
      get().order.filter((x) => x !== id).map(get().closeChat)
    )
  },
  closeRight: async (id) => {
    const i = get().order.indexOf(id)
    if (i < 0) return
    await Promise.allSettled(get().order.slice(i + 1).map(get().closeChat))
  },
  closeAll: async () => {
    await Promise.allSettled(get().order.map(get().closeChat))
  },

  activate: async (id) => {
    set({ active: id })
    await get().loadChat(id)
  },

  loadChat: async (id) => {
    const chat = get().chats[id]
    if (!chat || chat.loaded) return
    try {
      const detail = await api.agentSession(id)
      set((s) => ({
        chats: putChat(s.chats, id, (c) => ({
          ...c,
          messages: mergeMessages(c.messages, detail.messages),
          loaded: true,
          error: null,
        })),
      }))
    } catch (e) {
      set((s) => ({
        chats: putChat(s.chats, id, (c) => ({
          ...c,
          error: e instanceof Error ? e.message : "failed to load",
        })),
      }))
    }
  },

  setDraft: (id, draft) =>
    set((s) => ({ chats: putChat(s.chats, id, (c) => ({ ...c, draft })) })),
  setError: (id, error) =>
    set((s) => ({ chats: putChat(s.chats, id, (c) => ({ ...c, error })) })),
  appendDraftToken: (id, token) =>
    set((s) => ({
      chats: putChat(s.chats, id, (c) => ({
        ...c,
        draft: appendToken(c.draft, token),
      })),
    })),

  send: async (id, content, meta) => {
    const chat = get().chats[id]
    if (!chat || chat.sending) return
    const text = content.trim()
    if (!text) return
    track("chat_message_sent", {
      model: chat.session.model ?? "default",
      mode: get().flags.permission_mode,
      has_attachments: !!meta?.attachments?.length,
      has_mentions: !!meta?.mentions?.length,
      has_skills: !!meta?.skills?.length,
    })
    set((s) => ({
      chats: putChat(s.chats, id, (c) => ({
        ...c,
        sending: true,
        draft: "",
        error: null,
      })),
    }))
    // per-send context: current flag mode + the chat's model + whatever
    // the caller attached (@-mentions, skills)
    const fullMeta: MessageMeta = {
      mode: get().flags.permission_mode,
      model: chat.session.model ?? undefined,
      ...meta,
    }
    try {
      const res = await api.agentSend(id, text, fullMeta)
      // the response carries only the user row — the assistant's rows
      // stream in over ws (agent.delta → agent.message) and merge via
      // handleWs; sending flips back here because this is "request
      // acknowledged", not "turn complete" (that's useAgent.running)
      // `queued` is the authoritative mid-turn signal — the turn's
      // first event can lag the send by seconds on a thinking model,
      // and without it the bubble looks accepted-but-ignored
      if (res.queued) useAgent.getState().markQueued(id, res.user.id)
      set((s) => ({
        chats: putChat(s.chats, id, (c) => ({
          ...c,
          sending: false,
          messages: mergeMessages(c.messages, [res.user]),
        })),
      }))
      // first message becomes the tab title when unset — marked auto
      // so the backend titler may replace it with the model's
      if (!chat.session.title) {
        const title = text.length > 28 ? text.slice(0, 28) + "…" : text
        void get().setTitle(id, title, true)
      }
    } catch (e) {
      track("chat_error", {
        model: chat.session.model ?? "default",
        mode: get().flags.permission_mode,
      })
      set((s) => ({
        chats: putChat(s.chats, id, (c) => ({
          ...c,
          sending: false,
          error: e instanceof Error ? e.message : "send failed",
        })),
      }))
    }
  },

  stop: async (id) => {
    await api.agentStop(id)
  },

  setModel: async (id, model) => {
    const session = await api.agentPatchSession(id, { model })
    set((s) => ({
      chats: putChat(s.chats, id, (c) => ({ ...c, session })),
      defaultModel: model,
    }))
    // the pick is also the user's default for future chats — persisted
    // user-scope like every other UI setting, synced across windows via
    // settings.changed
    api.setSetting("agent.model", model, "user").catch(() => {})
  },

  setTitle: async (id, title, auto) => {
    const session = await api.agentPatchSession(
      id, auto ? { title, title_auto: true } : { title })
    set((s) => ({
      chats: putChat(s.chats, id, (c) => ({ ...c, session })),
    }))
  },

  patchFlags: async (patch) => {
    const flags = await api.agentPatchFlags(patch)
    set({ flags })
  },

  refreshModels: async () => {
    try {
      const res = await api.agentModels()
      set({
        models: toModelInfos(res.models),
        hosted: toModelInfos(res.hosted ?? []),
      })
    } catch {
      /* probe is best-effort — the armed model stays either way */
    }
  },
}))

/* the focused session survives a refresh — written user-scope like
 * agent.model, restored by _init. Debounced so rapid tab clicks
 * collapse into one write. */
let activeSaveT: ReturnType<typeof setTimeout> | undefined
useChat.subscribe((s, prev) => {
  if (s.active === prev.active) return
  const id = s.active
  clearTimeout(activeSaveT)
  activeSaveT = setTimeout(
    () =>
      api.setSetting("agent.active_chat", id, "user").catch(() => {}),
    500
  )
})

let catalogWatchers = 0
let catalogTimer: ReturnType<typeof setInterval> | undefined
const refreshCatalog = () => void useChat.getState().refreshModels()

export function watchModelCatalog() {
  if (catalogWatchers++ === 0) {
    catalogTimer = setInterval(refreshCatalog, 60_000)
    window.addEventListener("focus", refreshCatalog)
  }
  return () => {
    if (--catalogWatchers === 0) {
      clearInterval(catalogTimer)
      catalogTimer = undefined
      window.removeEventListener("focus", refreshCatalog)
    }
  }
}

/* -- store bodies (kept out of create() so in-flight dedupe wraps them) -------- */

type Set = (fn: (s: ChatStore) => Partial<ChatStore>) => void
type Get = () => ChatStore

async function _init(set: Set, get: Get): Promise<void> {
  const [sessionsRes, flagsRes, modelsRes, modelSetting, activeSetting] =
    await Promise.allSettled([
      api.agentSessions(),
      api.agentFlags(),
      api.agentModels(),
      api.getSetting("agent.model", "user"),
      api.getSetting("agent.active_chat", "user"),
    ])
  if (
    modelSetting.status === "fulfilled" &&
    typeof modelSetting.value?.value === "string"
  )
    set(() => ({ defaultModel: modelSetting.value.value as string }))
  /* the session that was focused before a refresh — kept user-scope
   * like agent.model; falls back to the first tab when it's gone or
   * no longer open */
  const remembered =
    activeSetting.status === "fulfilled" &&
    typeof activeSetting.value?.value === "string"
      ? activeSetting.value.value
      : null
  if (flagsRes.status === "fulfilled")
    set(() => ({ flags: { ...DEFAULT_FLAGS, ...flagsRes.value } }))
  if (modelsRes.status === "fulfilled")
    set(() => ({
      models: toModelInfos(modelsRes.value.models),
      hosted: toModelInfos(modelsRes.value.hosted ?? []),
    }))
  if (sessionsRes.status === "fulfilled") {
    const sessions = sessionsRes.value.sessions
    const chats: Record<string, Chat> = {}
    for (const s of sessions)
      chats[s.id] = {
        session: s,
        messages: [],
        loaded: false,
        sending: false,
        draft: "",
        error: null,
      }
    // only un-archived sessions are tabs — the rest wait in history
    const order = sessions.filter((s) => !s.archived).map((s) => s.id)
    set((prev) => ({
      chats,
      order,
      active:
        prev.active && order.includes(prev.active)
          ? prev.active
          : remembered && order.includes(remembered)
            ? remembered
            : (order[0] ?? null),
    }))
    if (sessions.length === 0) await get().newChat()
    else if (get().active) await get().activate(get().active!)
  }
  if (!get().wsLive) {
    subscribeWs((ev) => handleWs(ev, set, get))
    set(() => ({ wsLive: true }))
  }
}

async function _newChat(set: Set, get: Get, model?: string): Promise<string> {
  const session = await api.agentCreateSession({
    // explicit caller pick > remembered default > first in catalog
    model: model ?? get().defaultModel ?? get().models[0]?.name,
  })
  set((s) => ({
    chats: {
      ...s.chats,
      [session.id]: {
        session,
        messages: [],
        loaded: true,
        sending: false,
        draft: "",
        error: null,
      },
    },
    order: s.order.includes(session.id)
      ? s.order
      : [...s.order, session.id],
    active: session.id,
  }))
  return session.id
}

/* -- live events -------------------------------------------------------------- */

let chatSocketSeen = false

function handleWs(
  ev: WsEvent,
  set: (fn: (s: ChatStore) => Partial<ChatStore>) => void,
  get: () => ChatStore
) {
  if (ev.type === "ws.open") {
    // the first open is boot, not a reconnect — nothing was missed
    const reconnect = chatSocketSeen
    chatSocketSeen = true
    if (!reconnect) return
    // rows missed during a disconnect gap replay via REST — merge by
    // id so the transcript catches up (the bus never re-sends). Only
    // loaded chats: unfetched ones hydrate on activate
    for (const id of Object.keys(get().chats)) {
      if (!get().chats[id].loaded) continue
      void api
        .agentSession(id)
        .then((detail) =>
          set((s) => ({
            chats: putChat(s.chats, id, (c) => ({
              ...c,
              messages: mergeMessages(c.messages, detail.messages),
            })),
          }))
        )
        .catch(() => {})
    }
    return
  }
  if (ev.type === "agent.message" || ev.type === "agent.tool") {
    // agent.message carries the row directly; agent.tool wraps it —
    // both are persisted rows, merged identically so tool results
    // land live instead of only on the next refetch
    const m =
      ev.type === "agent.message"
        ? (ev.data as AgentMessage)
        : (ev.data as { message?: AgentMessage }).message
    if (!m) return
    set((s) => ({
      chats: putChat(s.chats, m.session_id, (c) =>
        // only merge into fetched chats — an unfetched chat refetches on
        // activate, so a partial ws stream can't give it skewed history
        c.loaded ? { ...c, messages: mergeMessages(c.messages, [m]) } : c
      ),
    }))
  } else if (ev.type === "agent.message_deleted") {
    // a queued steer was cancelled mid-turn — the row persisted on
    // send, so it has to be filtered back out of the transcript
    const d = ev.data as { session_id?: string; id?: number }
    if (!d.session_id || typeof d.id !== "number") return
    set((s) => ({
      chats: putChat(s.chats, d.session_id!, (c) => ({
        ...c,
        messages: c.messages.filter((m) => m.id !== d.id),
      })),
    }))
  } else if (ev.type === "agent.session") {
    // created/patched in ANY window — upsert the session, reconcile
    // the tab strip (archived rows leave it, un-archived join at the end)
    const session = ev.data as AgentSession
    if (!session?.id) return
    set((s) => {
      const chats = {
        ...s.chats,
        [session.id]: s.chats[session.id]
          ? { ...s.chats[session.id], session }
          : {
              session,
              messages: [],
              loaded: false,
              sending: false,
              draft: "",
              error: null,
            },
      }
      if (session.archived)
        return { chats, ...dropTab(s.order, s.active, session.id) }
      const order = s.order.includes(session.id)
        ? s.order
        : [...s.order, session.id]
      return { chats, order }
    })
  } else if (ev.type === "agent.session_deleted") {
    const id = (ev.data as { id?: string }).id
    if (!id) return
    set((s) => {
      const chats = { ...s.chats }
      delete chats[id]
      return { chats, ...dropTab(s.order, s.active, id) }
    })
  } else if (ev.type === "agent.flags") {
    set(() => ({ flags: { ...get().flags, ...(ev.data as AgentFlags) } }))
  } else if (ev.type === "settings.changed") {
    // a model picked in another window becomes the default here too —
    // same cross-window contract as every backend-owned setting
    const d = ev.data as { key?: string; scope?: string; value?: unknown }
    if (d.key === "agent.model" && d.scope === "user")
      set(() => ({
        defaultModel: typeof d.value === "string" ? d.value : null,
      }))
  }
}

export type { PermissionMode }
