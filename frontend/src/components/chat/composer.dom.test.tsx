/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
/* Composer UI — the armed-context controls (mode/model) render inside
   the composer box, model falls back to a text field when the model
   list is unavailable, and starter prompts send verbatim. */

import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"

const api = vi.hoisted(() => ({
  tree: vi.fn().mockResolvedValue({
    name: "", path: "", type: "dir", children: [],
  }),
}))
vi.mock("@/lib/api", () => ({ api }))

import { ChatInput } from "./chat-input"
import { ChatComposer, type ChatComposerHandle } from "./chat-composer"
import {
  MentionMenu,
  type MentionEntry,
  type MentionMenuHandle,
} from "./mention-menu"
import { createRef } from "react"
import { ModeSelect } from "./mode-select"
import { ModelSelect } from "./model-select"
import { StarterPrompts } from "./starter-prompts"
import { AgentSettings } from "./agent-settings"
import type { AgentFlags } from "@/lib/api"

beforeEach(cleanup)

describe("ChatInput", () => {
  const base = {
    draft: "",
    sending: false,
    onDraft: vi.fn(),
    onSend: vi.fn(),
  }

  it("renders the controls slot below — not inside — the composer box", () => {
    render(<ChatInput {...base} controls={<span data-testid="ctl" />} />)
    const ctl = screen.getByTestId("ctl")
    const box = document.querySelector("[data-chat-composer]")!.parentElement
    expect(ctl).toBeTruthy()
    expect(box).toBeTruthy()
    expect(box!.contains(ctl)).toBe(false)
  })

  it("running turn swaps the send button for stop", () => {
    const onStop = vi.fn()
    render(<ChatInput {...base} running onStop={onStop} />)
    expect(screen.queryByLabelText("send")).toBeNull()
    fireEvent.click(screen.getByLabelText("stop generation"))
    expect(onStop).toHaveBeenCalledOnce()
  })

  it("send button is disabled on empty draft, enabled with text", () => {
    const { rerender } = render(<ChatInput {...base} />)
    expect(
      (screen.getByLabelText("send") as HTMLButtonElement).disabled
    ).toBe(true)
    rerender(<ChatInput {...base} draft="hi" />)
    expect(
      (screen.getByLabelText("send") as HTMLButtonElement).disabled
    ).toBe(false)
  })

  it("sends on Enter with the draft text", () => {
    const onSend = vi.fn()
    render(<ChatInput {...base} draft="run it" onSend={onSend} />)
    fireEvent.keyDown(document.querySelector("[data-chat-composer]")!, {
      key: "Enter",
    })
    expect(onSend).toHaveBeenCalledWith("run it", {})
  })

  it("the + button inserts @ and opens the mention picker", async () => {
    const onDraft = vi.fn()
    render(<ChatInput {...base} draft="look at " onDraft={onDraft} />)
    fireEvent.click(screen.getByLabelText("add mention"))
    expect(onDraft).toHaveBeenCalledWith("look at @")
    await waitFor(() => expect(api.tree).not.toHaveBeenCalled()) // no workspaces
    // tool mentions flatten without any workspace
    await waitFor(() =>
      expect(document.querySelector(".absolute.bottom-full")).toBeTruthy()
    )
  })
})

