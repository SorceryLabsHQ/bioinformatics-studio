/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { create } from "zustand"
import {
  api,
  type Routine,
  type RoutineHook,
  type RoutineSpec,
  type RoutineRun,
  type RoutineApproval,
} from "@/lib/api"
import { track } from "@/lib/posthog"

/* Agents are server-side routines now — this store is a thin cache
 * over /api/agent/routines. load() hydrates on dialog open; every
 * mutation POSTs/PATCHes then rewrites the row from the server's
 * response so the UI always shows what the server validated. */

export type AgentTrigger = "manual" | "schedule" | "watch" | "mention"

export interface Agent {
  id: string
  name: string
  description: string
  /** plain-language task the agent runs each fire */
  instructions: string
  /** free-text tone/role the run's prompt carries */
  personality: string
  trigger: AgentTrigger
  /** display string — schedule text or watched path */
  triggerDetail: string
  /** folders / notebooks / files the agent may read (comma-joined) */
  context: string
  model: string
  /** hook kinds — file_created | run_finished | chat_mention */
  hooks: string[]
  mode: "full" | "auto" | "hitl"
  cooldown_s: number
  enabled: boolean
  /** epoch ms */
  createdAt: number
  nextRunAt: number | null
  lastRunAt: number | null
  failStreak: number
  /** the routine's chat tab — every run appends its turn there
   *  (unless freshChat mints a new one per run) */
  chatSessionId: string | null
  /** each run opens its own chat instead of sharing the agent's tab */
  freshChat?: boolean
  /** the stored agent-avatar seed — stable across renames; '' = use
   *  the name */
  avatarSeed: string
  /** server-shipped agent — can't be deleted */
  builtin?: boolean
  /** the server's structured trigger_detail / hooks — Edit → Save must
   *  hand these back untouched unless the user changed them (the
   *  display text can't be parsed back losslessly) */
  triggerRaw: Record<string, unknown>
  hooksRaw: RoutineHook[]
}

/* what the create/edit form produces — serialized to a RoutineSpec
 * by toSpec() below */
export interface AgentDraft {
  name: string
  instructions: string
  personality: string
  trigger: AgentTrigger
  triggerDetail: string
  context: string
  model: string
  hooks: string[]
  mode: "full" | "auto" | "hitl"
  cooldown_s: number
  /** each run opens its own chat instead of sharing the agent's tab */
  freshChat?: boolean
  /** agent-avatar seed — empty = derive from the name */
  avatarSeed?: string
  /** set when editing an existing agent — see Agent.triggerRaw */
  triggerRaw?: Record<string, unknown>
  hooksRaw?: RoutineHook[]
}

/* -- schedule text -> structured detail ----------------------------------
 * The server validates, so this only needs to catch the phrasing the
 * compile step produces; unparseable text falls back to a 1h interval
 * the user can fix on the review step (it's shown, not hidden). */

/* "every two hours", "every other day", "every half hour" — people
 * write numbers as words as often as digits */
const NUM_WORDS: Record<string, number> = {
  a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6,
  seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
  fifteen: 15, twenty: 20, thirty: 30, forty: 40, "forty-five": 45,
  fortyfive: 45, sixty: 60, other: 2,
}

