/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const readFile = vi.fn()
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>()
  return {
    ...actual,
    api: {
      ...actual.api,
      readFile: (...a: unknown[]) => readFile(...a),
    },
  }
})

import {
  studioControl,
  studioState,
  registerSurface,
  registerControl,
  registerBuiltinSurfaces,
  registerTerminalSink,
  registerEditorReveal,
  useStudio,
  _resetRegistry,
} from "./studio"
import { useUi } from "@/stores/ui"
import { usePanes } from "@/stores/panes"
import { fileTabId } from "@/lib/workbench"

let unsubs: (() => void)[] = []
const reg = (un: () => void) => unsubs.push(un)

beforeEach(async () => {
  _resetRegistry()
  unsubs = []
  useStudio.setState({ marks: [] })
  useUi.setState({
    settingsOpen: false,
    settingsSection: "appearance",
    paletteOpen: false,
    paletteQuery: null,
    nodePackOpen: false,
    active: { left: "files", right: "chat" },
    openSignal: { seq: 0, side: "right" },
  })
  usePanes.setState({
    hydrated: true,
    areas: { editor: null, bottom: null },
    panes: {},
    focused: { editor: null, bottom: null },
    drag: null,
  })
  reg(registerBuiltinSurfaces())
})

afterEach(() => {
  unsubs.forEach((u) => u())
  unsubs = []
})

const el = () => {
  const e = document.createElement("div")
  document.body.appendChild(e)
  return e
}

const openFileTab = (path = "a.py") => {
  const id = fileTabId("w1", path)
  usePanes.getState().openTab("editor", {
    id, kind: "file", title: path, ws: "w1", path,
  })
  return id
}

const openTerm = () => {
  usePanes.getState().newTab("bottom", "bash")
  const tabs =
    usePanes.getState().panes[usePanes.getState().focused.bottom!].tabs
  return tabs[tabs.length - 1].id
}

// ------------------------------------------------------------- see -----

describe("see ops", () => {
  it("list reports registered surfaces with caps + controls", async () => {
    reg(registerSurface({ id: "panel:x", kind: "panel", label: "X", toggle: () => {} }))
    const host = el()
    reg(registerControl({
      id: "x.toggle", label: "The Toggle", kind: "toggle",
      surface: "panel:x", element: () => host, onStage: (t) => void t,
    }))
    const r = await studioControl("list")
    const res = r.result as any
    expect(res.surfaces.map((s: any) => s.id)).toContain("panel:x")
    expect(res.surfaces.find((s: any) => s.id === "panel:x").caps).toContain("toggle")
    const c = res.controls.find((c: any) => c.id === "x.toggle")
    expect(c).toMatchObject({ mounted: true, stage: true })
  })

  it("find ranks label/keyword hits and errors on no match", async () => {
    reg(registerSurface({ id: "settings", kind: "dialog", label: "Settings", keywords: ["dark mode", "theme"] }))
    const r = await studioControl("find", undefined, { query: "dark mode" })
    const hits = r.result as any[]
    expect(hits[0].id).toBe("settings")
    const miss = await studioControl("find", undefined, { query: "zzzz" })
    expect(miss.ok).toBe(false)
    expect(miss.error?.code).toBe("target_not_found")
  })

  it("list surfaces each surface's op vocabulary via getState().ops", async () => {
    reg(registerSurface({
      id: "ngl:demo", kind: "surface", label: "NGL",
      call: async () => null,
      getState: () => ({ ops: ["snapshot", "contacts"] }),
    }))
    const r = await studioControl("list")
    const s = (r.result as any).surfaces.find((x: any) => x.id === "ngl:demo")
    expect(s.caps).toContain("call")
    expect(s.ops).toEqual(["snapshot", "contacts"])
  })

  it("a typo'd long target id still suggests the near match", async () => {
    const real = "ngl:file:ws1:dog.runbook:n_mus1wa1uo70iiv"
    reg(registerSurface({ id: real, kind: "surface", label: "V" }))
    // models garble one segment inside these ids — the error should
    // point at the real id, not just shrug
    const r = await studioControl("open", "ngl:file:ws1:dog.runbook:n_system1wa1uo70iiv")
    expect(r.ok).toBe(false)
    expect(r.error?.code).toBe("target_not_found")
    expect(r.error?.message).toContain(real)
  })

  it("state reports tabs, terminals, dialogs, and panel truth", async () => {
    const tabId = openFileTab("cow.runbook")
    const term = openTerm()
    registerTerminalSink(term, () => true)
    useUi.getState().setSettingsOpen(true, "license")
    const st = studioState() as any
    const ed = st.areas.editor.panes.flatMap((p: any) => p.tabs)
    expect(ed.map((t: any) => t.id)).toContain(tabId)
    expect(st.terminals[0]).toMatchObject({ session: term, live: true })
    expect(st.dialogs.settings).toEqual({ open: true, section: "license" })
    expect(st.tray).toBe("chat")
  })
})

