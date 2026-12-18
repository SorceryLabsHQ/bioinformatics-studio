/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
/* Repro: the remote-edit echo that caused "Maximum update depth
 * exceeded". A mirrored edit lands in backups → the buffer effect calls
 * model.setValue → onDidChangeContent fires → and the handler used to
 * funnel it straight back through noteEdit → broadcast → the other
 * window applied it → its setValue echoed back → two windows could
 * ping-pong divergent text forever, rendering hundreds of updates.
 *
 * These tests pin the fix: setValue-driven changes are marked "external"
 * and never re-enter noteEdit, and receivers never re-broadcast. */

import { describe, expect, it, vi, beforeEach } from "vitest"
import { render, act } from "@testing-library/react"
import { createElement } from "react"

// -- fake monaco ------------------------------------------------------------
// Just enough surface for CodeEditor: createModel/create, onDidChangeContent
// firing SYNCHRONOUSLY inside setValue (the behavior that drove the echo).

type ChangeEvent = { isFlush: boolean }
type Listener = (e: ChangeEvent) => void

class FakeModel {
  private value: string
  private listeners = new Set<Listener>()
  disposed = false
  onDispose?: () => void
  constructor(v: string) {
    this.value = v
  }
  getValue() {
    return this.value
  }
  // real monaco: setValue fires onDidChangeContent with isFlush=true
  setValue(v: string) {
    if (v === this.value) return
    this.value = v
    for (const l of [...this.listeners]) l({ isFlush: true })
  }
  // simulate a keystroke — incremental edit, isFlush=false
  type(v: string) {
    if (v === this.value) return
    this.value = v
    for (const l of [...this.listeners]) l({ isFlush: false })
  }
  getAlternativeVersionId() {
    return 1
  }
  isDisposed() {
    return this.disposed
  }
  dispose() {
    this.disposed = true
    this.onDispose?.()
  }
  onDidChangeContent(l: Listener) {
    this.listeners.add(l)
    return { dispose: () => this.listeners.delete(l) }
  }
}

class FakeEditor {
  model: FakeModel | null = null
  setModel(m: FakeModel) {
    this.model = m
  }
  getModel() {
    return this.model
  }
  saveViewState() {
    return null
  }
  restoreViewState() {}
  focus() {}
  getPosition() {
    return null
  }
  dispose() {}
  addCommand() {}
}

const fakeMonaco = vi.hoisted(() => {
  const editors: FakeEditor[] = []
  // ModelService faithful behavior: models register by uri, a second
  // createModel on a live uri throws, dispose frees the uri
  const modelsByUri = new Map<string, FakeModel>()
  return {
    editors,
    modelsByUri,
    editor: {
      createModel: (
        content: string,
        _lang?: string,
        uri?: { toString(): string }
      ) => {
        const key = uri?.toString()
        if (key && modelsByUri.has(key))
          throw new Error(
            "ModelService: Cannot add model because it already exists!"
          )
        const m = new FakeModel(content)
        if (key) {
          modelsByUri.set(key, m)
          m.onDispose = () => {
            modelsByUri.delete(key)
          }
        }
        return m
      },
      getModel: (uri: { toString(): string }) =>
        modelsByUri.get(uri.toString()) ?? null,
      create: () => {
        const e = new FakeEditor()
        editors.push(e)
        return e
      },
      defineTheme: vi.fn(),
      setTheme: vi.fn(),
    },
    Uri: { parse: (s: string) => ({ toString: () => s }) },
    KeyMod: { CtrlCmd: 0 },
    KeyCode: { KeyS: 0 },
  }
})

vi.mock("@/lib/monaco-setup", () => ({
  monaco: fakeMonaco,
  languageFor: () => "plaintext",
  defineSorceryTheme: vi.fn(),
  sorceryThemeName: () => "vs",
}))

const readFile = vi.fn()
const writeFile = vi.fn()
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>()
  return {
    ...actual,
    api: {
      ...actual.api,
      readFile: (...a: unknown[]) => readFile(...a),
      writeFile: (...a: unknown[]) => writeFile(...a),
      setSetting: vi.fn().mockResolvedValue(undefined),
    },
  }
})
vi.mock("sonner", () => ({
  toast: { warning: vi.fn(), info: vi.fn(), error: vi.fn(), success: vi.fn() },
}))

import { CodeEditor } from "./code-editor"
import { useWorkbench, fileTabId } from "@/lib/workbench"
import { usePanes } from "@/stores/panes"

const TAB = fileTabId("w1", "a.py")
const tab = {
  id: TAB,
  kind: "file" as const,
  title: "a.py",
  ws: "w1",
  path: "a.py",
}

// spy (call-through) — counts what this context broadcasts while still
// letting happy-dom deliver messages to sibling channel objects
const postSpy = vi.spyOn(BroadcastChannel.prototype, "postMessage")

function reset() {
  useWorkbench.setState({
    buffers: { [TAB]: { content: "x=1", etag: "e1" } },
    backups: {},
  })
  usePanes.setState({
    hydrated: false,
    areas: { editor: null, bottom: null },
    panes: {},
    focused: { editor: null, bottom: null },
    drag: null,
  })
  usePanes.getState().hydrate(null)
  usePanes.getState().openTab("editor", { ...tab })
  fakeMonaco.modelsByUri.clear()
  postSpy.mockClear()
}

const flush = () => new Promise((r) => setTimeout(r, 30))