function parseInterval(text: string): number | null {
  if (/\bevery\s+half\s+(?:an?\s+)?hour\b|\bhalf[- ]hourly\b/i.test(text))
    return 1800
  const m = text.match(
    new RegExp(
      "every\\s+(\\d+(?:\\.\\d+)?|" +
        Object.keys(NUM_WORDS).join("|") +
        ")?\\s*(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|w|fortnights?|months?)\\b",
      "i"
    )
  )
  if (!m) {
    if (/\bhourly\b/i.test(text)) return 3600
    if (/\bdaily\b|\bnightly\b|\bovernight\b|\bmornings?\b|\bafternoons?\b|\bevenings?\b/i.test(text))
      return 86400
    if (/\bweekdays?\b|\bweekends?\b/i.test(text)) return 86400
    if (/\bweekly\b/i.test(text)) return 604800
    if (/\bmonthly\b/i.test(text)) return 2592000
    return null
  }
  const raw = (m[1] ?? "").toLowerCase()
  const n = raw === "" ? 1 : /^\d/.test(raw) ? parseFloat(raw) : NUM_WORDS[raw] ?? 1
  const unit = m[2].toLowerCase().replace(/s$/, "")
  const mult =
    unit === "second" || unit === "sec" || unit === "" ? 1
    : unit === "minute" || unit === "min" || unit === "m" ? 60
    : unit === "hour" || unit === "hr" || unit === "h" ? 3600
    : unit === "day" || unit === "d" ? 86400
    : unit === "week" || unit === "w" ? 604800
    : unit === "fortnight" ? 1209600
    : 2592000 // month
  return Math.round(n * mult)
}

function parseTod(text: string): string | null {
  const m = text.match(/\b(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i)
  if (m) {
    let h = parseInt(m[1], 10)
    const min = m[2] ?? "00"
    if (m[3].toLowerCase() === "pm" && h < 12) h += 12
    if (m[3].toLowerCase() === "am" && h === 12) h = 0
    return `${String(h).padStart(2, "0")}:${min}`
  }
  const m2 = text.match(/\bat\s+(\d{1,2}):(\d{2})\b/i)
  if (m2) return `${m2[1].padStart(2, "0")}:${m2[2]}`
  /* bare HH:MM ("weekdays 9:00") — in schedule text it's a time */
  const m3 = text.match(/\b(\d{1,2}):(\d{2})\b/)
  if (m3) return `${m3[1].padStart(2, "0")}:${m3[2]}`
  return null
}

const WD: Record<string, number> = {
  monday: 0, tuesday: 1, wednesday: 2, thursday: 3,
  friday: 4, saturday: 5, sunday: 6,
}
/* "monday" or "mon" — describeDetail prints the short form */
const dayRe = (name: string) =>
  new RegExp(`\\b(?:${name}|${name.slice(0, 3)})s?\\b`)

/* epoch seconds of the next local HH:MM — the server wants a concrete
 * instant for a one-shot, not a clock time */
function nextOccurrence(tod: string): number {
  const [h, m] = tod.split(":").map(Number)
  const d = new Date()
  d.setHours(h, m, 0, 0)
  if (d.getTime() <= Date.now()) d.setDate(d.getDate() + 1)
  return d.getTime() / 1000
}

/** free text → the structured schedule the server validates */
export function scheduleDetailFromText(
  text: string
): Record<string, unknown> {
  return scheduleDetail(text)
}

function scheduleDetail(text: string): Record<string, unknown> {
  const t = text.trim().toLowerCase()
  const tod = parseTod(t)
  const days = Object.keys(WD)
    .filter((d) => dayRe(d).test(t))
    .map((d) => WD[d])
  const secs = parseInterval(t)

  /* "every hour on monday and tuesday" — cadence inside named days,
   * not once-per-day weekly */
  if (days.length && secs)
    return {
      kind: "weekly_interval",
      interval_s: secs,
      weekdays: days,
      tz: Intl.DateTimeFormat().resolvedOptions().timeZone ?? "",
    }
  if (/\bonce\b|\bjust once\b|\bonly once\b/.test(t))
    return {
      kind: "once",
      at: tod ? nextOccurrence(tod) : Date.now() / 1000 + 60,
    }
  if (days.length && (tod || /\bweekly\b|\bevery\b/.test(t)))
    return {
      kind: "weekly",
      time_of_day: tod ?? "09:00",
      weekdays: days,
      tz: Intl.DateTimeFormat().resolvedOptions().timeZone ?? "",
    }
  if (/\bweekdays?\b/.test(t) && tod)
    return {
      kind: "weekly",
      time_of_day: tod,
      weekdays: [0, 1, 2, 3, 4],
      tz: Intl.DateTimeFormat().resolvedOptions().timeZone ?? "",
    }
  if (/\bweekends?\b/.test(t) && tod)
    return {
      kind: "weekly",
      time_of_day: tod,
      weekdays: [5, 6],
      tz: Intl.DateTimeFormat().resolvedOptions().timeZone ?? "",
    }
  if (tod && /\bdaily|every day|mornings?|afternoons?|evenings?|nightly|overnight/.test(t))
    return {
      kind: "daily",
      time_of_day: tod,
      tz: Intl.DateTimeFormat().resolvedOptions().timeZone ?? "",
    }
  if (tod) // bare "at 07:45" — take it to mean daily
    return {
      kind: "daily",
      time_of_day: tod,
      tz: Intl.DateTimeFormat().resolvedOptions().timeZone ?? "",
    }
  if (secs && secs >= 5) return { kind: "interval", interval_s: secs }
  /* unparseable text still yields a valid spec — the review card
   * shows the resolved form so the user sees what they got */
  return { kind: "interval", interval_s: 3600 }
}

/* -- detail -> display text (reverse of the above) ----------------------- */

export function describeDetail(
  detail: Record<string, unknown>
): string {
  const kind = String(detail.kind ?? "")
  if (kind === "interval") {
    const s = Number(detail.interval_s ?? 0)
    if (s < 120) return `every ${Math.round(s)}s`
    if (s < 7200) return `every ${Math.round(s / 60)} min`
    if (s < 172800) return `every ${+(s / 3600).toFixed(1)} h`
    return `every ${+(s / 86400).toFixed(1)} d`
  }
  const tod = String(detail.time_of_day ?? "??:??")
  const tz = String(detail.tz ?? "")
  if (kind === "daily") return `daily ${tod}${tz ? ` ${tz}` : ""}`
  if (kind === "weekly") {
    const names = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]
    const days = (detail.weekdays as number[] | undefined) ?? []
    const label =
      days.length === 5 && days.every((d, i) => d === i)
        ? "weekdays"
        : days.map((d) => names[d] ?? "?").join("/") || "weekly"
    return `${label} ${tod}${tz ? ` ${tz}` : ""}`
  }
  if (kind === "weekly_interval") {
    const s = Number(detail.interval_s ?? 0)
    const names = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]
    const days = ((detail.weekdays as number[] | undefined) ?? [])
      .map((d) => names[d] ?? "?")
      .join("/")
    const cadence =
      s < 120 ? `every ${Math.round(s)}s`
      : s < 7200 ? `every ${Math.round(s / 60)} min`
      : s < 172800 ? `every ${+(s / 3600).toFixed(1)} h`
      : `every ${+(s / 86400).toFixed(1)} d`
    return `${cadence} on ${days}`
  }
  if (kind === "once") {
    const at = Number(detail.at)
    return at
      ? `once ${new Date(at * 1000).toLocaleString(undefined, {
          month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
        })}`
      : "once"
  }
  return ""
}

