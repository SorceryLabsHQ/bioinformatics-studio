/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import React, { useCallback, useEffect, useRef, useState } from "react"
import { useEditor, useEditorState, EditorContent, Editor } from "@tiptap/react"
import { BubbleMenu } from "@tiptap/react/menus"
import StarterKit from "@tiptap/starter-kit"
import {
  Bold, CalendarPlus, Check, ChevronDown, ClipboardPaste, Code, Copy, FileDown,
  Heading2, Heading3, Italic, Link2, List, ListOrdered, Loader2, Pin, PinOff, Quote, Save, Scissors, Sparkles, Strikethrough,
  TextSelect, Unlink, X, ZoomIn, ZoomOut,
} from "lucide-react"
import { nbkCtx, relativize } from "./api"
import { nbkExtensions } from "./extensions"
import { exportNotebookHtml } from "./exportHtml"
import { exportNotebookMd } from "./exportMd"
import { registerNotebookSerializer } from "./bridge"
import { saveTab } from "@/lib/editor-bridge"
import { registerOpenNotebook, unregisterOpenNotebook } from "./sendToNotebook"
import { useWorkbench } from "@/lib/workbench"
import { useChat } from "@/stores/chat"
import { requestChatFocus } from "@/lib/chat-focus"
import { tokenFor } from "@/lib/mentions"
import { useUi } from "@/stores/ui"
import type { PaneTab } from "@/stores/panes"
import { Button } from "@/components/ui/button"

import { cn } from "@/lib/utils"
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator,
  ContextMenuSub, ContextMenuSubContent, ContextMenuSubTrigger, ContextMenuTrigger,
} from "@/components/ui/context-menu"
import "./notebook.css"

const NBK_FORMAT = "sorcery-studio/notebook"

interface TocItem {
  pos: number
  level: number
  text: string
}

/** All headings in document order — drives the "On this page" aside. */
function collectHeadings(ed: Editor): TocItem[] {
  const items: TocItem[] = []
  ed.state.doc.descendants((node, pos) => {
    if (node.type.name === "heading") {
      items.push({ pos, level: node.attrs.level, text: node.textContent })
      return false
    }
    return true
  })
  return items
}

/** Small toggle button for the selection bubble menu — shows active state. */
function FmtBtn({ editor, name, attrs, title, children }: {
  editor: Editor | null; name: string; attrs?: Record<string, any>
  title: string; children: React.ReactNode
}) {
  const active = editor?.isActive(name, attrs) ?? false
  const run = () => {
    if (!editor) return
    const c = editor.chain().focus()
    if (name === "bold") c.toggleBold().run()
    else if (name === "italic") c.toggleItalic().run()
    else if (name === "strike") c.toggleStrike().run()
    else if (name === "code") c.toggleCode().run()
    else if (name === "heading") c.toggleHeading(attrs as any).run()
    else if (name === "bulletList") c.toggleBulletList().run()
    else if (name === "orderedList") c.toggleOrderedList().run()
    else if (name === "blockquote") c.toggleBlockquote().run()
  }
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      className={`h-6 w-6 ${active ? "bg-accent text-accent-foreground" : "text-muted-foreground"}`}
      title={title}
      onMouseDown={(e) => e.preventDefault()}
      onClick={run}
    >
      {children}
    </Button>
  )
}

/** TipTap doc from raw .nbk file content (envelope or bare doc). */
function parseNbkDoc(raw: string): any {
  try {
    const env = JSON.parse(raw || "{}")
    return env?.doc || (env?.type === "doc" ? env : null)
  } catch {
    return null
  }
}

