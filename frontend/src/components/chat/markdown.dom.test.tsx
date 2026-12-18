/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { Markdown } from "./markdown"
import { StreamingText } from "./streaming-text"
import { ThinkingBlock } from "./thinking-block"

beforeEach(cleanup)

describe("Markdown", () => {
  it("renders headings, bold, lists, and inline code as markup", () => {
    render(
      <Markdown text={"# Title\n\nsome **bold** and `code`\n\n- one\n- two"} />
    )
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Title")
    expect(screen.getByText("bold").tagName).toBe("STRONG")
    expect(screen.getByText("code").tagName).toBe("CODE")
    expect(screen.getAllByRole("listitem")).toHaveLength(2)
  })

  it("renders fenced code in a pre block with a copy button", () => {
    const { container } = render(
      <Markdown text={"```ts\nconst x = 1\n```"} />
    )
    const pre = container.querySelector("pre")
    expect(pre?.textContent).toContain("const x = 1")
    expect(screen.getByLabelText("copy code")).toBeTruthy()
    // inline-code styling must not double-apply inside the pre
    expect(container.querySelector("pre code")).toBeTruthy()
  })

  it("renders gfm tables", () => {
    const { container } = render(
      <Markdown text={"| a | b |\n|---|---|\n| 1 | 2 |"} />
    )
    expect(container.querySelectorAll("th")).toHaveLength(2)
    expect(container.querySelectorAll("td")).toHaveLength(2)
  })

  it("copy button writes the block's text to the clipboard", async () => {
    const writes: string[] = []
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: async (t: string) => void writes.push(t) },
      configurable: true,
    })
    render(<Markdown text={"```\nhello block\n```"} />)
    fireEvent.click(screen.getByLabelText("copy code"))
    expect(writes[0]).toContain("hello block")
  })

  it("links open externally and keep the href", () => {
    render(<Markdown text="see [docs](https://example.com/x)" />)
    const a = screen.getByRole("link", { name: "docs" })
    expect(a.getAttribute("href")).toBe("https://example.com/x")
    expect(a.getAttribute("target")).toBe("_blank")
  })
})

describe("StreamingText", () => {
  it("renders streamed tokens as markdown mid-turn", () => {
    const { container } = render(
      <StreamingText text={"**partial** reply `x`"} />
    )
    expect(screen.getByText("partial").tagName).toBe("STRONG")
    expect(container.querySelector("code")?.textContent).toBe("x")
  })
})

describe("ThinkingBlock", () => {
  it("renders reasoning as markdown when expanded", () => {
    render(<ThinkingBlock text="reasoning with **emphasis**" live={false} />)
    fireEvent.click(screen.getByText("Reasoning"))
    expect(screen.getByText("emphasis").tagName).toBe("STRONG")
  })
})
