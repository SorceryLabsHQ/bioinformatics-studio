/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest"

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>()
  return {
    ...actual,
    api: { ...actual.api, setSetting: vi.fn(() => Promise.resolve()) },
  }
})
vi.mock("@/lib/ws", () => ({ subscribeWs: vi.fn(() => () => {}) }))

import {
  FONTS,
  THEME_DEFAULT_FONT,
  UI_STYLES,
  applyFont,
  applyUiStyle,
} from "@/lib/appearance"

function appliedSans(): string {
  return document.documentElement.style.getPropertyValue("--font-sans")
}

afterEach(() => {
  document.documentElement.className = ""
  document.documentElement.style.removeProperty("--font-sans")
  document.documentElement.style.fontFamily = ""
  localStorage.clear()
})

describe("theme default fonts", () => {
  it("every UI style maps to a real font entry", () => {
    for (const s of UI_STYLES) {
      expect(FONTS.some((f) => f.id === THEME_DEFAULT_FONT[s.id])).toBe(true)
    }
  })

  it("Default resolves to Handwritten under Looseleaf", () => {
    applyUiStyle("ll")
    applyFont("archivo")
    expect(appliedSans()).toContain("Caveat")
    expect(appliedSans()).toContain("Kevin Sans")
  })

  it("Default resolves to Archivo under Neobrutalism", () => {
    applyUiStyle("neo")
    applyFont("archivo")
    expect(appliedSans()).toContain("Archivo")
  })

  it("explicit picks apply verbatim regardless of theme", () => {
    applyUiStyle("ll")
    applyFont("poppins")
    expect(appliedSans()).toContain("Poppins")
  })

  it("switching styles re-resolves a Default pick, keeps explicit picks", () => {
    localStorage.setItem("sorcery-font", "archivo")
    applyUiStyle("ll")
    expect(appliedSans()).toContain("Caveat")
    applyUiStyle("neo")
    expect(appliedSans()).toContain("Archivo")

    localStorage.setItem("sorcery-font", "jetbrains")
    applyUiStyle("ll")
    expect(appliedSans()).toContain("JetBrains Mono")
  })
})
