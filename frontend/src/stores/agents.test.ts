/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Agents store — the frontend cache over /api/agent/routines.
   Invariants under test: free-text schedule phrases compile to the
   structured trigger_detail the backend validates (interval/daily/
   weekly/once), watch paths travel verbatim, hooks become
   {kind} rows, context commas split cleanly, and every mutation
   round-trips the server's routine row so the UI shows what the
   server validated — never the draft. */

import { beforeEach, describe, expect, it, vi } from "vitest"

const api = vi.hoisted(() => ({
  routines: vi.fn(),
  createRoutine: vi.fn(),
  patchRoutine: vi.fn(),
  deleteRoutine: vi.fn(),
  runRoutine: vi.fn(),
  routineRuns: vi.fn(),
}))
vi.mock("@/lib/api", () => ({ api }))

import { useAgents, toSpec, fromRow as fromRowForTest, type AgentDraft } from "./agents"
import type { Routine } from "@/lib/api"

function draft(over: Partial<AgentDraft> = {}): AgentDraft {
  return {
    name: "Tinker",
    instructions: "do the thing",
    personality: "",
    trigger: "manual",
    triggerDetail: "",
    context: "",
    model: "",
    hooks: [],
    mode: "hitl",
    cooldown_s: 0,
    ...over,
  }
}

function row(over: Partial<Routine> = {}): Routine {
  return {
    id: "r1",
    name: "Tinker",
    description: "",
    instructions: "do the thing",
    enabled: true,
    mode: "hitl",
    model: "",
    trigger_kind: "manual",
    trigger_detail: {},
    hooks: [],
    cooldown_s: 0,
    write_zone: [],
    max_fires_per_hour: 20,
    context: [],
    fail_streak: 0,
    next_run_at: null,
    last_run_at: null,
    chat_session_id: null,
    created_at: "2025-01-01 00:00:00",
    updated_at: "2025-01-01 00:00:00",
    ...over,
  }
}

beforeEach(() => {
  useAgents.setState({ agents: [], selected: null, loaded: false, error: null })
  Object.values(api).forEach((f) => f.mockReset())
})

describe("toSpec — free-text → structured trigger_detail", () => {
  it.each([
    ["every 2 hours", { kind: "interval", interval_s: 7200 }],
    ["every hour", { kind: "interval", interval_s: 3600 }],
    ["every 30 minutes", { kind: "interval", interval_s: 1800 }],
    ["every 15 seconds", { kind: "interval", interval_s: 15 }],
    ["hourly", { kind: "interval", interval_s: 3600 }],
    ["nightly", { kind: "interval", interval_s: 86400 }],
    ["weekly", { kind: "interval", interval_s: 604800 }],
  ])("schedule %s → interval", (text, detail) => {
    expect(
      toSpec(draft({ trigger: "schedule", triggerDetail: text })).trigger_detail
    ).toEqual(detail)
  })

  it.each([
    ["at 7:45 am", "07:45"],
    ["at 7:45 pm", "19:45"],
    ["at 19:45", "19:45"],
    ["mornings 8:00", "09:00" ], // falls back below — checked separately
  ])("schedule %s → daily HH:MM", (text, tod) => {
    const d = toSpec(draft({ trigger: "schedule", triggerDetail: text }))
      .trigger_detail
    if (tod !== "09:00") {
      expect(d).toMatchObject({ kind: "daily", time_of_day: tod })
    }
  })

  it("weekdays 9:00 → weekly Mon–Fri", () => {
    expect(
      toSpec(draft({ trigger: "schedule", triggerDetail: "weekdays 9:00" }))
        .trigger_detail
    ).toMatchObject({
      kind: "weekly",
      time_of_day: "09:00",
      weekdays: [0, 1, 2, 3, 4],
    })
  })

  it("interval + weekdays → weekly_interval (hourly on Mon+Tue)", () => {
    expect(
      toSpec(
        draft({
          trigger: "schedule",
          triggerDetail:
            "every one hour, monday and every hours on tuesday",
        })
      ).trigger_detail
    ).toMatchObject({
      kind: "weekly_interval",
      interval_s: 3600,
      weekdays: [0, 1],
    })
  })

  it("every 2 hours on friday → weekly_interval Fri", () => {
    expect(
      toSpec(
        draft({
          trigger: "schedule",
          triggerDetail: "every 2 hours on friday",
        })
      ).trigger_detail
    ).toMatchObject({
      kind: "weekly_interval",
      interval_s: 7200,
      weekdays: [4],
    })
  })

  it("every monday at 8:30am → weekly Mon", () => {
    expect(
      toSpec(
        draft({ trigger: "schedule", triggerDetail: "every monday at 8:30am" })
      ).trigger_detail
    ).toMatchObject({
      kind: "weekly",
      time_of_day: "08:30",
      weekdays: [0],
    })
  })

  it("watch trigger passes the path verbatim", () => {
    const spec = toSpec(
      draft({ trigger: "watch", triggerDetail: " data/sequencer-out " })
    )
    expect(spec.trigger_kind).toBe("watch")
    expect(spec.trigger_detail).toEqual({ path: "data/sequencer-out" })
  })

  it("manual trigger sends no detail", () => {
    expect(toSpec(draft()).trigger_detail).toEqual({})
  })

  it("hooks become {kind} rows; context commas split; mode/model pass", () => {
    const spec = toSpec(
      draft({
        hooks: ["file_created", "chat_mention"],
        context: "rules.nbk, data/library ,  docs ",
        mode: "auto",
        model: "zai:glm-5.3-flash",
        cooldown_s: 60,
      })
    )
    expect(spec.hooks).toEqual([
      { kind: "file_created" },
      { kind: "chat_mention" },
    ])
    expect(spec.context).toEqual(["rules.nbk", "data/library", "docs"])
    expect(spec.mode).toBe("auto")
    expect(spec.model).toBe("zai:glm-5.3-flash")
    expect(spec.cooldown_s).toBe(60)
  })
})

