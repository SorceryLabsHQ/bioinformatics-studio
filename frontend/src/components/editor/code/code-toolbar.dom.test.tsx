/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
/* CodeToolbar — the script action strip shows for code files
 * (.py/.r/.sh) and stays out of plain text/data editors. */

import { describe, it, expect } from "vitest"
import { cleanup, render } from "@testing-library/react"
import { afterEach } from "vitest"
import { CodeToolbar } from "./code-toolbar"
import { codeToolbarFor } from "@/lib/languages"
import type { PaneTab } from "@/stores/panes"

function tab(path: string): PaneTab {
  return { id: `t:${path}`, ws: "w", path, title: path } as PaneTab
}

afterEach(cleanup)

describe("code toolbar", () => {
  it("renders for python, r and shell — not for text files", () => {
    for (const [path, on] of [
      ["a.py", true],
      ["pipe.R", true],
      ["run.sh", true],
      ["run.bash", true],
      ["notes.md", false],
      ["cfg.json", false],
      ["x.txt", false],
    ] as const) {
      expect(codeToolbarFor(path), path).toBe(on)
    }
  })

  it("shows the language chip and placeholder actions for .py", () => {
    const { container } = render(<CodeToolbar tab={tab("script.py")} />)
    expect(container.textContent).toContain("python")
    expect(container.textContent).toContain("Run")
    expect(container.textContent).toContain("Format")
  })

  it("renders nothing for a non-script file", () => {
    const { container } = render(<CodeToolbar tab={tab("data.csv")} />)
    expect(container.innerHTML).toBe("")
  })
})
