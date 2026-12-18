/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest"
import { render, waitFor } from "@testing-library/react"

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

import { TableView } from "./table-view"
import { useWorkbench } from "@/lib/workbench"
import type { PaneTab } from "@/stores/panes"

const TAB: PaneTab = {
  id: "file:w1:big.csv",
  kind: "file",
  title: "big.csv",
  ws: "w1",
  path: "big.csv",
} as PaneTab

function makePages(text: string, pageLen: number) {
  return (offset: number) => {
    const slice = text.slice(offset, offset + pageLen)
    const next = offset + slice.length
    return {
      name: "big.csv",
      path: "big.csv",
      type: "file",
      size: text.length,
      mtime: 0,
      etag: "e",
      encoding: "utf-8" as const,
      content: slice,
      offset,
      next_offset: next,
      eof: next >= text.length,
    }
  }
}

beforeEach(() => {
  readFile.mockReset()
  useWorkbench.setState({ buffers: {} })
})

describe("TableView oversized (paged) mode", () => {
  it("pages a >cap file in via ranged reads and renders all rows", async () => {
    const rows = ["h1,h2"]
    for (let i = 0; i < 500; i++) rows.push(`r${i},v${i}`)
    const text = rows.join("\n") + "\n"
    const paged = makePages(text, 2_000)
    readFile.mockImplementation((_ws: string, _p: string, r?: { offset?: number }) =>
      Promise.resolve(paged(r?.offset ?? 0)))

    useWorkbench.setState({
      buffers: { [TAB.id]: { content: "", oversized: true } },
    })

    const { container } = render(<TableView tab={TAB} />)
    await waitFor(() =>
      expect(container.textContent).toContain("read-only · streamed")
    )
    // all 500 body rows streamed into the model — but only the visible
    // window is in the DOM (that's the whole point of windowing)
    expect(container.textContent).toContain("500 rows")
    expect(container.textContent).toContain("r0")
    expect(container.textContent).not.toContain("r499")
    expect(readFile.mock.calls.length).toBeGreaterThan(1)
    expect(readFile.mock.calls[0][2]).toEqual(
      expect.objectContaining({ offset: 0 })
    )
    expect(readFile.mock.calls[1][2]).toEqual(
      expect.objectContaining({ offset: 2_000 })
    )
  })

  it("shows a stream error when a page fails", async () => {
    readFile.mockRejectedValue(new Error("disk gone"))
    useWorkbench.setState({
      buffers: { [TAB.id]: { content: "", oversized: true } },
    })
    const { container } = render(<TableView tab={TAB} />)
    await waitFor(() =>
      expect(container.textContent).toContain("disk gone")
    )
  })
})

describe("TableView buffered mode (unchanged small files)", () => {
  it("renders rows and keeps the text toggle", async () => {
    useWorkbench.setState({
      buffers: {
        [TAB.id]: {
          content: "a,b\n1,2\n3,4\n",
          etag: "e",
          encoding: "utf-8",
        },
      },
    })
    const { container } = render(<TableView tab={TAB} />)
    await waitFor(() => expect(container.textContent).toContain("a"))
    expect(container.textContent).toContain("2 rows")
    expect(container.textContent).toContain("text")
  })
})