// ------------------------------------------------------------- look ----

describe("open/focus", () => {
  it("open settings lands on the requested section", async () => {
    const r = await studioControl("open", "settings", { section: "license" })
    expect(r.ok).toBe(true)
    expect(useUi.getState().settingsOpen).toBe(true)
    expect(useUi.getState().settingsSection).toBe("license")
    expect(r.state_after).toMatchObject({ open: true, section: "license" })
  })

  it("open is idempotent — already-open is ok, not error", async () => {
    useUi.getState().setSettingsOpen(true, "logs")
    const r = await studioControl("open", "settings", { section: "logs" })
    expect(r.ok).toBe(true)
  })

  it("open palette seeds a query for the user", async () => {
    await studioControl("open", "palette", { query: "organize" })
    expect(useUi.getState().paletteOpen).toBe(true)
    expect(useUi.getState().paletteQuery).toBe("organize")
  })

  it("open terminal creates a real bottom-area terminal tab", async () => {
    const r = await studioControl("open", "terminal", { type: "bash" })
    expect(r.ok).toBe(true)
    const terms = Object.values(usePanes.getState().panes).flatMap((p) =>
      p.tabs.filter((t) => t.kind === "terminal")
    )
    expect(terms.length).toBe(1)
    expect(terms[0].title).toBe("bash-1")
  })

  it("open editor reads the file and focuses the tab", async () => {
    readFile.mockResolvedValue({
      name: "a.py", path: "a.py", type: "file", size: 4,
      mtime: 0, etag: "e1", content: "x=1", encoding: "utf-8",
    })
    const r = await studioControl("open", "editor", { ws: "w1", path: "a.py" })
    expect(r.ok).toBe(true)
    expect(readFile).toHaveBeenCalledWith("w1", "a.py")
    expect(usePanes.getState().findTab(fileTabId("w1", "a.py"))).not.toBeNull()
  })

  it("open editor background: tab marked agent:true, focus untouched", async () => {
    const existing = openFileTab("stay.py")
    const paneId = usePanes.getState().focused.editor!
    await studioControl("open", "editor", { ws: "w1", path: "bg.py", background: true })
    const tabs = usePanes.getState().panes[paneId].tabs
    const bg = tabs.find((t) => t.id === fileTabId("w1", "bg.py"))
    expect(bg?.agent).toBe(true)
    expect(usePanes.getState().panes[paneId].active).toBe(existing)
  })

  it("focus activates an existing tab", async () => {
    openFileTab("one.py")
    const two = openFileTab("two.py")
    const loc = usePanes.getState().findTab(two)!
    usePanes.getState().activate("editor", loc.paneId, two)
    const one = fileTabId("w1", "one.py")
    await studioControl("focus", `tab:${one}`)
    expect(usePanes.getState().panes[loc.paneId].active).toBe(one)
  })
})

// --------------------------------------------------------- control ----

