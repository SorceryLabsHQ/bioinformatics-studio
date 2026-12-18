/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
import { createRef } from "react"
import { act, render } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import { SlashMenuList } from "./SlashMenu"

const ITEMS = [{ title: "Heading" }, { title: "Table" }, { title: "Structure" }]
const key = (k: string) => ({ event: new KeyboardEvent("keydown", { key: k }) })
const active = (c: HTMLElement) =>
  [...c.querySelectorAll("button")].findIndex((b) => b.className.split(" ").includes("bg-accent"))

describe("slash menu keyboard", () => {
  it("ArrowDown / ArrowUp move the highlight (wrapping) and Enter picks it", () => {
    const ref = createRef<{ onKeyDown: (e: { event: KeyboardEvent }) => boolean }>()
    const command = vi.fn()
    const { container, rerender } = render(<SlashMenuList ref={ref} items={ITEMS} command={command} />)
    expect(active(container)).toBe(0)

    act(() => { expect(ref.current!.onKeyDown(key("ArrowDown"))).toBe(true) })
    expect(active(container)).toBe(1)
    // a host re-render with a fresh-but-equal array must not reset it
    rerender(<SlashMenuList ref={ref} items={[...ITEMS]} command={command} />)
    expect(active(container)).toBe(1)

    act(() => { ref.current!.onKeyDown(key("ArrowUp")); ref.current!.onKeyDown(key("ArrowUp")) })
    expect(active(container)).toBe(2) // wrapped from 0

    act(() => { ref.current!.onKeyDown(key("Enter")) })
    expect(command).toHaveBeenCalledWith(ITEMS[2])
  })
})