describe("ChatComposer", () => {
  const renderComposer = (value = "") => {
    const ref = createRef<ChatComposerHandle>()
    const onChange = vi.fn()
    const onTrigger = vi.fn()
    const onSend = vi.fn()
    render(
      <ChatComposer
        ref={ref}
        value={value}
        onChange={onChange}
        onTrigger={onTrigger}
        onSend={onSend}
      />
    )
    return { ref, onChange, onTrigger, onSend }
  }

  const composerEl = () =>
    document.querySelector("[data-chat-composer]") as HTMLElement

  it("renders draft tokens as inline chips, not literal text", async () => {
    renderComposer('see @file("a/x.md#L1-L3") and @node("sys:script:bash") now')
    // node-view portals mount async — both chips land with friendly
    // labels while the surrounding text stays editable
    expect(await screen.findByText("x.md#L1-L3")).toBeTruthy()
    expect(await screen.findByText("sys:script:bash")).toBeTruthy()
    const text = composerEl().textContent ?? ""
    expect(text).toContain("see")
    expect(text).toContain("now")
    expect(text).not.toContain('@file("')
  })

  it("a token with an excerpt arg round-trips: chip label only, excerpt preserved in serialization", async () => {
    const { ref, onChange } = renderComposer(
      'look @notebook("m.nbook#block 7", "resolved one query — aspirin")'
    )
    // chip shows the block id, not the excerpt
    expect(await screen.findByText("m.nbook#block 7")).toBeTruthy()
    expect(composerEl().textContent).not.toContain("resolved one query")
    // …but serialization keeps the excerpt inside the token for the
    // model (onChange only fires on an edit — append a char to flush)
    act(() => ref.current!.insertText("!"))
    expect(onChange).toHaveBeenLastCalledWith(
      'look @notebook("m.nbook#block 7", "resolved one query — aspirin")!'
    )
  })

  it("insertMention serializes back to the wire token", async () => {
    const { ref, onChange } = renderComposer("")
    act(() =>
      ref.current!.insertMention({
        type: "node",
        id: "sys:script:bash",
        label: "Bash",
      })
    )
    expect(onChange).toHaveBeenLastCalledWith(
      '@node("sys:script:bash") '
    )
    // and the chip shows the friendly label
    expect(await screen.findByText("Bash")).toBeTruthy()
  })

  it("typing @ reports a live trigger query", () => {
    const { ref, onTrigger } = renderComposer("")
    act(() => ref.current!.insertText("@cow"))
    expect(onTrigger).toHaveBeenLastCalledWith("cow")
  })

  it("inserting a mention over the trigger clears the query", () => {
    const { ref, onChange, onTrigger } = renderComposer("")
    act(() => ref.current!.insertText("@cow"))
    act(() =>
      ref.current!.insertMention({ type: "file", id: "cow.md" })
    )
    expect(onChange).toHaveBeenLastCalledWith('@file("cow.md") ')
    expect(onTrigger).toHaveBeenLastCalledWith(null)
  })

  it("a completed token at the caret does not retrigger", () => {
    // parse a draft whose caret lands right after a token — the (")
    // charset exclusion keeps the picker closed
    const { onTrigger } = renderComposer('@file("a/x.md")')
    expect(onTrigger).toHaveBeenLastCalledWith(null)
  })

  it("the chip ✕ removes the token from the serialized draft", async () => {
    const { onChange } = renderComposer('see @file("a/x.md") now')
    fireEvent.click(await screen.findByLabelText("remove x.md"))
    expect(onChange).toHaveBeenLastCalledWith("see  now")
    expect(screen.queryByText("x.md")).toBeNull()
  })

  it("consecutive picks accumulate — a later badge never eats an earlier one", () => {
    const { ref, onChange } = renderComposer("")
    act(() => ref.current!.insertText("@"))
    act(() => ref.current!.insertMention({ type: "file", id: "a/x.md" }))
    act(() => ref.current!.insertText(" and "))
    act(() => ref.current!.insertText("@"))
    act(() =>
      ref.current!.insertMention({ type: "node", id: "sys:script:bash" })
    )
    expect(onChange).toHaveBeenLastCalledWith(
      '@file("a/x.md")  and @node("sys:script:bash") '
    )
  })

  it("a pick on a later line keeps the chip on the earlier one", () => {
    const { ref, onChange } = renderComposer('@file("a/x.md")\n@no')
    // caret to the end — sits after @no on line 2, like real typing
    act(() => ref.current!.focus())
    act(() =>
      ref.current!.insertMention({ type: "node", id: "sys:script:bash" })
    )
    expect(onChange).toHaveBeenLastCalledWith(
      '@file("a/x.md")\n@node("sys:script:bash") '
    )
  })
})

