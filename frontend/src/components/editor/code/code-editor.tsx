/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* CodeEditor — one Monaco instance, one model per open tab.
 *
 * Model uri is sorcery://{ws}/{path} so .runbook picks up its JSON
 * schema and every file gets extension-based language + intellisense.
 * View state (cursor/scroll/folds) is saved per tab and restored on
 * switch — cheap VS Code behavior people notice when it's missing.
 */

import { useEffect, useRef } from "react"
import { FileWarning } from "lucide-react"
import { CodeToolbar } from "./code-toolbar"
import { registerEditorActions } from "@/lib/editor-bridge"
import { registerEditorReveal } from "@/lib/studio"
import type { EditorKind } from "@/lib/editor-kind"
import { monaco, languageFor, defineSorceryTheme, sorceryThemeName } from "@/lib/monaco-setup"
import { useWorkbench } from "@/lib/workbench"
import { usePanes, type PaneTab } from "@/stores/panes"
import { useChat } from "@/stores/chat"
import { useUi } from "@/stores/ui"
import { requestChatFocus } from "@/lib/chat-focus"
import { tokenFor } from "@/lib/mentions"
import { codeFontSpec, useCodeFont, useResolvedMode } from "@/lib/appearance"

const models = new Map<string, monaco.editor.ITextModel>()
const viewStates = new Map<string, monaco.editor.ICodeEditorViewState | null>()
const savedVersions = new Map<string, number>()

async function saveModel(tabId: string, force = false) {
  const model = models.get(tabId)
  if (!model) return
  const wb = useWorkbench.getState()
  if (force) await wb.forceSaveFile(tabId, model.getValue())
  else await wb.saveFile(tabId, model.getValue())
  savedVersions.set(tabId, model.getAlternativeVersionId())
}

function ensureModel(tab: PaneTab, content: string) {
  let model = models.get(tab.id)
  if (!model || model.isDisposed()) {
    // encode every segment — a '#' or '?' in a path would otherwise be
    // parsed as fragment/query and '.', '..' get normalized away; either
    // can collapse two distinct files onto one uri
    const uri = monaco.Uri.parse(
      `sorcery:///${encodeURIComponent(tab.ws ?? "")}/${(tab.path ?? "")
        .split("/")
        .map(encodeURIComponent)
        .join("/")}`
    )
    // Monaco's model service outlives our module map (HMR re-eval resets
    // the map while monaco keeps its models; a normalized-uri collision
    // can also leave a live model our map forgot). Reuse by uri first —
    // createModel on a live uri throws "Cannot add model because it
    // already exists" and kills the editor.
    model =
      monaco.editor.getModel(uri) ??
      monaco.editor.createModel(content, languageFor(tab.path ?? ""), uri)
    models.set(tab.id, model)
    savedVersions.set(tab.id, model.getAlternativeVersionId())
  }
  return model
}