/** "every hour, monday and every hour on tuesday" → the resolved
 *  trigger label the review card shows — what the backend will
 *  actually schedule, not the raw phrase */
export function resolveScheduleText(text: string): string {
  return describeDetail(scheduleDetail(text))
}

/* -- row <-> view model ---------------------------------------------------- */

/* the text a trigger is shown as — and what an unedited form compares
 * against to know the user didn't touch it */
export function triggerText(
  trig: AgentTrigger,
  d: Record<string, unknown>
): string {
  return trig === "watch"
    ? String(d.path ?? "")
    : trig === "schedule"
      ? describeDetail(d)
      : ""
}

export function fromRow(r: Routine): Agent {
  const d = r.trigger_detail ?? {}
  const trig =
    r.trigger_kind === "schedule" || r.trigger_kind === "watch" ||
    r.trigger_kind === "mention"
      ? (r.trigger_kind as AgentTrigger)
      : "manual"
  return {
    id: r.id,
    name: r.name,
    description: r.description,
    instructions: r.instructions,
    personality: r.personality ?? "",
    trigger: trig,
    triggerDetail: triggerText(trig, d),
    context: (r.context ?? []).join(", "),
    model: r.model,
    hooks: (r.hooks ?? []).map((h) => h.kind),
    mode: r.mode === "full" ? "full" : r.mode === "auto" ? "auto" : "hitl",
    cooldown_s: r.cooldown_s ?? 0,
    enabled: !!r.enabled,
    createdAt: Date.parse(r.created_at) || Date.now(),
    nextRunAt: r.next_run_at,
    lastRunAt: r.last_run_at,
    failStreak: r.fail_streak ?? 0,
    chatSessionId: r.chat_session_id ?? null,
    freshChat: !!r.fresh_chat,
    avatarSeed: r.avatar_seed ?? "",
    builtin: !!r.builtin,
    triggerRaw: d,
    hooksRaw: r.hooks ?? [],
  }
}