describe("control ops", () => {
  it("toggle/resize/select call the surface's own handlers", async () => {
    const calls: string[] = []
    reg(registerSurface({
      id: "panel:x", kind: "panel", label: "X",
      toggle: () => calls.push("toggle"),
      resize: (s) => calls.push(`resize:${s}`),
      select: () => calls.push("select"),
      getState: () => ({ expanded: true }),
    }))
    await studioControl("toggle", "panel:x")
    await studioControl("resize", "panel:x", { size: 30 })
    await studioControl("select", "panel:x")
    expect(calls).toEqual(["toggle", "resize:30", "select"])
  })

  it("not_supported is clean — resize on a fixed panel", async () => {
    reg(registerSurface({ id: "panel:fixed", kind: "panel", label: "F", toggle: () => {} }))
    const r = await studioControl("resize", "panel:fixed", { size: 10 })
    expect(r.ok).toBe(false)
    expect(r.error?.code).toBe("not_supported")
  })

  it("close drives the surface's close handler", async () => {
    useUi.getState().setSettingsOpen(true)
    await studioControl("close", "settings")
    expect(useUi.getState().settingsOpen).toBe(false)
  })

  it("tab move relocates via the drag pipeline", async () => {
    openFileTab("a.py")
    const t2 = openFileTab("b.py")
    // split b.py right so two panes exist, then move a.py into the new one
    await studioControl("split", `tab:${t2}`, { direction: "right" })
    const p = usePanes.getState()
    const paneIds = Object.keys(p.panes)
    expect(paneIds.length).toBe(2)
    const dest = paneIds.find((id) => p.panes[id].tabs.some((t) => t.id === t2))!
    const a = fileTabId("w1", "a.py")
    await studioControl("move", `tab:${a}`, { pane: dest })
    const after = usePanes.getState()
    expect(after.findTab(a)?.paneId).toBe(dest)
  })

  it("split puts the dragged tab in a new pane", async () => {
    openFileTab("a.py")
    const t = openFileTab("b.py")
    await studioControl("split", `tab:${t}`, { direction: "right" })
    const p = usePanes.getState()
    const loc = p.findTab(t)!
    expect(Object.keys(p.panes).length).toBe(2)
    expect(loc.area).toBe("editor")
  })
})

// ------------------------------------------------------------- look ----

describe("reveal/highlight", () => {
  it("reveal adds a pulse mark on a mounted control", async () => {
    const host = el()
    reg(registerControl({
      id: "x.btn", label: "Btn", kind: "button",
      surface: "panel:x", element: () => host,
    }))
    const r = await studioControl("reveal", "x.btn")
    expect(r.ok).toBe(true)
    expect(useStudio.getState().marks).toEqual([
      expect.objectContaining({ controlId: "x.btn", kind: "pulse" }),
    ])
  })

  it("reveal on an unmounted element NACKs target_unmounted", async () => {
    reg(registerControl({
      id: "x.gone", label: "Gone", kind: "button",
      surface: "panel:x", element: () => null,
    }))
    const r = await studioControl("reveal", "x.gone")
    expect(r.ok).toBe(false)
    expect(r.error?.code).toBe("target_unmounted")
  })

  it("reveal auto-opens a collapsed ancestor chain", async () => {
    const opened: string[] = []
    reg(registerSurface({
      id: "panel:x", kind: "panel", label: "X",
      open: async () => void opened.push("panel:x"),
      getState: () => ({ expanded: opened.length ? true : false }),
    }))
    const host = el()
    reg(registerControl({
      id: "x.inside", label: "Inside", kind: "button",
      surface: "panel:x", element: () => host,
    }))
    const r = await studioControl("reveal", "x.inside")
    expect(r.ok).toBe(true)
    expect(opened).toEqual(["panel:x"])
  })

  it("highlight persists + clear_marks removes everything", async () => {
    const host = el()
    reg(registerControl({
      id: "x.ring", label: "Ring", kind: "button",
      surface: "panel:x", element: () => host,
    }))
    await studioControl("highlight", "x.ring")
    expect(useStudio.getState().marks[0].kind).toBe("persist")
    await studioControl("clear_marks")
    expect(useStudio.getState().marks).toEqual([])
  })

  it("marks dedupe per target — a spotlight storm is one ring", async () => {
    const host = el()
    reg(registerControl({
      id: "x.dup", label: "Dup", kind: "button",
      surface: "panel:x", element: () => host,
    }))
    await studioControl("reveal", "x.dup")
    await studioControl("reveal", "x.dup")
    expect(useStudio.getState().marks.length).toBe(1)
  })
})

// ------------------------------------------------------------- stage ---