describe("code-editor cross-window sync", () => {
  beforeEach(reset)

  it("remote edit paints the mirror WITHOUT echoing back onto the channel", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {})
    render(createElement(CodeEditor, { tab }))
    await act(flush)
    postSpy.mockClear()

    // a keystroke in the other window arrives as a broadcast
    await act(async () => {
      new BroadcastChannel("sorcery:file-buffers").postMessage({
        t: "edit",
        id: TAB,
        text: "x=1\n# remote",
      })
      await flush()
    })
    await act(flush)

    // the mirror landed…
    expect(useWorkbench.getState().backups[TAB]).toBe("x=1\n# remote")
    // …and no echo left this window — the only post on the channel is
    // the remote message we injected; an echo would add a second one
    const posts = postSpy.mock.calls.filter(
      (c) => (c[0] as { id?: string }).id === TAB
    )
    expect(posts).toHaveLength(1)
    expect(
      spy.mock.calls.filter((c) =>
        String(c[0]).includes("Maximum update depth")
      )
    ).toEqual([])
    spy.mockRestore()
  })

  it("split panes: remote edit on the shared model can't echo", async () => {
    // the real trigger: two CodeEditor instances share one monaco model
    // (keyed by tab.id). Instance A's effect does setValue while B's
    // onDidChangeContent is still attached → without the isFlush guard
    // that re-enters noteEdit → broadcast → other window echoes → loop.
    const spy = vi.spyOn(console, "error").mockImplementation(() => {})
    render(
      createElement(
        "div",
        null,
        createElement(CodeEditor, { tab }),
        createElement(CodeEditor, { tab })
      )
    )
    await act(flush)
    postSpy.mockClear()

    await act(async () => {
      new BroadcastChannel("sorcery:file-buffers").postMessage({
        t: "edit",
        id: TAB,
        text: "x=1\n# remote",
      })
      await flush()
    })
    await act(flush)

    expect(useWorkbench.getState().backups[TAB]).toBe("x=1\n# remote")
    // only the injected remote message — no echo, ever
    expect(
      postSpy.mock.calls.filter(
        (c) => (c[0] as { id?: string }).id === TAB
      )
    ).toHaveLength(1)
    expect(
      spy.mock.calls.filter((c) =>
        String(c[0]).includes("Maximum update depth")
      )
    ).toEqual([])
    spy.mockRestore()
  })

  it("alternating remote edits converge instead of ping-ponging", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {})
    render(createElement(CodeEditor, { tab }))
    await act(flush)
    postSpy.mockClear()

    // the old bug's signature: two windows fighting over divergent text —
    // simulate the inbound half by alternating mirrors rapidly
    const chan = new BroadcastChannel("sorcery:file-buffers")
    for (const text of ["A", "B", "A", "B", "C"]) {
      await act(async () => {
        chan.postMessage({ t: "edit", id: TAB, text })
        await flush()
      })
    }
    await act(flush)

    expect(useWorkbench.getState().backups[TAB]).toBe("C")
    expect(
      spy.mock.calls.filter((c) =>
        String(c[0]).includes("Maximum update depth")
      )
    ).toEqual([])
    spy.mockRestore()
  })

  it("a real local edit still broadcasts (suppression is setValue-scoped)", async () => {
    render(createElement(CodeEditor, { tab }))
    await act(flush)
    postSpy.mockClear()

    // a real keystroke — incremental change, isFlush=false → noteEdit
    const model = fakeMonaco.editors[0].getModel()!
    await act(async () => {
      model.type("x=1\n# typed here")
      await flush()
    })
    expect(
      postSpy.mock.calls.some(
        (c) =>
          (c[0] as { t?: string; id?: string }).t === "edit" &&
          (c[0] as { id?: string }).id === TAB
      )
    ).toBe(true)
    expect(useWorkbench.getState().backups[TAB]).toBe("x=1\n# typed here")
  })

  it("a uri collision reuses the live model — createModel never throws", async () => {
    // regression for "ModelService: Cannot add model because it already
    // exists": an HMR re-eval empties the module's model map while
    // monaco's service still holds them (Uri.parse normalization can
    // also collapse two tabs onto one uri). ensureModel must reuse the
    // live model, not createModel over it.
    const mk = (path: string) => ({
      id: fileTabId("w1", path),
      kind: "file" as const,
      title: path,
      ws: "w1",
      path,
    })
    const bTab = mk("b.py")
    const cTab = mk("c.py")
    useWorkbench.setState({
      buffers: {
        ...useWorkbench.getState().buffers,
        [bTab.id]: { content: "y=2", etag: "e1" },
        [cTab.id]: { content: "z=3", etag: "e1" },
      },
    })
    usePanes.getState().openTab("editor", { ...bTab })
    usePanes.getState().openTab("editor", { ...cTab })

    const spy = vi.spyOn(console, "error").mockImplementation(() => {})
    // collapse both tabs onto one uri — stand-in for the real-world
    // causes (normalization, map loss across HMR)
    const orig = fakeMonaco.Uri.parse
    fakeMonaco.Uri.parse = () => ({ toString: () => "sorcery:///w1/shared" })
    const before = fakeMonaco.editors.length
    try {
      render(
        createElement(
          "div",
          null,
          createElement(CodeEditor, { tab: bTab }),
          createElement(CodeEditor, { tab: cTab })
        )
      )
      await act(flush)
      const [eb, ec] = fakeMonaco.editors.slice(before)
      // both editors live, sharing one model — no throw
      expect(eb.getModel()).toBeTruthy()
      expect(eb.getModel()).toBe(ec.getModel())
    } finally {
      fakeMonaco.Uri.parse = orig
    }
    expect(
      spy.mock.calls.filter((c) =>
        String(c[0]).includes("Cannot add model")
      )
    ).toEqual([])
    spy.mockRestore()
  })
})