export function toSpec(d: AgentDraft): RoutineSpec {
  /* an untouched trigger goes back exactly as the server sent it —
   * the display text ("every 2 h", "Mon/Wed 09:00") can't be parsed
   * back losslessly, and a watch carries settle_s/condition the form
   * never shows. The shape check stops a watch's detail being reused
   * after the user switched the trigger kind. */
  const raw = d.triggerRaw
  const untouched =
    !!raw &&
    ((d.trigger === "schedule" && typeof raw.kind === "string") ||
      (d.trigger === "watch" && typeof raw.path === "string")) &&
    d.triggerDetail.trim() === triggerText(d.trigger, raw)
  const trigger_detail = untouched
    ? raw
    : d.trigger === "schedule"
      ? scheduleDetail(d.triggerDetail)
      : d.trigger === "watch"
        ? { path: d.triggerDetail.trim() }
        : {}
  return {
    name: d.name,
    instructions: d.instructions,
    personality: d.personality,
    mode: d.mode,
    model: d.model,
    trigger_kind: d.trigger,
    trigger_detail,
    /* a hook that was already there keeps its path/condition; a new
     * one is a bare {kind}; a removed one is simply gone */
    hooks: d.hooks.map(
      (k) => d.hooksRaw?.find((h) => h.kind === k) ?? { kind: k }
    ),
    cooldown_s: d.cooldown_s,
    context: d.context
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    fresh_chat: !!d.freshChat,
    /* undefined drops off the wire — a spec with no seed keeps the
     * stored one on patch, and create falls back to the name */
    avatar_seed: d.avatarSeed || undefined,
  }
}

/* user-scoped agent preferences — persisted via /api/settings so they
 * follow the user across windows and machines */
export interface AgentPrefs {
  /** toast when an agent run starts */
  notifyFire: boolean
  /** toast when a run finishes or is cancelled */
  notifyDone: boolean
  /** toast when a run fails */
  notifyFailed: boolean
  /** toast linger in ms — 0 means sonner's default (~4s) */
  toastMs: number
}

export const PREF_DEFAULTS: AgentPrefs = {
  notifyFire: true,
  notifyDone: true,
  notifyFailed: true,
  toastMs: 10_000,
}

export const PREF_KEYS: Record<keyof AgentPrefs, string> = {
  notifyFire: "agents.notify.fire",
  notifyDone: "agents.notify.done",
  notifyFailed: "agents.notify.failed",
  toastMs: "agents.notify.toast_ms",
}

type AgentsState = {
  agents: Agent[]
  selected: string | null
  loaded: boolean
  error: string | null
  prefs: AgentPrefs
  prefsLoaded: boolean
  load: () => Promise<void>
  loadPrefs: () => Promise<void>
  setPref: <K extends keyof AgentPrefs>(k: K, v: AgentPrefs[K]) => void
  /** ws `settings.changed` → live pref update; true when the key was
   *  one of ours */
  applyPrefKey: (key: string, value: unknown) => boolean
  add: (a: AgentDraft) => Promise<Agent>
  /** create from a server-compiled spec — trigger_detail is already
   *  structured, no text re-parse */
  addSpec: (spec: RoutineSpec) => Promise<Agent>
  update: (id: string, a: AgentDraft) => Promise<Agent>
  select: (id: string | null) => void
  toggle: (id: string) => Promise<void>
  /** flip the chat mode — true = each run opens its own chat,
   *  false = runs append to the agent's one persistent tab */
  setFreshChat: (id: string, on: boolean) => Promise<void>
  remove: (id: string) => Promise<void>
  /** fire a manual run — returns the run row */
  run: (id: string) => Promise<RoutineRun>
  runs: (id: string) => Promise<RoutineRun[]>
  approvals: () => Promise<RoutineApproval[]>
}