describe("stage", () => {
  it("stage types into the live terminal WITHOUT submitting", async () => {
    const term = openTerm()
    const sent: string[] = []
    registerTerminalSink(term, (t) => (sent.push(t), true))
    const r = await studioControl("stage", "terminal", {
      text: "samtools view -c x.bam",
    })
    expect(r.ok).toBe(true)
    expect(sent).toEqual(["samtools view -c x.bam"])
    expect(sent[0]).not.toContain("\n")
    expect((r.result as any).session).toBe(term)
  })

  it("stage honors an explicit session", async () => {
    const t1 = openTerm()
    const t2 = openTerm()
    const got: Record<string, string[]> = { [t1]: [], [t2]: [] }
    registerTerminalSink(t1, (x) => (got[t1].push(x), true))
    registerTerminalSink(t2, (x) => (got[t2].push(x), true))
    await studioControl("stage", "terminal", { session: t2, text: "ls" })
    expect(got[t1]).toEqual([])
    expect(got[t2]).toEqual(["ls"])
  })

  it("stage to a dead terminal NACKs unmounted", async () => {
    openTerm()
    const r = await studioControl("stage", "terminal", {
      session: "term:ghost", text: "ls",
    })
    expect(r.ok).toBe(false)
    expect(r.error?.code).toBe("target_unmounted")
  })

  it("stage into a registered control calls its onStage", async () => {
    const host = el()
    const got: string[] = []
    reg(registerControl({
      id: "chat.composer", label: "Composer", kind: "textarea",
      surface: "tray:chat", element: () => host,
      onStage: (t) => got.push(t),
    }))
    const r = await studioControl("stage", "chat.composer", { text: "draft" })
    expect(r.ok).toBe(true)
    expect(got).toEqual(["draft"])
  })
})

// ------------------------------------------------------------ errors ---

describe("errors", () => {
  it("unknown target suggests the nearest matches", async () => {
    const r = await studioControl("open", "setting")
    expect(r.ok).toBe(false)
    expect(r.error?.code).toBe("target_not_found")
    expect(r.error?.message).toContain("settings")
  })

  it("missing target / payload / unknown action are clean NACKs", async () => {
    expect((await studioControl("toggle")).error?.code).toBe("bad_payload")
    expect((await studioControl("stage", "terminal")).error?.code).toBe("bad_payload")
    expect((await studioControl("frobnicate", "settings")).error?.code).toBe("not_supported")
  })
})

// ------------------------------------------------------------- editor --

describe("editor reveal", () => {
  it("reveal editor {line} routes to the mounted editor handler", async () => {
    const id = openFileTab("a.py")
    const lines: number[] = []
    registerEditorReveal(id, (l) => lines.push(l))
    const r = await studioControl("reveal", "editor", {
      ws: "w1", path: "a.py", line: 42,
    })
    expect(r.ok).toBe(true)
    expect(lines).toEqual([42])
  })

  it("reveal editor with no mounted editor NACKs unmounted", async () => {
    const r = await studioControl("reveal", "editor", {
      ws: "w1", path: "nowhere.py", line: 1,
    })
    expect(r.ok).toBe(false)
    expect(r.error?.code).toBe("target_unmounted")
  })
})

// ------------------------------------------------------------ call -----

describe("call — surface domain ops", () => {
  it("routes {op, ...args} to the surface's call handler and returns the result", async () => {
    const calls: [string, Record<string, unknown>][] = []
    reg(registerSurface({
      id: "v:x", kind: "surface", label: "Viewer",
      getState: () => ({ ready: true }),
      call: async (op, args) => { calls.push([op, args]); return { op, n: args.degrees } },
    }))
    const r = await studioControl("call", "v:x", { op: "rotate", degrees: 45 })
    expect(r.ok).toBe(true)
    expect(r.result).toEqual({ op: "rotate", n: 45 })
    expect(calls).toEqual([["rotate", { degrees: 45 }]])
    expect(r.state_after).toEqual({ ready: true })
  })

  it("surfaces without a call handler NACK not_supported; missing op NACKs bad_payload", async () => {
    reg(registerSurface({ id: "panel:plain", kind: "panel", label: "P", toggle: () => {} }))
    expect((await studioControl("call", "panel:plain", { op: "x" })).error?.code).toBe("not_supported")
    reg(registerSurface({ id: "v:y", kind: "surface", label: "Y", call: async () => null }))
    expect((await studioControl("call", "v:y", {})).error?.code).toBe("bad_payload")
  })

  it("a thrown op maps to op_failed with its message", async () => {
    reg(registerSurface({
      id: "v:z", kind: "surface", label: "Z",
      call: async () => { throw new Error("stage not ready") },
    }))
    const r = await studioControl("call", "v:z", { op: "snapshot" })
    expect(r.ok).toBe(false)
    expect(r.error).toMatchObject({ code: "op_failed", message: "stage not ready" })
  })

  it("list advertises call as a capability", async () => {
    reg(registerSurface({ id: "v:c", kind: "surface", label: "C", call: async () => null }))
    const r = await studioControl("list")
    const s = (r.result as any).surfaces.find((s: any) => s.id === "v:c")
    expect(s.caps).toContain("call")
  })
})

// --------------------------------------------------------- ngl targets -

