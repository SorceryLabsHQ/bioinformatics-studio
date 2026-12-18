/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
/* AgentsDialog create flow — the clarification CHAT. The description
   textarea is the first message; the model's questions arrive as
   assistant bubbles under it, the user replies in a normal message box,
   and each reply sends the whole transcript back so the model can say
   which part was vague. The user can only move on once the model is
   satisfied (a pass with no questions) — no skip, no reply cap. A failed
   pass mid-chat keeps the user's answers and offers a retry. */

import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react"

const api = vi.hoisted(() => ({
  routines: vi.fn(),
  routine: vi.fn(),
  compileRoutine: vi.fn(),
  createRoutine: vi.fn(),
  patchRoutine: vi.fn(),
  runRoutine: vi.fn(),
  resolveRoutineApproval: vi.fn(),
  routineRuns: vi.fn(),
  deleteRoutine: vi.fn(),
}))
/* partial mock — agents-dialog pulls the auth/plan chain (stores/auth,
 * lib/plan) which reads real lib/api exports (authToken, TOKEN_KEY)
 * at module init; only `api` itself is swapped for the fake */
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>()
  return { ...actual, api }
})

import { AgentsDialog } from "./agents-dialog"
import { useAgents } from "@/stores/agents"
import { useChat } from "@/stores/chat"
import type { RoutineSpec } from "@/lib/api"

const spec = {
  trigger_kind: "schedule" as const,
  trigger_detail: { kind: "interval", interval_s: 3600 },
  hooks: [],
  context: [],
  mode: "hitl" as const,
  cooldown_s: 0,
  description: "",
}
type Q = { id: string; question: string; placeholder: string; required: boolean }
const Q = (id: string, question: string, placeholder = ""): Q => ({
  id,
  question,
  placeholder,
  required: false,
})
const reply = (
  message: string,
  questions: Q[] = [],
  instructions = "",
  over: Partial<RoutineSpec> = {}
) => ({
  spec: { ...spec, ...over },
  questions,
  resolved: [],
  message,
  instructions,
})

const routineRow = {
  id: "rt-1", name: "n", description: "", instructions: "x", enabled: true,
  mode: "hitl", model: "", trigger_kind: "schedule",
  trigger_detail: { kind: "interval", interval_s: 3600 }, hooks: [],
  cooldown_s: 0, write_zone: [], max_fires_per_hour: 0, context: [],
  fail_streak: 0, next_run_at: null, last_run_at: null,
  created_at: "2025-01-01 00:00:00", updated_at: "2025-01-01 00:00:00",
}

beforeEach(() => {
  cleanup()
  // the store is module-global — a previous test's agents and selection
  // would otherwise leak into this one
  useAgents.setState({ agents: [], selected: null, loaded: false, error: null })
  Object.values(api).forEach((f) => f.mockReset())
  api.routines.mockResolvedValue({ routines: [] })
  api.routineRuns.mockResolvedValue({ runs: [] })
  api.routine.mockResolvedValue({ routine: routineRow, pending_approvals: [] })
  api.createRoutine.mockResolvedValue({ routine: routineRow })
  api.patchRoutine.mockResolvedValue({ routine: routineRow })
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver
})

async function openCreate(text = "Do research every hour") {
  render(<AgentsDialog trigger={<button>open</button>} />)
  fireEvent.click(screen.getByText("open"))
  fireEvent.click(await screen.findByText("Create agent"))
  const ta = await screen.findByPlaceholderText(/Run any new samples/)
  fireEvent.change(ta, { target: { value: text } })
}
const compileBtn = () => screen.getByRole("button", { name: /Compile settings/ })
const say = async (text: string) => {
  const box = (await screen.findByLabelText("Reply to the model")) as HTMLInputElement
  fireEvent.change(box, { target: { value: text } })
  fireEvent.click(screen.getByRole("button", { name: "Send reply" }))
}
// the roster's "Create agent" button shares the label — the review
// step's approve button is the last one in the document
const approve = () => screen.getAllByRole("button", { name: /Create agent/ }).at(-1)!
const sent = (call: number) => api.compileRoutine.mock.calls[call][0]

const cont = () => screen.queryByRole("button", { name: /Continue to review/ })