export const useAgents = create<AgentsState>((set, get) => ({
  agents: [],
  selected: null,
  loaded: false,
  error: null,
  prefs: { ...PREF_DEFAULTS },
  prefsLoaded: false,

  loadPrefs: async () => {
    try {
      const all = await api.settings("user")
      const prefs = { ...PREF_DEFAULTS }
      for (const k of Object.keys(PREF_KEYS) as (keyof AgentPrefs)[]) {
        const v = all[PREF_KEYS[k]]
        if (typeof v === typeof prefs[k] && v !== undefined)
          (prefs as Record<string, unknown>)[k] = v
      }
      set({ prefs, prefsLoaded: true })
    } catch {
      set({ prefsLoaded: true })
    }
  },

  setPref: (k, v) => {
    set((s) => ({ prefs: { ...s.prefs, [k]: v } }))
    api.setSetting(PREF_KEYS[k], v, "user").catch(() => {})
  },

  applyPrefKey: (key, value) => {
    const k = (Object.keys(PREF_KEYS) as (keyof AgentPrefs)[]).find(
      (x) => PREF_KEYS[x] === key
    )
    if (!k) return false
    set((s) => ({ prefs: { ...s.prefs, [k]: value as never } }))
    return true
  },

  load: async () => {
    try {
      const { routines } = await api.routines()
      set({ agents: routines.map(fromRow), loaded: true, error: null })
    } catch (e) {
      set({ loaded: true, error: e instanceof Error ? e.message : "load failed" })
    }
  },

  add: async (draft) => {
    const { routine } = await api.createRoutine(toSpec(draft))
    const agent = fromRow(routine)
    track("agent_created")
    set((s) => ({ agents: [...s.agents, agent], selected: agent.id }))
    return agent
  },

  addSpec: async (spec) => {
    const { routine } = await api.createRoutine(spec)
    const agent = fromRow(routine)
    track("agent_created")
    set((s) => ({ agents: [...s.agents, agent], selected: agent.id }))
    return agent
  },

  update: async (id, draft) => {
    const { routine } = await api.patchRoutine(id, toSpec(draft))
    const agent = fromRow(routine)
    set((s) => ({
      agents: s.agents.map((x) => (x.id === id ? agent : x)),
      selected: id,
    }))
    return agent
  },

  select: (id) => set({ selected: id }),

  toggle: async (id) => {
    const a = get().agents.find((x) => x.id === id)
    if (!a) return
    const { routine } = await api.patchRoutine(id, { enabled: !a.enabled })
    const next = fromRow(routine)
    set((s) => ({
      agents: s.agents.map((x) => (x.id === id ? next : x)),
    }))
  },

  setFreshChat: async (id, on) => {
    const { routine } = await api.patchRoutine(id, { fresh_chat: on })
    const next = fromRow(routine)
    set((s) => ({
      agents: s.agents.map((x) => (x.id === id ? next : x)),
    }))
  },

  remove: async (id) => {
    await api.deleteRoutine(id)
    set((s) => ({
      agents: s.agents.filter((x) => x.id !== id),
      selected: s.selected === id ? null : s.selected,
    }))
  },

  run: async (id) => {
    track("agent_run_started", { agent_id: id })
    return (await api.runRoutine(id)).run
  },
  runs: async (id) => (await api.routineRuns(id)).runs,
  approvals: async () => (await api.routineApprovals()).approvals,
}))