import { resolveNglTarget, studioHasTarget } from "./studio"

describe("ngl targets", () => {
  it("ngl:<path>#<node> resolves to the mounted canvas viewer", async () => {
    openFileTab("run.rb")
    const call = vi.fn(async () => ({ rotated: true }))
    reg(registerSurface({
      id: "ngl:file:w1:run.rb:n7", kind: "surface", label: "V", call,
    }))
    const r = await studioControl("call", "ngl:run.rb#n7", { op: "rotate" })
    expect(r.ok).toBe(true)
    expect(call).toHaveBeenCalled()
    expect(r.target).toBe("ngl:file:w1:run.rb:n7")
  })

  it("studioHasTarget knows surfaces, tabs and aliases", () => {
    const tid = openFileTab("run.rb")
    reg(registerSurface({ id: `ngl:${tid}:n7`, kind: "surface", label: "V" }))
    expect(studioHasTarget(`ngl:${tid}:n7`)).toBe(true)
    expect(studioHasTarget("ngl:run.rb#n7")).toBe(true)
    expect(studioHasTarget(`tab:${tid}`)).toBe(true)
    expect(studioHasTarget("ngl:nope.rb#n9")).toBe(false)
    expect(resolveNglTarget("ngl:nope.rb#n9")).toBeNull()
  })

  it("open mounts an unmounted ngl target through its runbook tab", async () => {
    readFile.mockResolvedValue({ name: "run.rb", content: "x", etag: "e1" })
    const t = setTimeout(() => {
      unsubs.push(registerSurface({
        id: "ngl:file:w1:run.rb:n1", kind: "surface", label: "V",
        element: () => el(),
      }))
    }, 300)
    const r = await studioControl("open", "ngl:file:w1:run.rb:n1")
    clearTimeout(t)
    expect(r.ok).toBe(true)
    expect(r.target).toBe("ngl:file:w1:run.rb:n1")
  })
})

// ------------------------------------------------------ slides targets -

import { resolveSlidesTarget } from "./studio"
import { useExplorer } from "@/stores/explorer"

describe("slides targets", () => {
  it("slides:<path> resolves to the mounted deck surface", async () => {
    const tid = openFileTab("decks/demo.pptx")
    const call = vi.fn(async () => ({ added: true }))
    reg(registerSurface({
      id: `slides:${tid}`, kind: "surface", label: "demo.pptx", call,
    }))
    const r = await studioControl("call", "slides:decks/demo.pptx", {
      op: "add_text",
    })
    expect(r.ok).toBe(true)
    expect(call).toHaveBeenCalledWith("add_text", {})
    expect(r.target).toBe(`slides:${tid}`)
  })

  it("alias forms all resolve — ws:path, title, canonical id", () => {
    const tid = openFileTab("decks/demo.pptx")
    reg(registerSurface({
      id: `slides:${tid}`, kind: "surface", label: "demo.pptx",
    }))
    expect(resolveSlidesTarget(`slides:${tid}`)).toBe(`slides:${tid}`)
    expect(resolveSlidesTarget("slides:w1:decks/demo.pptx")).toBe(`slides:${tid}`)
    expect(resolveSlidesTarget("slides:decks/demo.pptx")).toBe(`slides:${tid}`)
    expect(resolveSlidesTarget("slides:demo.pptx")).toBe(`slides:${tid}`)
    expect(resolveSlidesTarget("slides:nope.pptx")).toBeNull()
    expect(studioHasTarget("slides:decks/demo.pptx")).toBe(true)
    expect(studioHasTarget("slides:nope.pptx")).toBe(false)
  })

  it("open mounts an unmounted deck through its file tab", async () => {
    useExplorer.setState({
      workspaces: [{ id: "w1", name: "w1", path: "/w" } as never],
    })
    readFile.mockResolvedValue({ name: "d.pptx", content: "x", etag: "e1" })
    const t = setTimeout(() => {
      unsubs.push(registerSurface({
        id: "slides:file:w1:d.pptx", kind: "surface", label: "d",
        element: () => el(),
        /* the real decl's open = activate the tab — any handler proves
         * the surface mounts; dispatch just needs one declared */
        open: async () => {},
      }))
    }, 300)
    const r = await studioControl("open", "slides:d.pptx")
    clearTimeout(t)
    useExplorer.setState({ workspaces: [] })
    expect(r.ok).toBe(true)
    expect(r.target).toBe("slides:file:w1:d.pptx")
  })
})