describe("create flow — clarification chat", () => {
  it("no questions → the model's line still shows in chat, then Continue", async () => {
    /* the chat opens on every successful compile — jumping straight
     * to review hid the model's side of the conversation entirely */
    api.compileRoutine.mockResolvedValue(reply("All set — hourly it is."))
    await openCreate()
    fireEvent.click(compileBtn())
    expect(await screen.findByText("All set — hourly it is.")).toBeTruthy()
    expect(screen.queryByText("Review settings")).toBeNull()
    expect(cont()).toBeTruthy()
    expect(sent(0).transcript).toEqual([])
    fireEvent.click(cont()!)
    expect(await screen.findByText("Review settings")).toBeTruthy()
  })

  it("shows the model's message + questions as a bubble; no skip, no continue yet", async () => {
    api.compileRoutine.mockResolvedValue(
      reply("Two quick things so hourly runs are useful.", [
        Q("angle", "Which RNA-seq angle?", "single-cell methods"),
        Q("output", "What should each run deliver?", "a short digest"),
      ])
    )
    await openCreate()
    fireEvent.click(compileBtn())
    expect(await screen.findByText(/Two quick things/)).toBeTruthy()
    expect(screen.getByText("Which RNA-seq angle?")).toBeTruthy()
    expect(screen.getByText(/e\.g\. a short digest/)).toBeTruthy()
    expect(screen.queryByRole("button", { name: /Compile settings/ })).toBeNull()
    expect(screen.queryByRole("button", { name: /Skip/ })).toBeNull()
    expect(cont()).toBeNull()
  })

  it("a vague reply gets a specific callout; the transcript carries every turn", async () => {
    api.compileRoutine
      .mockResolvedValueOnce(
        reply("What do you want?", [Q("angle", "Which angle?")]))
      .mockResolvedValueOnce(
        reply("“rna seq” is a whole field — pick an angle.", [
          Q("angle", "Which angle exactly?")]))
      .mockResolvedValueOnce(reply("Got it.", [], "Research single-cell RNA-seq."))
    await openCreate("Do research every hour")
    fireEvent.click(compileBtn())
    await screen.findByText("What do you want?")

    await say("rna seq")
    expect(await screen.findByText(/whole field/)).toBeTruthy()
    expect(cont()).toBeNull()
    expect(sent(1).instructions).toBe("Do research every hour")
    expect(sent(1).transcript).toEqual([
      { role: "assistant", text: "What do you want?",
        questions: [Q("angle", "Which angle?")] },
      { role: "user", text: "rna seq" },
    ])

    await say("single-cell methods")
    expect(await screen.findByText("Got it.")).toBeTruthy()
    expect(sent(2).transcript.map((t: { role: string }) => t.role)).toEqual([
      "assistant", "user", "assistant", "user"])
  })

  it("only advances when the model is happy — and only on the user's click", async () => {
    api.compileRoutine
      .mockResolvedValueOnce(reply("Angle?", [Q("angle", "Which angle?")]))
      .mockResolvedValueOnce(reply("Perfect."))
    await openCreate()
    fireEvent.click(compileBtn())
    await screen.findByText("Angle?")
    expect(cont()).toBeNull()

    await say("single-cell")
    await screen.findByText("Perfect.")
    // satisfied, but the user decides when to move on
    expect(screen.queryByText("Review settings")).toBeNull()
    expect(cont()).toBeTruthy()

    fireEvent.click(cont()!)
    expect(await screen.findByText("Review settings")).toBeTruthy()
  })

  it("adding to a satisfied chat re-opens the gate until the model is happy again", async () => {
    api.compileRoutine
      .mockResolvedValueOnce(reply("Pick an angle.", [Q("a", "Which angle?")]))
      .mockResolvedValueOnce(reply("Good."))
      .mockResolvedValueOnce(reply("Hmm, which species?", [Q("sp", "Species?")]))
    await openCreate()
    fireEvent.click(compileBtn())
    await screen.findByText("Pick an angle.")
    await say("single-cell")
    await screen.findByText("Good.")
    expect(cont()).toBeTruthy()

    await say("also mouse stuff")
    await screen.findByText("Hmm, which species?")
    expect(cont()).toBeNull()
  })

  it("keeps asking for as many rounds as the model needs", async () => {
    api.compileRoutine.mockResolvedValue(
      reply("Still unclear.", [Q("angle", "Angle?")]))
    await openCreate()
    fireEvent.click(compileBtn())
    await screen.findByText("Still unclear.")
    for (let i = 1; i <= 5; i++) {
      await say(`attempt ${i}`)
      await waitFor(() =>
        expect(api.compileRoutine).toHaveBeenCalledTimes(i + 1))
      await waitFor(() =>
        expect(screen.getAllByText("Still unclear.").length).toBe(i + 1))
    }
    expect(screen.queryByText("Review settings")).toBeNull()
    expect(cont()).toBeNull()
  })

  it("saves the model's rewritten brief, not the raw description", async () => {
    api.compileRoutine
      .mockResolvedValueOnce(reply("Which angle?", [Q("angle", "Angle?")]))
      .mockResolvedValueOnce(
        reply("Got it.", [], "Research single-cell RNA-seq methods hourly."))
    await openCreate("Do research every hour")
    fireEvent.click(compileBtn())
    await screen.findByText("Which angle?")
    await say("single-cell")
    await screen.findByText("Got it.")
    fireEvent.click(cont()!)
    await screen.findByText("Review settings")
    fireEvent.click(approve())
    await waitFor(() => expect(api.createRoutine).toHaveBeenCalled())
    expect(api.createRoutine.mock.calls[0][0].instructions).toBe(
      "Research single-cell RNA-seq methods hourly.")
  })

  it("without a rewrite, replies fold onto the description", async () => {
    api.compileRoutine
      .mockResolvedValueOnce(reply("Which angle?", [Q("angle", "Angle?")]))
      .mockResolvedValueOnce(reply("Got it."))
    await openCreate("Do research every hour")
    fireEvent.click(compileBtn())
    await screen.findByText("Which angle?")
    await say("single-cell")
    await screen.findByText("Got it.")
    fireEvent.click(cont()!)
    await screen.findByText("Review settings")
    fireEvent.click(approve())
    await waitFor(() => expect(api.createRoutine).toHaveBeenCalled())
    expect(api.createRoutine.mock.calls[0][0].instructions).toBe(
      "Do research every hour — single-cell")
  })

  it("send is disabled for an empty reply", async () => {
    api.compileRoutine.mockResolvedValue(reply("?", [Q("a", "A?")]))
    await openCreate()
    fireEvent.click(compileBtn())
    await screen.findByLabelText("Reply to the model")
    expect(
      (screen.getByRole("button", { name: "Send reply" }) as HTMLButtonElement)
        .disabled
    ).toBe(true)
  })

  it("editing the description restarts the chat", async () => {
    api.compileRoutine.mockResolvedValue(reply("Hmm?", [Q("a", "A?")]))
    await openCreate("first")
    fireEvent.click(compileBtn())
    await screen.findByText("Hmm?")
    fireEvent.change(screen.getByPlaceholderText(/Run any new samples/), {
      target: { value: "second" },
    })
    expect(screen.queryByRole("log")).toBeNull()
    fireEvent.click(compileBtn())
    await screen.findByText("Hmm?")
    expect(sent(1).instructions).toBe("second")
    expect(sent(1).transcript).toEqual([])
  })

  it("first-pass failure (no model at all) falls back to review with the amber note", async () => {
    api.compileRoutine.mockRejectedValue(new Error("no key"))
    await openCreate()
    fireEvent.click(compileBtn())
    expect(await screen.findByText(/LLM compile unavailable/)).toBeTruthy()
    expect(screen.getByText("Review settings")).toBeTruthy()
  })

  it("a failure mid-chat keeps the answers and offers Try again", async () => {
    api.compileRoutine
      .mockResolvedValueOnce(reply("Angle?", [Q("angle", "Which angle?")]))
      .mockRejectedValueOnce(new Error("model did not return JSON"))
      .mockResolvedValueOnce(reply("Got it."))
    await openCreate()
    fireEvent.click(compileBtn())
    await screen.findByText("Angle?")

    await say("single-cell")
    expect(await screen.findByText(/couldn't process that/)).toBeTruthy()
    expect(screen.queryByText("Review settings")).toBeNull()   // not dumped
    expect(screen.getAllByText("single-cell").length).toBeGreaterThan(0)

    fireEvent.click(screen.getByRole("button", { name: "Try again" }))
    expect(await screen.findByText("Got it.")).toBeTruthy()
    // the retry re-sent the same transcript — answer once, no error turn
    expect(sent(2).transcript).toEqual(sent(1).transcript)
    expect(screen.queryByText(/couldn't process that/)).toBeNull()
    expect(cont()).toBeTruthy()
  })
})


describe("create flow — live settings panel", () => {
  const panel = () => within(screen.getByLabelText("Live settings"))

  it("appears with the first pass and shows the compiled settings", async () => {
    api.compileRoutine.mockResolvedValue(
      reply("Which folder?", [Q("f", "Which folder?")], "", {
        trigger_detail: { kind: "interval", interval_s: 7200 },
      }))
    await openCreate()
    fireEvent.click(compileBtn())
    await screen.findByText("Which folder?", { selector: "span" })
    expect(panel().getByText("Trigger")).toBeTruthy()
    expect(panel().getByText(/every 2 h/)).toBeTruthy()
    expect(panel().queryAllByText("updated")).toHaveLength(0)  // nothing changed yet
  })

  it("sends the current spec back, and flags only what the reply changed", async () => {
    api.compileRoutine
      .mockResolvedValueOnce(reply("Which folder?", [Q("f", "Folder?")]))
      .mockResolvedValueOnce(
        reply("Added data/rnaseq as context.", [], "Analyze data/rnaseq.", {
          context: ["data/rnaseq"],
        }))
    await openCreate("analyze rna-seq")
    fireEvent.click(compileBtn())
    await screen.findByText("Which folder?")
    expect(sent(0).current).toBeUndefined()

    await say("data/rnaseq")
    await screen.findByText("Added data/rnaseq as context.")
    // the model was handed what it decided last time, to edit
    expect(sent(1).current).toMatchObject({
      trigger_kind: "schedule", context: [], mode: "hitl",
    })
    // the panel reflects the new spec …
    expect(panel().getByText("data/rnaseq")).toBeTruthy()
    // … and flags exactly Context + Task (trigger/hooks/autonomy unchanged)
    expect(panel().getAllByText("updated")).toHaveLength(2)
    expect(panel().getByText("Analyze data/rnaseq.")).toBeTruthy()
  })

  it("an unchanged follow-up flags nothing", async () => {
    api.compileRoutine
      .mockResolvedValueOnce(reply("Which?", [Q("a", "A?")], "", {
        context: ["d"],
      }))
      .mockResolvedValueOnce(reply("Still unclear.", [Q("a", "A?")], "", {
        context: ["d"],
      }))
    await openCreate()
    fireEvent.click(compileBtn())
    await screen.findByText("Which?")
    await say("hm")
    await screen.findByText("Still unclear.")
    expect(panel().queryAllByText("updated")).toHaveLength(0)
  })

  it("is gone when the chat restarts", async () => {
    api.compileRoutine.mockResolvedValue(reply("Hmm?", [Q("a", "A?")]))
    await openCreate("first")
    fireEvent.click(compileBtn())
    await screen.findByText("Hmm?")
    fireEvent.change(screen.getByPlaceholderText(/Run any new samples/), {
      target: { value: "second" },
    })
    expect(screen.queryByLabelText("Live settings")).toBeNull()
  })
})


describe("review step — refine in chat", () => {
  const manualSpec = { trigger_kind: "manual" as const, trigger_detail: {} }

  async function toReview(over: object = manualSpec) {
    api.compileRoutine.mockResolvedValue(reply("ok", [], "", over))
    await openCreate("Check PubMed for new papers")
    fireEvent.click(compileBtn())
    fireEvent.click(
      await screen.findByRole("button", { name: /Continue to review/ }))
    await screen.findByText("Review settings")
  }

  it("no switcher on the model path — the chat stays open for changes", async () => {
    await toReview()
    expect(screen.queryByText("How should it run?")).toBeNull()
    expect(screen.getByText(/in the chat below/i)).toBeTruthy()
    /* the same conversation continues under the card */
    expect(screen.getByLabelText("Reply to the model")).toBeTruthy()
    expect(screen.queryByRole("button", {
      name: /Continue to review/ })).toBeNull()
  })

  it("a reply on review rewrites the spec — the model does the editing", async () => {
    api.compileRoutine
      .mockResolvedValueOnce(reply("ok", [], "", manualSpec))
      .mockResolvedValueOnce(reply("Every hour it is.", [], "", {
        trigger_kind: "schedule",
        trigger_detail: { kind: "interval", interval_s: 3600 },
      }))
    await toReview()
    await say("actually run it every hour")
    await screen.findByText("Every hour it is.")
    /* the card reflects the new spec before any approval */
    expect(screen.getAllByText(/every 60 min/).length).toBeGreaterThan(0)
    fireEvent.click(approve())
    await waitFor(() => expect(api.createRoutine).toHaveBeenCalled())
    const body = api.createRoutine.mock.calls[0][0]
    expect(body.trigger_kind).toBe("schedule")
    expect(body.trigger_detail).toEqual(
      { kind: "interval", interval_s: 3600 })
    /* the whole conversation rode along — the model edited, not the UI */
    expect(sent(1).current).toMatchObject({ trigger_kind: "manual" })
  })

  it("a changed mind mid-review updates the closing line", async () => {
    api.compileRoutine
      .mockResolvedValueOnce(reply("ok", [], "", manualSpec))
      .mockResolvedValueOnce(reply("On it.", [], "", {
        trigger_kind: "schedule",
        trigger_detail: { kind: "interval", interval_s: 3600 },
      }))
    await toReview()
    expect(screen.getByText(/only runs when you press Run now/)).toBeTruthy()
    await say("hourly please")
    await screen.findByText("On it.")
    expect(screen.getByText(/runs on its own in the background/)).toBeTruthy()
  })

  it("the fallback (no model) keeps the manual switcher — its only edit path", async () => {
    api.compileRoutine.mockRejectedValue(new Error("no key"))
    await openCreate("Every two hours check PubMed")
    fireEvent.click(compileBtn())
    await screen.findByText(/LLM compile unavailable/)
    expect(screen.getByText("How should it run?")).toBeTruthy()
    expect(screen.queryByLabelText("Reply to the model")).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: /On a schedule/ }))
    fireEvent.change(screen.getByLabelText("Schedule"), {
      target: { value: "every 2 hours" },
    })
    fireEvent.click(approve())
    await waitFor(() => expect(api.createRoutine).toHaveBeenCalled())
    const body = api.createRoutine.mock.calls[0][0]
    expect(body.trigger_kind).toBe("schedule")
    expect(body.trigger_detail).toEqual({ kind: "interval", interval_s: 7200 })
  })

  it("create posts the clarification chat as the agent's session seed", async () => {
    api.compileRoutine
      .mockResolvedValueOnce(reply("Angle?", [Q("a", "Which angle?")]))
      .mockResolvedValueOnce(reply("Done.", [], "Research single-cell."))
    await openCreate("Research every hour")
    fireEvent.click(compileBtn())
    await screen.findByText("Angle?")
    await say("single-cell")
    await screen.findByText("Done.")
    fireEvent.click(cont()!)
    await screen.findByText("Review settings")
    fireEvent.click(approve())
    await waitFor(() => expect(api.createRoutine).toHaveBeenCalled())
    const seed = api.createRoutine.mock.calls[0][0].chat_seed
    expect(seed.map((s: { role: string }) => s.role)).toEqual(
      ["user", "assistant", "user", "assistant"])
    expect(seed[0].text).toBe("Research every hour")
    expect(seed[2].text).toBe("single-cell")
  })
})

describe("an existing agent", () => {
  const agentRow = {
    ...routineRow, id: "rt-9", name: "Hourly", instructions: "check it",
    trigger_kind: "schedule",
    trigger_detail: { kind: "interval", interval_s: 7200 },
    cooldown_s: 30,
  }

  async function openAgent() {
    api.routines.mockResolvedValue({ routines: [agentRow] })
    api.routine.mockResolvedValue({ routine: agentRow, pending_approvals: [] })
    render(<AgentsDialog trigger={<button>open</button>} />)
    fireEvent.click(screen.getByText("open"))
    fireEvent.click(await screen.findByText("Hourly"))
  }
  const tab = (name: string) =>
    screen.getByRole("tab", { name })
  const openTab = (name: string) => {
    const t = tab(name)
    fireEvent.mouseDown(t)
    fireEvent.click(t)
  }

  it("Edit → Save keeps the schedule, its timezone and the cooldown it had", async () => {
    // a Berlin-time weekly schedule: re-parsing the display text would
    // swap in the browser's timezone — only the preserved original keeps it
    const weekly = { kind: "weekly", time_of_day: "09:00",
                     weekdays: [0, 2], tz: "Antarctica/Troll" }
    api.routines.mockResolvedValue({ routines: [{
      ...agentRow, trigger_detail: weekly }] })
    render(<AgentsDialog trigger={<button>open</button>} />)
    fireEvent.click(screen.getByText("open"))
    fireEvent.click(await screen.findByText("Hourly"))
    fireEvent.click(await screen.findByRole("button", { name: /Edit/ }))
    fireEvent.click(screen.getByRole("button", { name: /Save changes/ }))
    await waitFor(() => expect(api.patchRoutine).toHaveBeenCalled())
    const [, patch] = api.patchRoutine.mock.calls[0]
    expect(patch.trigger_detail).toEqual(weekly)
    expect(patch.cooldown_s).toBe(30)
  })

  it("Edit → Save keeps a watch's settle time and condition", async () => {
    const watch = { path: "/ws/in", settle_s: 30, condition: { ext: ".fastq" } }
    api.routines.mockResolvedValue({ routines: [{
      ...agentRow, trigger_kind: "watch", trigger_detail: watch }] })
    render(<AgentsDialog trigger={<button>open</button>} />)
    fireEvent.click(screen.getByText("open"))
    fireEvent.click(await screen.findByText("Hourly"))
    fireEvent.click(await screen.findByRole("button", { name: /Edit/ }))
    fireEvent.click(screen.getByRole("button", { name: /Save changes/ }))
    await waitFor(() => expect(api.patchRoutine).toHaveBeenCalled())
    expect(api.patchRoutine.mock.calls[0][1].trigger_detail).toEqual(watch)
  })

  it("Run now failing says why", async () => {
    api.runRoutine.mockRejectedValue(
      new Error("this agent is paused — turn it on first"))
    await openAgent()
    fireEvent.click(await screen.findByRole("button", { name: /Run now/ }))
    expect((await screen.findByRole("alert")).textContent).toMatch(/paused/)
  })

  it("shows held actions and lets you approve or reject them", async () => {
    api.routine.mockResolvedValue({
      routine: agentRow,
      pending_approvals: [{
        id: "ra-1", run_id: "rr-1", routine_id: "rt-9", tool: "file_op",
        params: '{"action":"write","path":"/ws/out.txt"}',
        status: "pending", created_at: 1, resolved_at: null }] })
    api.routines.mockResolvedValue({ routines: [agentRow] })
    api.resolveRoutineApproval.mockResolvedValue({ approval: {} })
    render(<AgentsDialog trigger={<button>open</button>} />)
    fireEvent.click(screen.getByText("open"))
    fireEvent.click(await screen.findByText("Hourly"))
    openTab("Runs")
    expect(await screen.findByText(/Waiting for your approval/)).toBeTruthy()
    expect(screen.getByText("file_op")).toBeTruthy()
    expect(screen.getByText(/out\.txt/)).toBeTruthy()
    fireEvent.click(screen.getByRole("button", { name: /Approve/ }))
    await waitFor(() =>
      expect(api.resolveRoutineApproval).toHaveBeenCalledWith("ra-1", true))
  })

  it("rejecting sends approved=false", async () => {
    api.routine.mockResolvedValue({
      routine: agentRow,
      pending_approvals: [{
        id: "ra-2", run_id: "rr-1", routine_id: "rt-9", tool: "terminal_op",
        params: "{}", status: "pending", created_at: 1, resolved_at: null }] })
    api.routines.mockResolvedValue({ routines: [agentRow] })
    api.resolveRoutineApproval.mockResolvedValue({ approval: {} })
    render(<AgentsDialog trigger={<button>open</button>} />)
    fireEvent.click(screen.getByText("open"))
    fireEvent.click(await screen.findByText("Hourly"))
    openTab("Runs")
    fireEvent.click(await screen.findByRole("button", { name: /Reject/ }))
    await waitFor(() =>
      expect(api.resolveRoutineApproval).toHaveBeenCalledWith("ra-2", false))
  })

  it("run rows show the agent's result, and awaiting-approval reads as such", async () => {
    api.routineRuns.mockResolvedValue({ runs: [
      { id: "rr-1", routine_id: "rt-9", status: "completed",
        fired_by: "schedule", result: "Found 3 new papers.", error: null,
        created_at: 1 },
      { id: "rr-2", routine_id: "rt-9", status: "awaiting_approval",
        fired_by: "boot_catchup", result: "needs a human", error: null,
        created_at: 2 }] })
    await openAgent()
    openTab("Runs")
    expect(await screen.findByText("Found 3 new papers.")).toBeTruthy()
    expect(screen.getByText("awaiting approval")).toBeTruthy()
    expect(screen.getByText("boot catchup")).toBeTruthy()
  })

  it("the runs filter narrows the list", async () => {
    api.routineRuns.mockResolvedValue({ runs: [
      { id: "rr-1", routine_id: "rt-9", status: "completed",
        fired_by: "schedule", result: "Found 3 new papers.", error: null,
        created_at: 1 },
      { id: "rr-2", routine_id: "rt-9", status: "failed",
        fired_by: "watch", result: "disk full", error: null,
        created_at: 2 }] })
    await openAgent()
    openTab("Runs")
    await screen.findByText("Found 3 new papers.")
    fireEvent.change(screen.getByLabelText("Filter runs"), {
      target: { value: "disk" } })
    expect(screen.queryByText("Found 3 new papers.")).toBeNull()
    expect(screen.getByText("disk full")).toBeTruthy()
    /* a dead query says so instead of looking broken */
    fireEvent.change(screen.getByLabelText("Filter runs"), {
      target: { value: "zzz" } })
    expect(screen.getByText(/No runs match/)).toBeTruthy()
  })

  it("Chat opens the agent's session tab", async () => {
    /* every run appends to one visible chat session — the button
     * jumps to it */
    const openChat = vi.fn().mockResolvedValue(undefined)
    const orig = useChat.getState().openChat
    useChat.setState({ openChat })
    try {
      api.routines.mockResolvedValue({ routines: [
        { ...agentRow, chat_session_id: "sess-9" }] })
      api.routine.mockResolvedValue({ routine: { ...agentRow,
        chat_session_id: "sess-9" }, pending_approvals: [] })
      render(<AgentsDialog trigger={<button>open</button>} />)
      fireEvent.click(screen.getByText("open"))
      fireEvent.click(await screen.findByText("Hourly"))
      fireEvent.click(
        await screen.findByRole("button", { name: "Chat" }))
      expect(openChat).toHaveBeenCalledWith("sess-9")
    } finally {
      useChat.setState({ openChat: orig })
    }
  })

  it("no Chat button before the agent has run", async () => {
    await openAgent()
    expect(screen.queryByRole("button", { name: "Chat" })).toBeNull()
  })

  it("Delete asks twice, then removes the agent and its stuff", async () => {
    /* one click arms it — the destructive confirm deletes the agent,
     * its runs, approvals and chat tab server-side */
    api.deleteRoutine.mockResolvedValue({ deleted: "rt-9" })
    await openAgent()
    fireEvent.click(screen.getByRole("button",
      { name: /Delete this agent/ }))
    expect(api.deleteRoutine).not.toHaveBeenCalled()
    fireEvent.click(await screen.findByRole("button",
      { name: /Delete everything/ }))
    await waitFor(() =>
      expect(api.deleteRoutine).toHaveBeenCalledWith("rt-9"))
    /* the card is gone — selection cleared back to the agent list */
    await waitFor(() =>
      expect(useAgents.getState().selected).toBeNull())
  })

  it("Keep backs out of the delete confirm", async () => {
    await openAgent()
    fireEvent.click(screen.getByRole("button",
      { name: /Delete this agent/ }))
    fireEvent.click(await screen.findByRole("button", { name: "Keep" }))
    expect(api.deleteRoutine).not.toHaveBeenCalled()
    /* back to the quiet icon — not stuck armed */
    expect(screen.getByRole("button",
      { name: /Delete this agent/ })).toBeTruthy()
  })

  it("Recompile settings in edit recompiles with the model — the chat opens", async () => {
    /* editing "can you run every 5 second" onto the task and hitting
     * Recompile settings asks the MODEL, same as create — the current spec
     * goes along so a reply rewrites the trigger without losing the
     * context the agent already had */
    api.compileRoutine.mockResolvedValue(reply(
      "Every 5 seconds it is.", [],
      "Write a timestamped dog file on each fire.", {
        trigger_kind: "schedule",
        trigger_detail: { kind: "interval", interval_s: 5 },
        cooldown_s: 0,
      }))
    await openAgent()
    fireEvent.click(await screen.findByRole("button", { name: /Edit/ }))
    fireEvent.change(screen.getByLabelText("What should it do"), {
      target: { value: "create dog files, can you run every 5 second" },
    })
    fireEvent.click(screen.getByRole("button",
      { name: /Recompile settings/ }))
    /* the model saw the CURRENT settings, not a blank slate */
    await waitFor(() => expect(api.compileRoutine).toHaveBeenCalled())
    expect(sent(0).current).toMatchObject({
      trigger_kind: "schedule",
      trigger_detail: { kind: "interval", interval_s: 7200 },
    })
    /* the compiled spec shows in the Live settings preview — the
     * only settings surface, now that edit has no picker rail */
    await screen.findByText("Every 5 seconds it is.")
    const aside = within(screen.getByLabelText("Live settings"))
    expect(aside.getByText(/every 5s/i)).toBeTruthy()
    /* the clarified brief refilled the task — cadence lives in the
     * trigger, not the task text */
    expect((screen.getByLabelText("What should it do") as
      HTMLTextAreaElement).value).toBe(
        "Write a timestamped dog file on each fire.")
    /* save posts the compiled spec — raw detail, not re-parsed text */
    fireEvent.click(screen.getByRole("button", { name: /Save changes/ }))
    await waitFor(() => expect(api.patchRoutine).toHaveBeenCalled())
    const [, patch] = api.patchRoutine.mock.calls[0]
    expect(patch.trigger_kind).toBe("schedule")
    expect(patch.trigger_detail).toEqual(
      { kind: "interval", interval_s: 5 })
    expect(patch.cooldown_s).toBe(0)
  })

  it("edit has no settings rail — the chat is the surface", async () => {
    /* the pickers are gone: trigger, context, model, hooks — the AI
     * chat (Recompile + replies) is how settings change */
    await openAgent()
    fireEvent.click(await screen.findByRole("button", { name: /Edit/ }))
    expect(screen.queryByText("When should it run?")).toBeNull()
    expect(screen.queryByText("Autonomy")).toBeNull()
    expect(screen.queryByRole("button",
      { name: /Watch a folder/ })).toBeNull()
    /* but the compile entry point and Save are there */
    expect(screen.getByRole("button",
      { name: /Recompile settings/ })).toBeTruthy()
    expect(screen.getByRole("button",
      { name: /Save changes/ })).toBeTruthy()
  })

  it("edit shows the model picker and the current settings", async () => {
    /* no rail, but the stored config is still visible — and the model
     * stays one dropdown away */
    await openAgent()
    fireEvent.click(await screen.findByRole("button", { name: /Edit/ }))
    await screen.findByText("Current settings")
    expect(screen.getByText("Trigger")).toBeTruthy()
    expect(screen.getByText(/every 2 ?h/i)).toBeTruthy()
    expect(screen.getByText("30s between fires")).toBeTruthy()
    /* the model select renders with the agent's (empty → chat) model */
    expect(screen.getByText("Default (chat model)")).toBeTruthy()
  })

  it("a reply mid-edit keeps refining the rail", async () => {
    api.compileRoutine
      .mockResolvedValueOnce(reply("Cadence?", [Q("c", "How often?")],
                                   "", { trigger_kind: "manual",
                                         trigger_detail: {} }))
      .mockResolvedValueOnce(reply("Hourly.", [], "", {
        trigger_kind: "schedule",
        trigger_detail: { kind: "interval", interval_s: 3600 },
        cooldown_s: 0,
      }))
    await openAgent()
    fireEvent.click(await screen.findByRole("button", { name: /Edit/ }))
    fireEvent.click(screen.getByRole("button", { name: /Recompile settings/ }))
    await screen.findByText("Cadence?")
    /* same chat UX as create — reply in the box, the rail updates */
    await say("every hour")
    await screen.findByText("Hourly.")
    fireEvent.click(screen.getByRole("button", { name: /Save changes/ }))
    await waitFor(() => expect(api.patchRoutine).toHaveBeenCalled())
    expect(api.patchRoutine.mock.calls[0][1].trigger_detail)
      .toEqual({ kind: "interval", interval_s: 3600 })
  })
})