describe("MentionMenu", () => {
  const entries: MentionEntry[] = [
    { cat: "file", type: "file", id: "a/x.csv", label: "x.csv", hint: "a/x.csv" },
    { cat: "file", type: "file", id: "b/y.txt", label: "y.txt" },
    { cat: "notebook", type: "notebook", id: "n.nbk", label: "n.nbk" },
    { cat: "tool", type: "tool", id: "db_query", label: "db_query" },
    { cat: "database", type: "database", id: "memory", label: "memory" },
    { cat: "node", type: "node", id: "ngl", label: "NGL", hint: "3d" },
  ]

  const renderMenu = (onPick = vi.fn(), query = "") => {
    const ref = createRef<MentionMenuHandle>()
    render(
      <MentionMenu ref={ref} entries={entries} query={query} onPick={onPick} />
    )
    return { ref, onPick }
  }

  // each keystroke in act() — real keypresses re-render between events,
  // and the imperative handle is rebuilt per render
  const key = (ref: React.RefObject<MentionMenuHandle | null>, k: string) => {
    let consumed = false
    act(() => {
      consumed = ref.current!.key({
        key: k,
        shiftKey: false,
        preventDefault: () => {},
      } as React.KeyboardEvent<HTMLTextAreaElement>)
    })
    return consumed
  }

  it("shows categories with counts and the All view by default", () => {
    renderMenu()
    expect(screen.getByText("Files")).toBeTruthy()
    expect(screen.getByText("Notebooks")).toBeTruthy()
    expect(screen.getByText("Databases")).toBeTruthy()
    // all six entries land in the union view
    expect(screen.getByText("db_query")).toBeTruthy()
    expect(screen.getByText("NGL")).toBeTruthy()
  })

  it("empty categories are hidden", () => {
    renderMenu()
    expect(screen.queryByText("Runs")).toBeNull()
    expect(screen.queryByText("Chats")).toBeNull()
  })

  it("clicking a category narrows the right pane", () => {
    renderMenu()
    fireEvent.mouseDown(screen.getByText("Files"))
    expect(screen.getByText("x.csv")).toBeTruthy()
    expect(screen.queryByText("db_query")).toBeNull()
  })

  it("Tab cycles categories, Enter picks the selected item", () => {
    const { ref, onPick } = renderMenu()
    // All → Files → Skills… — Tab lands on the next present category
    expect(key(ref, "Tab")).toBe(true)
    expect(key(ref, "Enter")).toBe(true)
    expect(onPick).toHaveBeenCalledWith(
      expect.objectContaining({ id: "a/x.csv" })
    )
  })

  it("arrow keys move the selection inside the right pane", () => {
    const { ref, onPick } = renderMenu()
    expect(key(ref, "ArrowDown")).toBe(true)
    expect(key(ref, "Enter")).toBe(true)
    expect(onPick).toHaveBeenCalledWith(
      expect.objectContaining({ id: "b/y.txt" })
    )
  })

  it("←→ hops between the two panes; ↑↓ drives whichever is focused", () => {
    const { ref, onPick } = renderMenu()
    expect(key(ref, "ArrowLeft")).toBe(true) // items → categories
    expect(key(ref, "ArrowDown")).toBe(true) // All → Files
    expect(key(ref, "ArrowRight")).toBe(true) // categories → items
    expect(key(ref, "Enter")).toBe(true)
    expect(onPick).toHaveBeenCalledWith(
      expect.objectContaining({ cat: "file", id: "a/x.csv" })
    )
  })

  it("at the leftmost pane ← falls through so the caret can move", () => {
    const { ref } = renderMenu()
    expect(key(ref, "ArrowLeft")).toBe(true)
    expect(key(ref, "ArrowLeft")).toBe(false)
  })

  it("a query that empties the selected category stays scoped", () => {
    renderMenu(vi.fn(), "db_qu")
    // select Files — the query matches only the tool, so the right
    // pane shows its empty state instead of jumping to All
    fireEvent.mouseDown(screen.getByText("Files"))
    expect(screen.queryByText("db_query")).toBeNull()
    expect(screen.getByText(/no matches/)).toBeTruthy()
    // selecting All is the opt-in way to search every category
    fireEvent.mouseDown(screen.getByText("All"))
    expect(screen.getByText("db_query")).toBeTruthy()
  })

  it("unrelated keys are not consumed", () => {
    const { ref } = renderMenu()
    expect(key(ref, "a")).toBe(false)
    expect(key(ref, "Home")).toBe(false)
  })
})

describe("ModeSelect", () => {
  it("shows the armed mode in the trigger", () => {
    render(<ModeSelect mode="adept" onMode={() => {}} />)
    expect(
      screen.getByRole("combobox", { name: "permission mode" }).textContent
    ).toContain("adept")
  })
})