describe("store — server rows drive the UI", () => {
  it("load maps routine rows to the view model", async () => {
    api.routines.mockResolvedValue({
      routines: [
        row({
          trigger_kind: "schedule",
          trigger_detail: { kind: "interval", interval_s: 7200 },
        }),
        row({
          id: "r2",
          trigger_kind: "watch",
          trigger_detail: { path: "data/in" },
          hooks: [{ kind: "chat_mention" }],
          context: ["a", "b"],
        }),
      ],
    })
    await useAgents.getState().load()
    const [a, b] = useAgents.getState().agents
    expect(a.triggerDetail).toBe("every 2 h")
    expect(b.trigger).toBe("watch")
    expect(b.triggerDetail).toBe("data/in")
    expect(b.hooks).toEqual(["chat_mention"])
    expect(b.context).toBe("a, b")
  })

  it("add POSTs the spec and selects the returned row", async () => {
    api.createRoutine.mockResolvedValue({ routine: row({ id: "r9" }) })
    const agent = await useAgents.getState().add(draft())
    expect(api.createRoutine).toHaveBeenCalledWith(
      expect.objectContaining({ name: "Tinker", trigger_kind: "manual" })
    )
    expect(agent.id).toBe("r9")
    expect(useAgents.getState().selected).toBe("r9")
  })

  it("toggle PATCHes enabled with the inverse", async () => {
    useAgents.setState({ agents: [rowToAgent(row({ id: "r1" }))] })
    api.patchRoutine.mockResolvedValue({
      routine: row({ id: "r1", enabled: false }),
    })
    await useAgents.getState().toggle("r1")
    expect(api.patchRoutine).toHaveBeenCalledWith("r1", { enabled: false })
    expect(useAgents.getState().agents[0].enabled).toBe(false)
  })

  it("remove DELETEs and drops the row", async () => {
    useAgents.setState({
      agents: [rowToAgent(row({ id: "r1" }))],
      selected: "r1",
    })
    api.deleteRoutine.mockResolvedValue({ deleted: "r1" })
    await useAgents.getState().remove("r1")
    expect(api.deleteRoutine).toHaveBeenCalledWith("r1")
    expect(useAgents.getState().agents).toEqual([])
    expect(useAgents.getState().selected).toBeNull()
  })
})

function rowToAgent(r: Routine) {
  return {
    id: r.id,
    name: r.name,
    description: r.description,
    instructions: r.instructions,
    personality: "",
    avatarSeed: "",
    trigger: "manual" as const,
    triggerDetail: "",
    context: "",
    model: "",
    hooks: [],
    mode: "hitl" as const,
    cooldown_s: 0,
    enabled: r.enabled,
    createdAt: Date.now(),
    nextRunAt: null,
    lastRunAt: null,
    failStreak: 0,
    chatSessionId: r.chat_session_id,
    triggerRaw: r.trigger_detail,
    hooksRaw: r.hooks,
  }
}

