/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
/// <reference types="node" />
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import {
  FALLBACK_BG,
  SCENE_BG_OPTIONS,
  cssColorToHex,
  isSceneBg,
  sceneBackground,
  styleStageTooltip,
  themeToken,
} from "./theme"

/** stand-in for a real 2D canvas: remembers the colour it was given and
 *  "paints" a fixed pixel for known colours; unknown ones are rejected
 *  the way a browser rejects invalid CSS (fillStyle left unchanged) */
function fakeCanvas(known: Record<string, [number, number, number, number]>) {
  let fill = "#000000"
  let pixel: [number, number, number, number] = [0, 0, 0, 0]
  const ctx = {
    get fillStyle() {
      return fill
    },
    set fillStyle(v: string) {
      if (v.startsWith("#") || v in known) fill = v
    },
    clearRect: () => {
      pixel = [0, 0, 0, 0]
    },
    fillRect: () => {
      pixel = known[fill] ?? [1, 2, 3, 255]
    },
    getImageData: () => ({ data: pixel }),
  }
  return vi
    .spyOn(HTMLCanvasElement.prototype, "getContext")
    .mockReturnValue(ctx as unknown as CanvasRenderingContext2D)
}

beforeEach(() => {
  document.documentElement.removeAttribute("style")
  document.documentElement.className = ""
})
afterEach(() => vi.restoreAllMocks())

describe("cssColorToHex", () => {
  it("resolves a colour through the canvas, padded lowercase hex", () => {
    fakeCanvas({ "oklch(0.145 0 0)": [10, 10, 10, 255], "rgb(1 2 3)": [1, 2, 3, 255] })
    expect(cssColorToHex("oklch(0.145 0 0)")).toBe("#0a0a0a")
    expect(cssColorToHex("rgb(1 2 3)")).toBe("#010203".replace("#010203", "#010203"))
  })

  it("returns null for an invalid colour instead of painting black", () => {
    fakeCanvas({})
    expect(cssColorToHex("not-a-colour")).toBeNull()
  })

  it("returns null for empty input and fully transparent results", () => {
    fakeCanvas({ "rgb(0 0 0 / 0)": [0, 0, 0, 0] })
    expect(cssColorToHex("")).toBeNull()
    expect(cssColorToHex("rgb(0 0 0 / 0)")).toBeNull()
  })

  it("returns null when there is no 2D context (non-browser)", () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null)
    expect(cssColorToHex("#fff")).toBeNull()
  })

  it("never throws if the canvas API does", () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => {
      throw new Error("boom")
    })
    expect(cssColorToHex("#fff")).toBeNull()
  })
})

describe("themeToken", () => {
  it("reads a CSS variable from the root, trimmed", () => {
    document.documentElement.style.setProperty("--background", "  oklch(0.145 0 0) ")
    expect(themeToken("--background")).toBe("oklch(0.145 0 0)")
  })
  it("missing variable → null", () => {
    expect(themeToken("--does-not-exist")).toBeNull()
  })
})

describe("sceneBackground", () => {
  it("explicit overrides ignore the app theme", () => {
    expect(sceneBackground("light", true)).toBe(FALLBACK_BG.light)
    expect(sceneBackground("dark", false)).toBe(FALLBACK_BG.dark)
  })

  it("'theme' reads the app's --background token", () => {
    document.documentElement.style.setProperty("--background", "oklch(0.2 0 0)")
    fakeCanvas({ "oklch(0.2 0 0)": [20, 21, 22, 255] })
    expect(sceneBackground("theme", true)).toBe("#141516")
  })

  it("follows a theme change (token changes → colour changes)", () => {
    fakeCanvas({ "oklch(1 0 0)": [255, 255, 255, 255], "oklch(0.145 0 0)": [10, 10, 10, 255] })
    document.documentElement.style.setProperty("--background", "oklch(1 0 0)")
    expect(sceneBackground("theme", false)).toBe("#ffffff")
    document.documentElement.style.setProperty("--background", "oklch(0.145 0 0)")
    expect(sceneBackground("theme", true)).toBe("#0a0a0a")
  })

  it("falls back to the stylesheet's own light/dark colours if the token can't be resolved", () => {
    expect(sceneBackground("theme", true)).toBe(FALLBACK_BG.dark)
    expect(sceneBackground("theme", false)).toBe(FALLBACK_BG.light)
  })

  it("fallbacks equal the stylesheet's --background (guards drift)", () => {
    const css = readFileSync(join(process.cwd(), "src/index.css"), "utf8")
    const light = /:root\s*{[^}]*--background:\s*oklch\(1 0 0\)/.test(css)
    const dark = /\.dark\s*{[\s\S]*?--background:\s*oklch\(0\.145 0 0\)/.test(css)
    expect(light).toBe(true) // #ffffff
    expect(dark).toBe(true) // #0a0a0a
  })
})

describe("scene background options", () => {
  it("default option follows the theme and the type guard is strict", () => {
    expect(SCENE_BG_OPTIONS[0]).toEqual({ value: "theme", label: "Match app theme" })
    expect(SCENE_BG_OPTIONS.map((o) => o.value)).toEqual(["theme", "light", "dark"])
    expect(isSceneBg("dark")).toBe(true)
    expect(isSceneBg("black")).toBe(false)
    expect(isSceneBg(undefined)).toBe(false)
  })
})

describe("styleStageTooltip", () => {
  it("uses theme variables, not literal colours", () => {
    const el = document.createElement("div")
    styleStageTooltip(el)
    expect(el.style.background).toContain("var(--popover)")
    expect(el.style.color).toContain("var(--popover-foreground)")
    expect(el.style.borderColor).toContain("var(--border)")
  })
  it("tolerates a missing tooltip", () => {
    expect(() => styleStageTooltip(null)).not.toThrow()
    expect(() => styleStageTooltip(undefined)).not.toThrow()
  })
})

describe("viewer chrome is built from theme tokens only", () => {
  const dir = join(process.cwd(), "src/components/editor/canvas/viewers/ngl")
  const files = readdirSync(dir).filter((f: string) => f.endsWith(".tsx") && !f.includes(".test."))
  // literal palette / white / black / hex colours would NOT follow dark mode
  const HARD = /\b(?:bg|text|border|ring|fill|stroke|from|to|via)-(?:white|black|gray|slate|zinc|neutral|stone)\b|#[0-9a-fA-F]{3,8}\b|rgba?\(/

  it("has components to check", () => expect(files.length).toBeGreaterThan(5))

  for (const f of files) {
    it(`${f} has no hard-coded theme-blind colours`, () => {
      const src = readFileSync(join(dir, f), "utf8")
      const hit = src.split("\n").filter((l: string) => HARD.test(l))
      expect(hit).toEqual([])
    })
  }
})