describe("ModelSelect", () => {
  it("shows a disabled 'no model found' select when the list is empty", () => {
    render(<ModelSelect model={null} models={[]} onModel={() => {}} />)
    const el = screen.getByRole("combobox", { name: "model" })
    expect((el as HTMLButtonElement).disabled).toBe(true)
    expect(el.textContent).toContain("no model found")
  })

  it("empty list with an armed model still shows the armed model", () => {
    render(<ModelSelect model="llama3" models={[]} onModel={() => {}} />)
    const el = screen.getByRole("combobox", { name: "model" })
    expect(el.textContent).toContain("llama3")
    expect((el as HTMLButtonElement).disabled).toBe(false)
  })

  it("renders a select when models are known, current value visible", () => {
    render(
      <ModelSelect
        model="qwen3"
        models={[{ name: "llama3" }, { name: "qwen3" }]}
        onModel={() => {}}
      />
    )
    expect(
      screen.getByRole("combobox", { name: "model" }).textContent
    ).toContain("qwen3")
  })

  it("a model missing from the list still displays", () => {
    render(
      <ModelSelect
        model="old-tag"
        models={[{ name: "llama3" }]}
        onModel={() => {}}
      />
    )
    expect(
      screen.getByRole("combobox", { name: "model" }).textContent
    ).toContain("old-tag")
  })

  async function openModelMenu() {
    const trigger = screen.getByRole("combobox", { name: "model" })
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false })
    fireEvent.click(trigger)
    return waitFor(() => screen.getByRole("listbox"), { timeout: 1500 })
  }

  it("marks free models green and shows paid models without the mark", async () => {
    render(
      <ModelSelect
        model="zai:glm-4.7-flash"
        models={[
          { name: "lfm2.5-thinking:latest", provider: "ollama", free: true, supports_tools: true, supports_vision: true },
          { name: "zai:glm-4.7-flash", provider: "zai", context_length: 131072, free: true, supports_tools: true },
          { name: "qwen-no-tools:3b", provider: "ollama", free: true, supports_tools: false, supports_vision: false },
          { name: "zai:glm-4.6", provider: "zai", context_length: 200000, pricing: { input_per_million: 1.2, output_per_million: 4.4, currency: "USD", version: 1 } },
          { name: "bedrock/deepseek.v3.2", provider: "gateway", family: "bedrock", context_length: 0, free: false, supports_tools: true },
        ]}
        onModel={() => {}}
      />
    )
    await openModelMenu()
    const flash = screen.getByText("zai:glm-4.7-flash", {
      selector: "[role='option'] *",
    })
    const flashItem = flash.closest("[role='option']")!
    expect(flashItem.textContent).toContain("free")
    expect(flashItem.textContent).toContain("128k ctx")
    expect(flashItem.querySelector(".text-emerald-500")).toBeTruthy()
    const paid = screen.getByText("zai:glm-4.6", {
      selector: "[role='option'] *",
    })
    expect(paid.closest("[role='option']")!.textContent).not.toContain("free")
    // per-model pricing is never shown in the picker (product decision)
    expect(paid.closest("[role='option']")!.textContent).not.toContain("per M")
    expect(document.body.textContent).not.toContain("$1.20")
    expect(document.body.textContent).toContain("bedrock")
    // capability words are never shown either (product decision) —
    // no row carries "tools"/"vision"/"no tools" whatever the probe said
    const local = screen.getByText("lfm2.5-thinking:latest", {
      selector: "[role='option'] *",
    }).closest("[role='option']")!
    expect(local.textContent).not.toContain("tools")
    expect(local.textContent).not.toContain("vision")
    expect(flashItem.textContent).not.toContain("tools")
    expect(flashItem.textContent).not.toContain("vision")
    const bare = screen.getByText("qwen-no-tools:3b", {
      selector: "[role='option'] *",
    }).closest("[role='option']")!
    expect(bare.querySelector(".text-red-500")).toBeNull()
    expect(bare.textContent).not.toContain("no tools")
    expect(document.body.textContent).not.toContain("no vision")
  })

  it("free plan: hosted + metered rows render locked with an upgrade link", async () => {
    render(
      <ModelSelect
        model="qwen3"
        models={[
          { name: "qwen3", provider: "ollama", free: true },
          { name: "local-tag" },
          { name: "gateway:glm-5.3-flash", provider: "gateway", free: false },
          { name: "zai:glm-4.7-flash", provider: "zai", free: true },
          { name: "zai:glm-4.6", provider: "zai", free: false },
        ]}
        hosted={[{ name: "glm-5.3-flash", provider: "sorcery", context_length: 131072 }]}
        freePlan
        upgradeUrl="https://labs.test/pricing"
        onModel={() => {}}
      />
    )
    await openModelMenu()
    // free rows stay selectable options — and so does an unflagged
    // row (the offline ollama fallback emits bare names)
    expect(
      screen.getByText("qwen3", { selector: "[role='option'] *" })
    ).toBeTruthy()
    expect(
      screen.getByText("local-tag", { selector: "[role='option'] *" })
    ).toBeTruthy()
    expect(
      screen.getByText("zai:glm-4.7-flash", { selector: "[role='option'] *" })
    ).toBeTruthy()
    // metered + hosted rows render as locked links, deduped by bare
    // name — gateway:glm-5.3-flash and hosted glm-5.3-flash are ONE row
    expect(screen.queryByText("gateway:glm-5.3-flash")).toBeNull()
    const gwRow = screen.getByText("glm-5.3-flash").closest("a")!
    expect(gwRow.getAttribute("href")).toBe("https://labs.test/pricing")
    expect(gwRow.textContent).toContain("pro")
    const zaiRow = screen.getByText("glm-4.6").closest("a")!
    expect(zaiRow.getAttribute("href")).toBe("https://labs.test/pricing")
    const upgrade = screen.getByText(/upgrade to Pro/)
    expect(upgrade.closest("a")!.getAttribute("href")).toBe(
      "https://labs.test/pricing"
    )
  })

  it("free plan: a metered ARMED model is not kept active — locked row, no usable option", async () => {
    render(
      <ModelSelect
        model="gateway:deepseek-v4.1-flash"
        models={[
          { name: "gateway:deepseek-v4.1-flash", provider: "gateway", free: false },
          { name: "qwen3", provider: "ollama", free: true },
        ]}
        freePlan
        upgradeUrl="https://labs.test/pricing"
        onModel={() => {}}
      />
    )
    await openModelMenu()
    // the free row stays a normal option…
    expect(
      screen.getByText("qwen3", { selector: "[role='option'] *" })
    ).toBeTruthy()
    // …but the armed metered row is NOT selectable — it renders only as
    // a locked upsell link, never as an option with a checkmark
    expect(
      screen.queryByText("gateway:deepseek-v4.1-flash", {
        selector: "[role='option'] *",
      })
    ).toBeNull()
    const locked = screen
      .getByText("deepseek-v4.1-flash")
      .closest("a")!
    expect(locked.getAttribute("href")).toBe("https://labs.test/pricing")
  })

  it("free plan with no local models: trigger opens to the locked rows", async () => {
    render(
      <ModelSelect
        model={null}
        models={[]}
        hosted={[{ name: "deepseek-v4.1-flash", provider: "sorcery" }]}
        freePlan
        upgradeUrl="https://labs.test/pricing"
        onModel={() => {}}
      />
    )
    const el = screen.getByRole("combobox", { name: "model" })
    expect((el as HTMLButtonElement).disabled).toBe(false)
    expect(el.textContent).toContain("no model — upgrade")
    await openModelMenu()
    expect(screen.getByText("deepseek-v4.1-flash")).toBeTruthy()
    expect(
      screen.getByText(/upgrade to Pro/).closest("a")!.getAttribute("href")
    ).toBe("https://labs.test/pricing")
  })

  it("paid plan: metered rows are normal options, no upgrade link", async () => {
    render(
      <ModelSelect
        model="qwen3"
        models={[
          { name: "qwen3" },
          { name: "zai:glm-4.6", provider: "zai", free: false },
        ]}
        freePlan={false}
        onModel={() => {}}
      />
    )
    await openModelMenu()
    expect(
      screen.getByText("zai:glm-4.6", { selector: "[role='option'] *" })
    ).toBeTruthy()
    expect(screen.queryByText(/upgrade to Pro/)).toBeNull()
  })
})

