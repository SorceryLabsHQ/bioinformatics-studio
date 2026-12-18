/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
import { describe, expect, it } from "vitest"
import { htmlToParagraphs, paragraphsToEditDom } from "./rich-text"

const div = (html: string) => {
  const d = document.createElement("div")
  d.innerHTML = html
  return d
}

describe("htmlToParagraphs", () => {
  it("keeps <b>/<i>/<u> tags as run flags", () => {
    const p = htmlToParagraphs(div("<div>a <b>bold</b> <i>it</i> <u>un</u></div>"))
    expect(p[0].runs).toMatchObject([
      { text: "a " }, { text: "bold", bold: true },
      { text: " " }, { text: "it", italic: true },
      { text: " " }, { text: "un", underline: true },
    ])
  })

  it("keeps font-weight:bold spans (execCommand's other output)", () => {
    const p = htmlToParagraphs(
      div('<div>a <span style="font-weight:bold">bold</span> t</div>')
    )
    expect(p[0].runs.find((r) => r.text === "bold")?.bold).toBe(true)
    expect(p[0].runs.find((r) => r.text === " t")?.bold).toBeFalsy()
  })

  it("splits block children into paragraphs", () => {
    const p = htmlToParagraphs(div("<div>one</div><div>two</div>"))
    expect(p).toHaveLength(2)
    expect(p[1].runs[0].text).toBe("two")
  })
})

describe("paragraphsToEditDom", () => {
  it("treats run color/fontFamily/text as data, never markup", () => {
    const payload = 'x"><img src=x onerror="window.__x=1">'
    const host = document.createElement("div")
    host.replaceChildren(...paragraphsToEditDom([{
      runs: [{
        text: `<img src=x onerror="window.__x=1">`,
        color: payload,
        fontFamily: payload,
      }],
    }]))
    document.body.appendChild(host)
    expect((window as unknown as Record<string, unknown>).__x).toBeUndefined()
    expect(host.querySelector("img")).toBeNull()
    expect(host.textContent).toContain("onerror")
    host.remove()
  })

  it("applies legit styles and keeps b/i/u wrappers", () => {
    const host = document.createElement("div")
    host.replaceChildren(...paragraphsToEditDom([{
      runs: [{ text: "hi", bold: true, color: "#aabbcc", fontFamily: "Arial", fontSize: 12 }],
    }]))
    const span = host.querySelector("b span") as HTMLElement
    expect(span.textContent).toBe("hi")
    expect(span.style.color).toBeTruthy()
    expect(span.style.fontSize).toBe("12pt")
  })
})
