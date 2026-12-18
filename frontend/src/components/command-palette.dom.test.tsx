/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
/* Global ⌘S/Ctrl+S fallback — anywhere outside an editor the browser's
 * Save Page dialog would open; the palette's global keybinding swallows
 * it and saves the focused pane's active file tab instead. Editors that
 * bind their own save (canvas/notebook/Monaco) preventDefault before
 * the bubble listener sees the event — they must not double-save. */

import { describe, expect, it, vi, beforeEach, afterEach } from "vitest"
import { render, cleanup } from "@testing-library/react"
import { createElement } from "react"

const saveTab = vi.fn().mockResolvedValue(undefined)
vi.mock("@/lib/editor-bridge", () => ({
  saveTab: (...a: unknown[]) => saveTab(...a),
  forceSaveTab: vi.fn().mockResolvedValue(undefined),
  registerEditorActions: vi.fn().mockReturnValue(() => {}),
  registerEditorKind: vi.fn(),
}))

import { CommandPalette } from "./command-palette"
import { usePanes } from "@/stores/panes"
import { fileTabId } from "@/lib/workbench"

const TAB = fileTabId("w1", "a.runbook")

const seedPanes = (withFile = true) =>
  usePanes.setState({
    hydrated: true,
    areas: { editor: { t: "leaf", id: "n1", pane: "p1" }, bottom: null },
    panes: {
      p1: {
        id: "p1",
        tabs: withFile
          ? [{ id: TAB, kind: "file" as const, title: "a.runbook", ws: "w1", path: "a.runbook" }]
          : [],
        active: withFile ? TAB : null,
      },
    },
    focused: { editor: "p1", bottom: null },
    drag: null,
  })

const ctrlS = () => {
  const e = new KeyboardEvent("keydown", {
    key: "s",
    ctrlKey: true,
    bubbles: true,
    cancelable: true,
  })
  // dispatchEvent returns false when a listener ran preventDefault —
  // i.e. the browser's Save Page dialog is suppressed
  const proceeded = window.dispatchEvent(e)
  return { proceeded, e }
}

describe("global Ctrl+S fallback", () => {
  beforeEach(() => {
    saveTab.mockClear()
    render(createElement(CommandPalette))
  })
  afterEach(cleanup)

  it("saves the focused pane's active file tab and swallows the browser default", () => {
    seedPanes()
    const { proceeded } = ctrlS()
    expect(proceeded).toBe(false)
    expect(saveTab).toHaveBeenCalledTimes(1)
    expect(saveTab).toHaveBeenCalledWith(TAB)
  })

  it("does not save a second time when an editor already handled the event", () => {
    seedPanes()
    const e = new KeyboardEvent("keydown", {
      key: "s",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    })
    e.preventDefault() // an editor's own binding ran first
    window.dispatchEvent(e)
    expect(saveTab).not.toHaveBeenCalled()
  })

  it("still swallows the browser default when no file tab is open", () => {
    seedPanes(false)
    const { proceeded } = ctrlS()
    expect(proceeded).toBe(false)
    expect(saveTab).not.toHaveBeenCalled()
  })
})