describe("AgentSettings", () => {
  const flags: AgentFlags = {
    permission_mode: "adept",
    db_queries_enabled: true,
    compaction_enabled: true,
    memory_enabled: true,
  }

  it("opens a dialog with toggles", async () => {
    render(<AgentSettings flags={flags} onPatch={() => {}} />)
    fireEvent.click(screen.getByLabelText("agent settings"))
    expect(screen.getByText("Agent settings")).toBeTruthy()
    expect(screen.getByText("Memory")).toBeTruthy()
    expect(screen.getByText("Bio providers")).toBeTruthy()
  })

  it("absent optional flags read as enabled, not off", () => {
    render(<AgentSettings flags={flags} onPatch={() => {}} />)
    fireEvent.click(screen.getByLabelText("agent settings"))
    const webSwitch = document.getElementById(
      "flag-web_enabled"
    ) as HTMLButtonElement
    expect(webSwitch.getAttribute("data-state")).toBe("checked")
  })

  it("flipping a switch patches the flag", async () => {
    const onPatch = vi.fn()
    render(<AgentSettings flags={flags} onPatch={onPatch} />)
    fireEvent.click(screen.getByLabelText("agent settings"))
    fireEvent.click(document.getElementById("flag-memory_enabled")!)
    await waitFor(() =>
      expect(onPatch).toHaveBeenCalledWith({ memory_enabled: false })
    )
  })

})

describe("StarterPrompts", () => {
  it("each card sends its prompt text verbatim", () => {
    const onPick = vi.fn()
    render(<StarterPrompts onPick={onPick} />)
    fireEvent.click(screen.getByText("Explain this pipeline end to end"))
    expect(onPick).toHaveBeenCalledWith("Explain this pipeline end to end")
  })
})