function defaultDoc(filePath: string) {
  const title = (filePath.split("/").pop() || "Notebook").replace(/\.(nbk|nbook)$/i, "")
  return {
    type: "doc",
    content: [
      { type: "heading", attrs: { level: 1 }, content: [{ type: "text", text: title }] },
      {
        type: "paragraph",
        content: [
          { type: "text", text: "Type " },
          { type: "text", marks: [{ type: "code" }], text: "/" },
          { type: "text", text: " for blocks (table, structure, SQL query, image, datasheet) or " },
          { type: "text", marks: [{ type: "code" }], text: "@" },
          { type: "text", text: " to link a workspace file." },
        ],
      },
    ],
  }
}

/** One editor instance per tab. Without the key, React reuses the same
 *  instance when the active tab switches between two notebooks: the
 *  TipTap doc stays the previous notebook's while filePath/tab.id move
 *  to the new one, so the next save writes notebook A's content into
 *  notebook B's file. */
export default function NotebookEditor({ tab }: { tab: PaneTab }) {
  return <NotebookEditorInner key={tab.id} tab={tab} />
}

function NotebookEditorInner({ tab }: { tab: PaneTab }) {
  const filePath = tab.path || ""
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [toc, setToc] = useState<TocItem[]>([])
  // Pinned heading text for this file — reopening scrolls straight to it.
  const [pinned, setPinned] = useState<string | null>(() => {
    try { return localStorage.getItem(`nbkTocPin:${filePath}`) } catch { return null }
  })
  const buffer = useWorkbench((s) => s.buffers[tab.id])
  const backup = useWorkbench((s) => s.backups[tab.id])
  const dirty = tab.dirty === true || backup !== undefined
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const editorRef = useRef<Editor | null>(null)
  // last doc JSON the editor produced — used to spot external buffer updates
  const docJsonRef = useRef("")
  // serialize() must be deterministic for an unchanged doc: the envelope's
  // `updated` only bumps when the doc JSON itself changes, so a post-save
  // noteEdit produces byte-identical text and won't re-dirty the tab
  const updatedRef = useRef("")

  // Context for relative-path resolution inside blocks. nbkCtx is a
  // module global, so with several notebooks mounted (split panes) it is
  // re-bound to this one whenever the user interacts with it.
  const bindCtx = () => {
    nbkCtx.ws = tab.ws || ""
    nbkCtx.baseDir = filePath.substring(0, filePath.lastIndexOf("/")) || ""
  }
  bindCtx()

  const serialize = useCallback(() => {
    const ed = editorRef.current
    if (!ed) return ""
    const docJson = JSON.stringify(ed.getJSON())
    if (docJson !== docJsonRef.current || !updatedRef.current) {
      docJsonRef.current = docJson
      updatedRef.current = new Date().toISOString()
    }
    return JSON.stringify(
      {
        format: NBK_FORMAT,
        version: 1,
        title: filePath.split("/").pop(),
        updated: updatedRef.current,
        doc: JSON.parse(docJson),
      },
      null,
      2
    )
  }, [filePath])

  const save = useCallback(async () => {
    const content = serialize()
    if (!content) return
    setSaving(true)
    try {
      await useWorkbench.getState().saveFile(tab.id, content)
    } catch (e) {
      console.error("[NotebookEditor] save failed:", e)
    } finally {
      setSaving(false)
    }
  }, [serialize, tab.id])

  const refreshToc = useCallback(() => {
    const ed = editorRef.current
    if (ed) setToc(collectHeadings(ed))
  }, [])

  const scrollToHeading = useCallback((pos: number) => {
    const ed = editorRef.current
    const dom = ed?.view.nodeDOM(pos) as HTMLElement | null
    dom?.scrollIntoView({ behavior: "smooth", block: "start" })
  }, [])

  const togglePin = useCallback((text: string) => {
    setPinned((prev) => {
      const next = prev === text ? null : text
      try {
        const key = `nbkTocPin:${filePath}`
        if (next) localStorage.setItem(key, next)
        else localStorage.removeItem(key)
      } catch {}
      return next
    })
  }, [filePath])

  const editor = useEditor({
    extensions: [
      // StarterKit bundles the link mark; default typed URLs to https
      StarterKit.configure({ link: { defaultProtocol: "https" } }),
      ...nbkExtensions(),
    ],
    immediatelyRender: false,
    editorProps: {
      attributes: { class: "nbk-prose" },
      /* drop images (OS files or workspace explorer drags) — insert an
       * nbkImage block at the drop point */
      handleDrop: (view, event, _slice, moved) => {
        if (moved) return false
        const d = event.dataTransfer
        if (!d) return false
        const pos = view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos
          ?? view.state.selection.from
        const wsFile = d.getData("application/x-sorcery-file")
        if (wsFile) {
          try {
            const { path } = JSON.parse(wsFile)
            if (!/\.(png|jpe?g|gif|webp|svg|avif)$/i.test(path)) return false
            event.preventDefault()
            /* nbkImage src is a notebook-relative path (the view's
             * resolveSrc joins it to the nbk's dir and downloads the
             * file) — NOT an /api/files URL; relativize maps the
             * workspace-root drag path into that form */
            view.dispatch(view.state.tr.insert(pos,
              view.state.schema.nodes.nbkImage.create({ src: relativize(path) })))
            return true
          } catch { return false }
        }
        const file = [...d.files].find((f) => f.type.startsWith("image/"))
        if (!file) return false
        event.preventDefault()
        const r = new FileReader()
        r.onload = () => view.dispatch(view.state.tr.insert(pos,
          view.state.schema.nodes.nbkImage.create({ src: String(r.result) })))
        r.readAsDataURL(file)
        return true
      },
      handlePaste: (view, event) => {
        const file = [...(event.clipboardData?.files ?? [])]
          .find((f) => f.type.startsWith("image/"))
        if (!file) return false
        const r = new FileReader()
        r.onload = () => view.dispatch(view.state.tr.insert(
          view.state.selection.from,
          view.state.schema.nodes.nbkImage.create({ src: String(r.result) })))
        r.readAsDataURL(file)
        return true
      },
    },
    onUpdate: () => {
      refreshToc()
      // noteEdit marks the tab dirty + records the hot-exit backup;
      // debounced so a burst of keystrokes serializes once
      if (saveTimer.current) clearTimeout(saveTimer.current)
      saveTimer.current = setTimeout(() => {
        const content = serialize()
        if (content) useWorkbench.getState().noteEdit(tab.id, content)
      }, 400)
    },
  })
  editorRef.current = editor

  // Save bridge — Ctrl+S / close guard / palette serialize the live doc.
  useEffect(() => {
    if (!editor) return
    return registerNotebookSerializer(tab.id, serialize)
  }, [editor, tab.id, serialize])

  // Register so external features (flow canvas "send output") can insert
  // blocks through the editor instead of writing the file behind its back.
  useEffect(() => {
    if (!editor || !tab.ws) return
    registerOpenNotebook(tab.ws, filePath, editor)
    return () => unregisterOpenNotebook(tab.ws!, filePath, editor)
  }, [editor, tab.ws, filePath])

  // Load from the workbench buffer once it exists
  useEffect(() => {
    if (!editor || !buffer) return
    let cancelled = false
    const doc = parseNbkDoc(buffer.content) || defaultDoc(filePath)
    editor.commands.setContent(doc, { emitUpdate: false })
    docJsonRef.current = JSON.stringify(doc)
    if (cancelled) return
    const items = collectHeadings(editor)
    setToc(items)
    // Reopen at the pinned heading, if one was pinned for this file
    const target = pinned ? items.find((i) => i.text === pinned) : undefined
    if (target) setTimeout(() => scrollToHeading(target.pos), 250)
    setLoading(false)
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor, buffer === undefined])

  // External reload: the file changed on disk while the tab is clean —
  // paint the new doc in. Dirty tabs keep their edits (conflict banner
  // handles the etag side).
  useEffect(() => {
    if (!editor || loading || !buffer) return
    if (dirty) return
    const incoming = parseNbkDoc(buffer.content)
    if (!incoming || JSON.stringify(incoming) === docJsonRef.current) return
    editor.commands.setContent(incoming, { emitUpdate: false })
    docJsonRef.current = JSON.stringify(editor.getJSON())
    refreshToc()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [buffer?.content, dirty, editor, loading])

  useEffect(() => () => {
    // flush a pending noteEdit — the debounced timer dies with the
    // component, and the buffer fallback in bridge.saveNbk should never
    // be 400ms stale
    if (saveTimer.current) {
      clearTimeout(saveTimer.current)
      const content = serialize()
      if (content) useWorkbench.getState().noteEdit(tab.id, content)
    }
  }, [serialize, tab.id])

  const insertEntry = () => {
    const stamp = new Date().toLocaleString("en-US", {
      year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
    })
    editor
      ?.chain()
      .focus()
      .insertContent([
        { type: "horizontalRule" },
        { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: `Entry — ${stamp}` }] },
        { type: "paragraph" },
      ])
      .run()
  }

  const openLinkEditor = () => {
    if (!editor) return
    setLinkUrl(editor.getAttributes("link").href || "")
    setLinkOpen(true)
  }

  const applyLink = (e: React.FormEvent) => {
    e.preventDefault()
    if (!editor) return
    const url = linkUrl.trim()
    const chain = editor.chain().focus().extendMarkRange("link")
    if (!url) {
      chain.unsetLink().run()
    } else {
      const href = /^[a-z][a-z0-9+.-]*:/i.test(url) ? url : `https://${url}`
      chain.setLink({ href }).run()
    }
    setLinkOpen(false)
  }

  const removeLink = () => {
    editor?.chain().focus().extendMarkRange("link").unsetLink().run()
    setLinkOpen(false)
  }

  const exportAs = (kind: "html" | "md" | "pdf") => {
    if (!editor) return
    setExportOpen(false)
    const title = (filePath.split("/").pop() || "notebook").replace(/\.(nbk|nbook)$/i, "")
    if (kind === "pdf") {
      // hidden iframe → system print dialog → Save as PDF
      const iframe = document.createElement("iframe")
      iframe.style.position = "fixed"
      iframe.style.right = "100%"
      iframe.style.width = "800px"
      iframe.style.height = "600px"
      document.body.appendChild(iframe)
      iframe.srcdoc = exportNotebookHtml(editor.getJSON(), title)
      iframe.onload = () => {
        iframe.contentWindow?.focus()
        iframe.contentWindow?.print()
        setTimeout(() => iframe.remove(), 60_000)
      }
      return
    }
    const out = kind === "html"
      ? exportNotebookHtml(editor.getJSON(), title)
      : exportNotebookMd(editor.getJSON(), title)
    const blob = new Blob([out], { type: kind === "html" ? "text/html" : "text/markdown" })
    const a = document.createElement("a")
    a.href = URL.createObjectURL(blob)
    a.download = `${title}.${kind === "html" ? "html" : "md"}`
    a.click()
    URL.revokeObjectURL(a.href)
  }

  const [exportOpen, setExportOpen] = useState(false)
  const [linkOpen, setLinkOpen] = useState(false)
  const [linkUrl, setLinkUrl] = useState("")
  // Show the floating TOC only when the editor area can fit it next to
  // the max-w-6xl content column: 1152 (column) + 240 (the pr-60 space
  // the scroller reserves for the 192px aside + its 16px inset + gap).
  const [tocVisible, setTocVisible] = useState(false)
  const contentAreaRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (loading) return
    const el = contentAreaRef.current
    if (!el) return
    const ro = new ResizeObserver((entries) => {
      setTocVisible(entries[0].contentRect.width >= 1400)
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [loading])
  const [zoom, setZoom] = useState(() => {
    try { return Math.min(Math.max(Number(localStorage.getItem("nbkZoom")) || 100, 60), 200) } catch { return 100 }
  })
  useEffect(() => {
    try { localStorage.setItem("nbkZoom", String(zoom)) } catch {}
  }, [zoom])

  // Highlight the aside entry for the heading containing the cursor —
  // must subscribe via useEditorState: useEditor() doesn't re-render on
  // selection-only transactions, so a raw editor.state.selection read
  // goes stale as soon as the cursor moves.
  const sel = useEditorState({
    editor,
    selector: (ctx) => {
      const s = ctx.editor?.state.selection
      return s ? { anchor: s.anchor, empty: s.empty } : null
    },
  })
  let activeTocPos = -1
  if (sel && toc.length) {
    for (const h of toc) {
      if (h.pos <= sel.anchor) activeTocPos = h.pos
      else break
    }
  }

  // Cmd/Ctrl+L: reference this notebook (and the selected blocks) in the AI
  // chat — the draft lands in the chat tray. Ctrl+S saves through the
  // bridge (same path as palette/close guard); TipTap has no built-in
  // binding and the browser default pops the Save Page dialog.
  const handleAddToChat = (e: React.KeyboardEvent) => {
    if (!(e.metaKey || e.ctrlKey)) return
    const key = e.key.toLowerCase()
    if (key === "s") {
      e.preventDefault()
      e.stopPropagation()
      void saveTab(tab.id)
      return
    }
    if (key !== "l" || !editor) return
    e.preventDefault()
    e.stopPropagation()
    mentionInChat()
  }

  /* drop a notebook mention into the chat tray — scoped to the block(s)
   * under the selection when one exists, else the whole file. A
   * selection also carries its literal text: "#block 90" alone only
   * tells the agent which block, not WHICH part of it was selected */
  const mentionInChat = () => {
    if (!editor) return
    const { from, to, empty } = editor.state.selection
    const doc = editor.state.doc
    let tokenId = filePath
    let excerpt = ""
    if (!empty) {
      const a = doc.resolve(from).index(0)
      const b = Math.min(doc.resolve(to).index(0), doc.childCount - 1)
      tokenId = `${filePath}#${a === b ? `block ${a}` : `blocks ${a}-${b}`}`
      excerpt = doc.textBetween(from, to, " ", " ")
        .replace(/\uFFFC/g, "").replace(/\s+/g, " ").trim()
      /* atom cards contribute U+FFFC placeholders — strip them so a
       * node selection yields its real text or nothing */
      if (excerpt.length > 280) excerpt = excerpt.slice(0, 277) + "…"
    }
    const chat = useChat.getState()
    void (async () => {
      try {
        const cid = chat.active ?? (await chat.newChat())
        // the mention lands in the draft as a token — same grammar the
        // @-picker writes, positioned with the user's text
        useChat.getState().appendDraftToken(
          cid,
          tokenFor("notebook", tokenId, excerpt || undefined)
        )
      } catch {
        /* agent backend down — the tray still opens */
      }
      useUi.getState().openItem("chat")
      requestChatFocus()
    })()
  }

  const selText = () => {
    if (!editor) return ""
    const { from, to } = editor.state.selection
    return editor.state.doc.textBetween(from, to, "\n\n")
  }
  const copySel = () => {
    const t = selText()
    if (t) void navigator.clipboard.writeText(t)
  }
  const cutSel = () => {
    copySel()
    editor?.chain().focus().deleteSelection().run()
  }
  const pasteText = () => {
    void navigator.clipboard.readText().then((t) => {
      if (t) editor?.chain().focus().insertContent(t).run()
    }).catch(() => {})
  }

  if (loading || !buffer) {
    return (
      <div className="flex h-full items-center justify-center text-muted-foreground">
        <Loader2 className="mr-2 h-5 w-5 animate-spin" /> Loading notebook…
      </div>
    )
  }

  const status = saving ? "saving" : dirty ? "dirty" : "saved"

  return (
    <div
      className="flex h-full flex-col bg-background"
      onKeyDownCapture={handleAddToChat}
      onPointerDownCapture={bindCtx}
      onFocusCapture={bindCtx}
    >
      {/* toolbar — same chrome language as docs/slides: micro text,
        * p-1.5 rounded icon buttons, border-border/40 separators */}
      <div className="flex h-9 shrink-0 items-center gap-0.5 border-b border-border/40 px-2 py-1">
        <span className="truncate text-micro font-medium text-foreground">
          {(filePath.split("/").pop() || "").replace(/\.(nbk|nbook)$/i, "")}
        </span>
        <span className="ml-1 rounded bg-muted/60 px-1.5 py-0.5 text-[10px] text-muted-foreground/80">
          notebook
        </span>
        <span className="ml-2 hidden items-center gap-1 text-[10px] text-muted-foreground/60 md:flex">
          <kbd className="rounded border border-border/50 bg-muted px-1 font-mono">/</kbd> blocks
          <kbd className="ml-1 rounded border border-border/50 bg-muted px-1 font-mono">@</kbd> files
        </span>
        <span className="flex-1" />
        <button
          title="Save (Ctrl+S)"
          onClick={save}
          className={cn(
            "flex items-center gap-1 rounded px-1.5 py-1 text-micro",
            status === "saved"
              ? "text-emerald-600"
              : status === "saving"
                ? "text-muted-foreground"
                : "text-amber-600 hover:bg-accent"
          )}
        >
          {status === "saving" ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : status === "saved" ? (
            <Check className="h-3.5 w-3.5" />
          ) : (
            <Save className="h-3.5 w-3.5" />
          )}
          {status === "saving" ? "saving" : status === "saved" ? "saved" : "unsaved"}
        </button>
        <span className="mx-0.5 h-5 w-px bg-border/50" />
        <button
          title="Insert dated entry"
          onClick={insertEntry}
          className="rounded p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <CalendarPlus className="h-3.5 w-3.5" />
        </button>
        <button
          title="Zoom out"
          onClick={() => setZoom((z) => Math.max(z - 10, 60))}
          className="rounded p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <ZoomOut className="h-3.5 w-3.5" />
        </button>
        <button
          title="Reset zoom"
          onClick={() => setZoom(100)}
          className="rounded px-1 font-mono text-micro text-muted-foreground hover:bg-accent"
        >
          {zoom}%
        </button>
        <button
          title="Zoom in"
          onClick={() => setZoom((z) => Math.min(z + 10, 200))}
          className="rounded p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <ZoomIn className="h-3.5 w-3.5" />
        </button>
        <span className="mx-0.5 h-5 w-px bg-border/50" />
        <DropdownMenu open={exportOpen} onOpenChange={setExportOpen}>
          <DropdownMenuTrigger asChild>
            <button
              title="Export"
              className="flex items-center gap-1 rounded p-1.5 text-micro text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <FileDown className="h-3.5 w-3.5" />
              <ChevronDown className="h-2.5 w-2.5" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-40">
            <DropdownMenuItem onClick={() => exportAs("html")}>HTML (.html)</DropdownMenuItem>
            <DropdownMenuItem onClick={() => exportAs("md")}>Markdown (.md)</DropdownMenuItem>
            <DropdownMenuItem onClick={() => exportAs("pdf")}>PDF (print…)</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <ContextMenu>
      <ContextMenuTrigger asChild>
      <div ref={contentAreaRef} className="relative min-h-0 flex-1">
        {/* when the TOC aside shows, pr-60 shifts the centered column
         * left so the overlay never lands on top of the content */}
        <div className={`h-full overflow-y-auto${tocVisible && toc.length > 0 ? " pr-60" : ""}`}>
          <div
            style={{ zoom: zoom / 100 } as React.CSSProperties}
            /* PM's handleDrop inserts the image, but preventDefault alone
             * doesn't stop the event bubbling to PaneView — which would
             * open the file as a tab. Claim drops the editor accepts. */
            onDrop={(e) => {
              const d = e.dataTransfer
              if (!d) return
              if ([...d.files].some((f) => f.type.startsWith("image/"))) {
                e.stopPropagation()
                return
              }
              try {
                const ws = d.getData("application/x-sorcery-file")
                if (ws && /\.(png|jpe?g|gif|webp|svg|avif)$/i.test(
                  (JSON.parse(ws) as { path?: string }).path ?? ""
                )) e.stopPropagation()
              } catch { /* not ours — let the pane open it */ }
            }}
          >
            <EditorContent editor={editor} className="mx-auto max-w-6xl px-8 py-8" />
          </div>
        </div>
        {/* Floating "On this page" — detached overlay in the right margin,
            only when the editor area is wide enough to fit it */}
        {tocVisible && toc.length > 0 && (
          <aside className="absolute right-4 top-4 max-h-[calc(100%-2rem)] w-48 overflow-hidden">
            <p className="pb-1.5 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
              On this page
            </p>
            <div className="nbk-slash-scroll max-h-[calc(100%-1.5rem)] overflow-y-auto">
              {toc.map((h) => (
                <div
                  key={`${h.pos}-${h.text}`}
                  role="button"
                  tabIndex={0}
                  className={cn(
                    "group flex cursor-pointer items-center gap-1 rounded py-1 pr-1 leading-tight",
                    /* level ladder: h1 reads as a title, h2 a section,
                     * h3+ a subsection — matching how they differ from
                     * body text in the document */
                    h.level === 1
                      ? "text-[11.5px] font-semibold text-foreground/90"
                      : h.level === 2
                        ? "text-[11px] font-medium text-foreground/70"
                        : "text-[10.5px] text-muted-foreground",
                    h.pos === activeTocPos
                      ? "bg-accent/60 font-semibold text-foreground"
                      : "hover:bg-accent/40 hover:text-foreground"
                  )}
                  style={{ paddingLeft: `${Math.min(h.level, 4) * 8 + 2}px` }}
                  title={h.text}
                  onClick={() => scrollToHeading(h.pos)}
                  onKeyDown={(e) => { if (e.key === "Enter") scrollToHeading(h.pos) }}
                >
                  <span className="min-w-0 flex-1 truncate">{h.text || "Untitled"}</span>
                  <button
                    type="button"
                    className={cn(
                      "shrink-0 rounded p-0.5 hover:bg-accent",
                      pinned === h.text
                        ? "text-primary"
                        : "text-muted-foreground/50 opacity-0 group-hover:opacity-100"
                    )}
                    title={pinned === h.text
                      ? "Unpin — stop scrolling here on open"
                      : "Pin — scroll here when this file opens"}
                    onClick={(e) => { e.stopPropagation(); togglePin(h.text) }}
                  >
                    {pinned === h.text ? <PinOff className="h-3 w-3" /> : <Pin className="h-3 w-3" />}
                  </button>
                </div>
              ))}
            </div>
          </aside>
        )}
      </div>
      </ContextMenuTrigger>
      <ContextMenuContent className="w-52">
        <ContextMenuItem onClick={mentionInChat}>
          <Sparkles className="mr-2 h-4 w-4" />
          {sel && !sel.empty ? "Ask AI about selection" : "Ask AI"}
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem disabled={!sel || sel.empty} onClick={copySel}>
          <Copy className="mr-2 h-4 w-4" />
          Copy
        </ContextMenuItem>
        <ContextMenuItem disabled={!sel || sel.empty} onClick={cutSel}>
          <Scissors className="mr-2 h-4 w-4" />
          Cut
        </ContextMenuItem>
        <ContextMenuItem onClick={pasteText}>
          <ClipboardPaste className="mr-2 h-4 w-4" />
          Paste
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem onClick={() => editor?.chain().focus().selectAll().run()}>
          <TextSelect className="mr-2 h-4 w-4" />
          Select all
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuSub>
          <ContextMenuSubTrigger>
            <FileDown className="mr-2 h-4 w-4" />
            Export as
          </ContextMenuSubTrigger>
          <ContextMenuSubContent className="w-40">
            <ContextMenuItem onClick={() => exportAs("html")}>HTML (.html)</ContextMenuItem>
            <ContextMenuItem onClick={() => exportAs("md")}>Markdown (.md)</ContextMenuItem>
            <ContextMenuItem onClick={() => exportAs("pdf")}>PDF (print…)</ContextMenuItem>
          </ContextMenuSubContent>
        </ContextMenuSub>
      </ContextMenuContent>
      </ContextMenu>
      {editor && (
        <BubbleMenu
          editor={editor}
          options={{ placement: "top", offset: 8 }}
          className="flex items-center gap-0.5 rounded-lg border border-border bg-popover p-1 shadow-md"
        >
          {linkOpen ? (
            <form className="flex items-center gap-1" onSubmit={applyLink}>
              <input
                autoFocus
                value={linkUrl}
                onChange={(e) => setLinkUrl(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Escape") setLinkOpen(false) }}
                placeholder="Paste or type a link…"
                className="h-6 w-52 rounded border border-border bg-background px-1.5 text-[11px] outline-none focus:border-primary"
              />
              <Button type="submit" variant="ghost" size="icon" className="h-6 w-6 text-muted-foreground" title="Apply link">
                <Check className="h-3 w-3" />
              </Button>
              {editor.isActive("link") && (
                <Button type="button" variant="ghost" size="icon" className="h-6 w-6 text-muted-foreground" title="Remove link" onClick={removeLink}>
                  <Unlink className="h-3 w-3" />
                </Button>
              )}
              <Button type="button" variant="ghost" size="icon" className="h-6 w-6 text-muted-foreground" title="Cancel" onClick={() => setLinkOpen(false)}>
                <X className="h-3 w-3" />
              </Button>
            </form>
          ) : (
            <>
              <FmtBtn editor={editor} name="bold" title="Bold (⌘B)"><Bold className="h-3 w-3" /></FmtBtn>
              <FmtBtn editor={editor} name="italic" title="Italic (⌘I)"><Italic className="h-3 w-3" /></FmtBtn>
              <FmtBtn editor={editor} name="strike" title="Strikethrough"><Strikethrough className="h-3 w-3" /></FmtBtn>
              <FmtBtn editor={editor} name="code" title="Inline code"><Code className="h-3 w-3" /></FmtBtn>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className={`h-6 w-6 ${editor.isActive("link") ? "bg-accent text-accent-foreground" : "text-muted-foreground"}`}
                title="Add or edit link"
                onMouseDown={(e) => e.preventDefault()}
                onClick={openLinkEditor}
              >
                <Link2 className="h-3 w-3" />
              </Button>
              <span className="mx-0.5 h-4 w-px bg-border" />
              <FmtBtn editor={editor} name="heading" attrs={{ level: 2 }} title="Heading 2"><Heading2 className="h-3 w-3" /></FmtBtn>
              <FmtBtn editor={editor} name="heading" attrs={{ level: 3 }} title="Heading 3"><Heading3 className="h-3 w-3" /></FmtBtn>
              <span className="mx-0.5 h-4 w-px bg-border" />
              <FmtBtn editor={editor} name="bulletList" title="Bullet list"><List className="h-3 w-3" /></FmtBtn>
              <FmtBtn editor={editor} name="orderedList" title="Numbered list"><ListOrdered className="h-3 w-3" /></FmtBtn>
              <FmtBtn editor={editor} name="blockquote" title="Quote"><Quote className="h-3 w-3" /></FmtBtn>
            </>
          )}
        </BubbleMenu>
      )}
    </div>
  )
}