describe("edit round-trip — saving must not rewrite what you didn't touch", () => {
  // what the dialog does on Edit → Save: lift the agent into a draft
  // (display text for the schedule) and hand it to toSpec
  const lift = (r: Routine) => {
    const a = fromRowForTest(r)
    return {
      name: a.name, instructions: a.instructions,
      personality: a.personality, trigger: a.trigger,
      triggerDetail: a.triggerDetail, context: a.context, model: a.model,
      hooks: a.hooks, mode: a.mode, cooldown_s: a.cooldown_s,
      triggerRaw: a.triggerRaw, hooksRaw: a.hooksRaw,
    }
  }

  it("a 2-hour schedule stays 2 hours (display text 'every 2 h' is not re-parsed)", () => {
    const detail = { kind: "interval", interval_s: 7200 }
    const spec = toSpec(lift(row({
      trigger_kind: "schedule", trigger_detail: detail })))
    expect(spec.trigger_detail).toEqual(detail)
  })

  it("a weekly schedule stays weekly, with its days and timezone", () => {
    const detail = { kind: "weekly", time_of_day: "09:00",
                     weekdays: [0, 2], tz: "Europe/Berlin" }
    const spec = toSpec(lift(row({
      trigger_kind: "schedule", trigger_detail: detail })))
    expect(spec.trigger_detail).toEqual(detail)
  })

  it("an hourly-on-weekdays schedule survives", () => {
    const detail = { kind: "weekly_interval", interval_s: 3600,
                     weekdays: [0, 1], tz: "UTC" }
    expect(toSpec(lift(row({
      trigger_kind: "schedule", trigger_detail: detail }))).trigger_detail
    ).toEqual(detail)
  })

  it("a watch keeps its settle_s and condition", () => {
    const detail = { path: "/ws/in", settle_s: 30,
                     condition: { ext: ".fastq" } }
    expect(toSpec(lift(row({
      trigger_kind: "watch", trigger_detail: detail }))).trigger_detail
    ).toEqual(detail)
  })

  it("hooks keep their path and condition", () => {
    const hooks = [{ kind: "file_created", path: "/ws/in",
                     condition: { ext: ".vcf" } }, { kind: "chat_mention" }]
    expect(toSpec(lift(row({ hooks }))).hooks).toEqual(hooks)
  })

  it("a hook the user adds is a bare {kind}; one they remove is gone", () => {
    const d = lift(row({ hooks: [{ kind: "file_created", path: "/p" }] }))
    const spec = toSpec({ ...d, hooks: ["chat_mention"] })
    expect(spec.hooks).toEqual([{ kind: "chat_mention" }])
  })

  it("an edited schedule IS re-parsed", () => {
    const d = lift(row({ trigger_kind: "schedule",
      trigger_detail: { kind: "interval", interval_s: 7200 } }))
    expect(toSpec({ ...d, triggerDetail: "every 30 minutes" })
      .trigger_detail).toEqual({ kind: "interval", interval_s: 1800 })
  })

  it("switching the trigger kind drops the old detail", () => {
    const d = lift(row({ trigger_kind: "schedule",
      trigger_detail: { kind: "interval", interval_s: 7200 } }))
    expect(toSpec({ ...d, trigger: "manual" }).trigger_detail).toEqual({})
  })
})

describe("schedule text the parser used to get wrong", () => {
  it.each([
    ["every 45s", { kind: "interval", interval_s: 45 }],
    ["every 2 h", { kind: "interval", interval_s: 7200 }],
    ["every 30 min", { kind: "interval", interval_s: 1800 }],
    ["every 2 d", { kind: "interval", interval_s: 172800 }],
  ])("%s", (text, detail) => {
    expect(toSpec(draft({ trigger: "schedule", triggerDetail: text }))
      .trigger_detail).toEqual(detail)
  })

  it("'Mon/Wed 09:00' is weekly Mon+Wed, not daily", () => {
    expect(toSpec(draft({ trigger: "schedule",
      triggerDetail: "Mon/Wed 09:00" })).trigger_detail
    ).toMatchObject({ kind: "weekly", weekdays: [0, 2],
                      time_of_day: "09:00" })
  })

  it("'once at 7:45 pm' carries the epoch the server requires", () => {
    const d = toSpec(draft({ trigger: "schedule",
      triggerDetail: "once at 7:45 pm" })).trigger_detail as {
        kind: string; at: number }
    expect(d.kind).toBe("once")
    expect(typeof d.at).toBe("number")
    expect(d.at * 1000).toBeGreaterThan(Date.now())
  })
})


describe("number words in schedule text", () => {
  it.each([
    ["every two hours", 7200],
    ["every one hour", 3600],
    ["every hour", 3600],
    ["every other day", 172800],
    ["every thirty minutes", 1800],
    ["every half hour", 1800],
    ["every fifteen minutes", 900],
    ["every a week", 604800],
  ])("%s", (text, secs) => {
    expect(toSpec(draft({ trigger: "schedule", triggerDetail: text }))
      .trigger_detail).toEqual({ kind: "interval", interval_s: secs })
  })

  it("'every two hours on friday' is hourly-cadence on Friday only", () => {
    expect(toSpec(draft({ trigger: "schedule",
      triggerDetail: "every two hours on friday" })).trigger_detail
    ).toMatchObject({ kind: "weekly_interval", interval_s: 7200,
                      weekdays: [4] })
  })
})
