/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
/* SpecFields — the Structure/Track node form. The file_path socket is
 * a real input port: while an edge lands on `n.file_path` the typed
 * field mutes (the wire wins at exec; unlinking restores it). */

import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render } from "@testing-library/react"
import { createElement } from "react"
import { emptyRunbook } from "../model/types"
import { useCanvas } from "../store"

// the Handle needs xyflow node internals we don't need here — a stub
// keeps this test about the field, not the graph plumbing
vi.mock("@xyflow/react", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@xyflow/react")>()
  return { ...mod, Handle: () => createElement("div", { "data-handle": true }) }
})

import { SpecFields } from "./spec-fields"

const TAB = "t1"
const NODE = "n1"

function seed(edges: { from: string; to: string }[] = []) {
  const model = emptyRunbook("t")
  model.edges = edges.map((e, i) => ({ id: `e${i}`, ...e }))
  useCanvas.setState({ docs: { [TAB]: { model, undo: [], redo: [] } } as never })
}

beforeEach(() => {
  useCanvas.setState({ docs: {} })
})

describe("SpecFields file_path wiring", () => {
  it("the path field is editable while the socket is unwired", () => {
    seed()
    const { container } = render(
      createElement(SpecFields, {
        tabId: TAB, nodeId: NODE, dtype: "structure",
        value: { file_path: "a.pdb" },
      })
    )
    const ta = container.querySelector("textarea")
    expect(ta).not.toBeNull()
    expect(ta!.disabled).toBe(false)
    expect(container.textContent).toContain("File Path")
  })

  it("a wired file_path socket mutes path + pdb_id", () => {
    seed([{ from: "f.file", to: `${NODE}.file_path` }])
    const { container } = render(
      createElement(SpecFields, {
        tabId: TAB, nodeId: NODE, dtype: "structure",
        value: { file_path: "a.pdb", pdb_id: "1CRN" },
      })
    )
    const ta = container.querySelector("textarea")
    expect(ta!.disabled).toBe(true)
    expect(ta!.className).toContain("opacity-50")
    expect(container.textContent).toContain("File Path — wired")
    // pdb_id is the alternative source — ignored while file_path feeds
    const pdb = [...container.querySelectorAll("input")].find(
      (i) => i.placeholder === "1CRN"
    )
    expect(pdb!.disabled).toBe(true)
  })

  it("unlinking restores the field (same mount, live edges)", () => {
    seed([{ from: "f.file", to: `${NODE}.file_path` }])
    const { container } = render(
      createElement(SpecFields, {
        tabId: TAB, nodeId: NODE, dtype: "track",
        value: { file_path: "a.mcool" },
      })
    )
    const ta = container.querySelector("textarea")!
    expect(ta.disabled).toBe(true)
    act(() => seed()) // edge removed → store tick re-enables
    expect(container.querySelector("textarea")!.disabled).toBe(false)
  })

  it("structure entries carry the interaction-role fields", () => {
    seed()
    const m = useCanvas.getState().docs[TAB]!.model
    m.nodes = [{
      id: NODE, ref: "sys:data:structure", kind: "tool", label: "S",
      params: { value: { file_path: "a.pdb" } }, in: [], out: [],
      ui: { x: 0, y: 0 },
    } as never]
    useCanvas.setState({
      docs: { [TAB]: { model: m, undo: [], redo: [] } } as never,
    })
    const { container } = render(
      createElement(SpecFields, {
        tabId: TAB, nodeId: NODE, dtype: "structure",
        value: { file_path: "a.pdb" },
      })
    )
    expect(container.textContent).toContain("Interaction role")
    expect(container.textContent).toContain("Ligand resname")
    expect(container.textContent).toContain("SMILES template")
    // role select writes into the spec value dict
    const roleSel = [...container.querySelectorAll("select")].find(
      (s) => [...s.options].some((o) => o.value === "ligand")
    )!
    fireEvent.change(roleSel, { target: { value: "ligand" } })
    const spec = useCanvas.getState().docs[TAB]!.model.nodes[0].params
      .value as Record<string, unknown>
    expect(spec.role).toBe("ligand")
    expect(spec.file_path).toBe("a.pdb")
  })

  it("edges on other ports don't mute", () => {
    seed([{ from: "f.file", to: `${NODE}.other` }])
    const { container } = render(
      createElement(SpecFields, {
        tabId: TAB, nodeId: NODE, dtype: "structure",
        value: { file_path: "a.pdb" },
      })
    )
    expect(container.querySelector("textarea")!.disabled).toBe(false)
  })
})

describe("SpecFields structure view keys", () => {
  const lastWrite = (apply: ReturnType<typeof vi.fn>) =>
    (apply.mock.calls.at(-1)![1] as { value: Record<string, unknown> }[])[0].value

  it("Look / Assembly / auto extras write into params.value", () => {
    seed()
    const apply = vi.fn()
    useCanvas.setState({ apply } as never)
    const { container } = render(
      createElement(SpecFields, {
        tabId: TAB, nodeId: NODE, dtype: "structure",
        value: { file_path: "a.pdb" },
      })
    )
    const selects = [...container.querySelectorAll("select")]
    const lookSel = selects.find((s) =>
      [...s.options].some((o) => o.value === "studio") &&
      [...s.options].some((o) => o.value === "publication"))!
    fireEvent.change(lookSel, { target: { value: "studio" } })
    expect(lastWrite(apply).look).toBe("studio")

    const asm = [...container.querySelectorAll("input")].find(
      (i) => i.placeholder === "AU")!
    fireEvent.change(asm, { target: { value: "BU1" } })
    fireEvent.blur(asm)
    expect(lastWrite(apply).assembly).toBe("BU1")

    const extras = [...container.querySelectorAll("label")].find(
      (l) => l.textContent?.includes("Auto extras"))!
      .querySelector("input")!
    fireEvent.click(extras)
    expect(lastWrite(apply).auto_preset).toBe(true)
  })

  it("the binding-site fields appear only when enabled", () => {
    seed()
    const apply = vi.fn()
    useCanvas.setState({ apply } as never)
    const { container } = render(
      createElement(SpecFields, {
        tabId: TAB, nodeId: NODE, dtype: "structure",
        value: { file_path: "a.pdb" },
      })
    )
    expect(container.textContent).not.toContain("Pocket surface")
    const toggle = [...container.querySelectorAll("label")].find(
      (l) => l.textContent?.includes("Show binding site"))!
      .querySelector("input")!
    fireEvent.click(toggle)
    expect(lastWrite(apply).sites_on).toBe(true)

    // re-render with the new value — the subfields mount
    const { container: c2 } = render(
      createElement(SpecFields, {
        tabId: TAB, nodeId: NODE, dtype: "structure",
        value: { ...lastWrite(apply), file_path: "a.pdb" },
      })
    )
    expect(c2.textContent).toContain("Pocket surface")
    const types = [...c2.querySelectorAll("input")].find((i) =>
      i.placeholder.includes("hydrogenBond"))!
    fireEvent.change(types, { target: { value: "hydrogenBond, piStacking" } })
    fireEvent.blur(types)
    expect(lastWrite(apply).site_types).toEqual(["hydrogenBond", "piStacking"])
  })
})