export function CodeEditor({
  tab,
  kind = "code",
}: {
  tab: PaneTab
  /** editor kind this instance saves under — embedded text views (the
   * table editor's raw mode, svg source) register under the file's real
   * kind so saveTab() still finds them */
  kind?: EditorKind
}) {
  const host = useRef<HTMLDivElement>(null)
  const editor = useRef<monaco.editor.IStandaloneCodeEditor | null>(null)
  const buffer = useWorkbench((s) => s.buffers[tab.id])
  // mirrored edits from other windows land in backups — subscribing makes
  // the buffer effect below re-run and paint them into the model
  const backup = useWorkbench((s) => s.backups[tab.id])
  const mode = useResolvedMode()
  const codeFont = useCodeFont()

  // editor lifecycle
  useEffect(() => {
    if (!host.current) return
    const e = monaco.editor.create(host.current, {
      automaticLayout: true,
      minimap: { enabled: true, maxColumn: 100 },
      ...codeFontSpec(),
      tabSize: 4,
      insertSpaces: true,
      renderWhitespace: "selection",
      smoothScrolling: true,
      scrollbar: { verticalScrollbarSize: 8, horizontalScrollbarSize: 8 },
      cursorBlinking: "smooth",
      padding: { top: 8 },
      scrollBeyondLastLine: false,
      stickyScroll: { enabled: true },
      guides: { bracketPairs: true, indentation: true },
      suggest: { preview: true },
      quickSuggestions: { other: true, comments: false, strings: true },
    })
    e.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
      const id = currentTabId(e) // this pane's model — each pane hosts one editor
      if (id) void saveModel(id)
    })
    // Cmd/Ctrl+L: reference this file (or the selection) in the AI chat —
    // arms a context badge, same gesture as the notebook's add-to-chat
    e.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyL, () => {
      const id = currentTabId(e)
      const model = e.getModel()
      if (!id || !model) return
      // resolve the live tab — the mount closure's `tab` goes stale on
      // active-tab switches, the model map doesn't
      const t = Object.values(usePanes.getState().panes)
        .flatMap((p) => p.tabs)
        .find((x) => x.id === id)
      const path = t?.path ?? ""
      const sel = e.getSelection()
      const hasSel = sel != null && !sel.isEmpty()
      // the mention lands in the draft as a token — @file("x.md") or
      // @file("x.md#L12-L40") for a selection — readable by the model
      const tokenId = hasSel
        ? `${path}#L${sel.startLineNumber}${
            sel.endLineNumber !== sel.startLineNumber
              ? `-L${sel.endLineNumber}`
              : ""
          }`
        : path
      const chat = useChat.getState()
      void (async () => {
        try {
          const cid = chat.active ?? (await chat.newChat())
          useChat.getState().appendDraftToken(
            cid,
            tokenFor("file", tokenId)
          )
        } catch {
          /* agent backend down — the tray still opens */
        }
        useUi.getState().openItem("chat")
        requestChatFocus()
      })()
    })
    const unregister = registerEditorActions(kind, {
      save: (id) => saveModel(id),
      forceSave: (id) => saveModel(id, true),
    })
    editor.current = e
    return () => {
      unregister()
      e.dispose()
      editor.current = null
    }
  }, [])

  // font follows Appearance settings live — no remount needed
  useEffect(() => {
    const ed = editor.current
    // `ed` is any-typed; in tests monaco is mocked without updateOptions
    if (typeof ed?.updateOptions === "function") ed.updateOptions(codeFont)
  }, [codeFont])

  // theme follows the app theme (auto accent uses neutral vars — monaco
  // reads the same CSS variables so it can't drift)
  useEffect(() => {
    try {
      defineSorceryTheme(mode === "dark")
      monaco.editor.setTheme(sorceryThemeName(mode === "dark"))
    } catch {
      // a theme-color hiccup must never crash the editor — stock theme
      monaco.editor.setTheme(mode === "dark" ? "vs-dark" : "vs")
    }
  }, [mode])

  // active-tab switching: stash view state, set model, restore state
  useEffect(() => {
    const e = editor.current
    if (!e || !buffer) return
    const model = ensureModel(tab, buffer.content)
    if (e.getModel() !== model) {
      viewStates.set(currentTabId(e), e.saveViewState())
      e.setModel(model)
      e.restoreViewState(viewStates.get(tab.id) ?? null)
      e.focus()
    }
    // hot-exit restore + cross-window mirror: the backup is live text —
    // disk baseline underneath, remote/local edits on top → dirty
    // tracking (altVersion vs baseline) stays correct
    if (backup !== undefined && model.getValue() !== backup) {
      model.setValue(backup)
    }
    // external reload: buffer changed under a clean model → apply it
    if (!tab.dirty && backup === undefined && model.getValue() !== buffer.content) {
      const pos = e.getPosition()
      model.setValue(buffer.content)
      savedVersions.set(tab.id, model.getAlternativeVersionId())
      if (pos) e.setPosition(pos)
    }
    const sub = model.onDidChangeContent((e) => {
      // isFlush = programmatic setValue (remote mirror, disk reload,
      // backup restore) — NOT a user edit. Routing it through noteEdit
      // would re-broadcast onto the sync channel, and with a shared
      // model across split panes / two windows the echoes ping-pong
      // forever (the "Maximum update depth exceeded" loop).
      if (e.isFlush) return
      // noteEdit drives dirty flag + hot-exit backup in one pass
      useWorkbench.getState().noteEdit(tab.id, model.getValue())
    })
    return () => sub.dispose()
    // backup is live text — remote-window edits rerender through it
  }, [tab.id, tab.dirty, buffer?.content, backup])

  // studio_control(reveal "editor", {line}) — "look at line 42" lands
  // here: scroll + select the line. Registered per tab id while THIS
  // editor hosts it; an unmounted tab reports target_unmounted.
  useEffect(() => {
    return registerEditorReveal(tab.id, (line) => {
      const e = editor.current
      if (!e || currentTabId(e) !== tab.id) return
      const model = e.getModel()
      const max = model?.getLineCount() ?? line
      const ln = Math.min(Math.max(1, line), max)
      e.revealLineInCenter(ln)
      e.setPosition({ lineNumber: ln, column: 1 })
      if (model)
        e.setSelection(
          new monaco.Selection(ln, 1, ln, model.getLineMaxColumn(ln))
        )
      e.focus()
    })
  }, [tab.id])

  // prune models for closed tabs
  useEffect(() => {
    const unsub = usePanes.subscribe((s) => {
      const alive = new Set(Object.values(s.panes).flatMap((p) => p.tabs.map((t) => t.id)))
      for (const [id, m] of models) {
        if (!alive.has(id)) {
          models.delete(id)
          viewStates.delete(id)
          savedVersions.delete(id)
          // two tab ids can share a model (uri reuse above) — only
          // dispose once no entry references it
          if (![...models.values()].includes(m)) m.dispose()
        }
      }
    })
    return unsub
  }, [])

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* script files get the action strip — it renders null for
          plain text/data so nothing shifts on non-code tabs */}
      <CodeToolbar tab={tab} />
      {tab.deleted && (
        <div className="flex items-center gap-2 border-b border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-xs text-amber-600 dark:text-amber-400">
          <FileWarning className="h-3.5 w-3.5" />
          Deleted on disk — saving will recreate this file.
        </div>
      )}
      <div ref={host} className="min-h-0 flex-1" />
    </div>
  )
}

function currentTabId(e: monaco.editor.IStandaloneCodeEditor): string {
  for (const [id, m] of models) if (e.getModel() === m) return id
  return ""
}
