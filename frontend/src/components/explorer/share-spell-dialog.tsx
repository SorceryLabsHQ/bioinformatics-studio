/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Share-as-spell dialog — the labs "new spell" composer as a Studio
 * dialog: same sections (01 / Canvas, 02 / Manuscript), same Public/
 * Draft visibility split-button, same deterministic <user>__<slug>
 * id. The backend endpoint replays the composer's exact wire
 * (uploadSpellFile then publishSpell) with the caller's Firebase
 * token — see /api/profile/labs/spells/publish. */

import { useEffect, useRef, useState } from "react"
import {
  Bold,
  Check,
  ChevronDown,
  Code,
  Heading1,
  Heading2,
  Heading3,
  Italic,
  Link2,
  List,
  ListOrdered,
  Pin,
  Quote,
  Redo2,
  SquareCode,
  Strikethrough,
  Table2,
  Undo2,
  X,
} from "lucide-react"
import { useEditor, useEditorState, EditorContent, type Editor } from "@tiptap/react"
import StarterKit from "@tiptap/starter-kit"
import LinkExt from "@tiptap/extension-link"
import { TableKit } from "@tiptap/extension-table"
import TaskList from "@tiptap/extension-task-list"
import TaskItem from "@tiptap/extension-task-item"
import { Markdown } from "@tiptap/markdown"
import { toast } from "sonner"

import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { cn } from "@/lib/utils"
import { api } from "@/lib/api"
import { firebaseIdToken } from "@/lib/firebase"
import { useExplorer } from "@/stores/explorer"
import { useAuth } from "@/stores/auth"
import { notebookBodyMd } from "../editor/notebook/exportMd"
import "./share-spell.css"

type Visibility = "public" | "draft"

/* same labels/hints as sorcery-labs spell-composer VIS — "draft" IS
 * the private mode (only the owner can see it) */
const VIS: { key: Visibility; label: string; hint: string }[] = [
  { key: "public", label: "Public", hint: "Listed on your profile and searchable" },
  { key: "draft", label: "Draft", hint: "Only you can see it" },
]

export const SPELL_EXTENSIONS = [
  StarterKit,
  /* autolink so a pasted URL links itself; openOnClick off keeps it
   * editable inside the editor */
  LinkExt.configure({ openOnClick: false, autolink: true }),
  /* the notebook's own markdown table/task-list syntax must survive
   * setContent → getMarkdown — without these the schema has no nodes
   * for them and they silently drop out of the published spell */
  TableKit.configure({ table: { resizable: false } }),
  TaskList,
  TaskItem.configure({ nested: true }),
  /* spells store the manuscript as markdown — this gives
   * editor.getMarkdown() at publish time */
  Markdown,
]

function slugify(s: string) {
  return s
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-")
    .replace(/[^\w-]+/g, "")
    .replace(/^-+|-+$/g, "")
}

function TBtn({
  title,
  onClick,
  active,
  disabled,
  children,
}: {
  title: string
  onClick: () => void
  active?: boolean
  disabled?: boolean
  children: React.ReactNode
}) {
  return (
    <button
      type="button"
      title={title}
      disabled={disabled}
      onMouseDown={(e) => e.preventDefault()}
      onClick={onClick}
      className={cn(
        "rounded p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground",
        active && "bg-accent text-foreground",
        disabled && "opacity-40"
      )}
    >
      {children}
    </button>
  )
}

function Toolbar({ editor }: { editor: Editor | null }) {
  const state = useEditorState({
    editor,
    selector: (ctx) =>
      ctx.editor
        ? {
            bold: ctx.editor.isActive("bold"),
            italic: ctx.editor.isActive("italic"),
            strike: ctx.editor.isActive("strike"),
            code: ctx.editor.isActive("code"),
            h1: ctx.editor.isActive("heading", { level: 1 }),
            h2: ctx.editor.isActive("heading", { level: 2 }),
            h3: ctx.editor.isActive("heading", { level: 3 }),
            bullet: ctx.editor.isActive("bulletList"),
            ordered: ctx.editor.isActive("orderedList"),
            quote: ctx.editor.isActive("blockquote"),
            codeblock: ctx.editor.isActive("codeBlock"),
            table: ctx.editor.isActive("table"),
            link: ctx.editor.isActive("link"),
            canUndo: ctx.editor.can().undo(),
            canRedo: ctx.editor.can().redo(),
          }
        : null,
  })
  if (!editor || !state) return null
  const c = () => editor.chain().focus()
  const i = "h-3.5 w-3.5"
  return (
    <div className="flex items-center gap-0.5 border-b border-border/40 px-2 py-1">
      <TBtn title="undo" disabled={!state.canUndo} onClick={() => c().undo().run()}>
        <Undo2 className={i} />
      </TBtn>
      <TBtn title="redo" disabled={!state.canRedo} onClick={() => c().redo().run()}>
        <Redo2 className={i} />
      </TBtn>
      <span className="mx-0.5 h-4 w-px bg-border/50" />
      <TBtn title="bold" active={state.bold} onClick={() => c().toggleBold().run()}>
        <Bold className={i} />
      </TBtn>
      <TBtn title="italic" active={state.italic} onClick={() => c().toggleItalic().run()}>
        <Italic className={i} />
      </TBtn>
      <TBtn title="strike" active={state.strike} onClick={() => c().toggleStrike().run()}>
        <Strikethrough className={i} />
      </TBtn>
      <TBtn title="code" active={state.code} onClick={() => c().toggleCode().run()}>
        <Code className={i} />
      </TBtn>
      <span className="mx-0.5 h-4 w-px bg-border/50" />
      <TBtn title="heading 1" active={state.h1} onClick={() => c().toggleHeading({ level: 1 }).run()}>
        <Heading1 className={i} />
      </TBtn>
      <TBtn title="heading 2" active={state.h2} onClick={() => c().toggleHeading({ level: 2 }).run()}>
        <Heading2 className={i} />
      </TBtn>
      <TBtn title="heading 3" active={state.h3} onClick={() => c().toggleHeading({ level: 3 }).run()}>
        <Heading3 className={i} />
      </TBtn>
      <span className="mx-0.5 h-4 w-px bg-border/50" />
      <TBtn title="bullet list" active={state.bullet} onClick={() => c().toggleBulletList().run()}>
        <List className={i} />
      </TBtn>
      <TBtn title="ordered list" active={state.ordered} onClick={() => c().toggleOrderedList().run()}>
        <ListOrdered className={i} />
      </TBtn>
      <TBtn title="quote" active={state.quote} onClick={() => c().toggleBlockquote().run()}>
        <Quote className={i} />
      </TBtn>
      <TBtn title="code block" active={state.codeblock} onClick={() => c().toggleCodeBlock().run()}>
        <SquareCode className={i} />
      </TBtn>
      <TBtn
        title="table"
        active={state.table}
        onClick={() =>
          c().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run()
        }
      >
        <Table2 className={i} />
      </TBtn>
      <span className="mx-0.5 h-4 w-px bg-border/50" />
      <TBtn
        title="link"
        active={state.link}
        onClick={() => {
          if (state.link) {
            c().unsetLink().run()
            return
          }
          const url = window.prompt("Link URL")
          if (url) c().setLink({ href: url }).run()
        }}
      >
        <Link2 className={i} />
      </TBtn>
    </div>
  )
}

function SpellForm({
  ws,
  rel,
  onDone,
}: {
  ws: string
  rel: string
  onDone: () => void
}) {
  const name = rel.split("/").pop() ?? rel
  const stem = name.replace(/\.(runbook|nbook|nbk)$/i, "")
  /* a .runbook IS the spell's canvas; a .nbk/.nbook IS the spell's
   * manuscript — two different shares through one dialog */
  const isRunbook = name.toLowerCase().endsWith(".runbook")
  const labsUrl = useAuth((s) => s.labsUrl)

  const [username, setUsername] = useState<string | null>(null)
  const [counts, setCounts] = useState<{ n: number; e: number } | null>(null)
  /* workspace .runbook paths offered as extra canvases — a runbook
   * share can pin more bodies, a notebook can pin any number of
   * canvases; each row is one picker */
  const [runbookChoices, setRunbookChoices] = useState<string[]>([])
  const [attachRows, setAttachRows] = useState<string[]>(
    isRunbook ? [] : [""]
  )
  /* which canvas the spell page renders — "" = default (the shared
   * .runbook itself; for a notebook share, the first attach row) */
  const [pinned, setPinned] = useState("")
  const pinnedPath =
    pinned || (isRunbook ? rel : attachRows.find(Boolean) ?? "")
  /* when the pinned row's pick changes the pin follows the row, and a
   * removed pinned row falls back to the default canvas */
  const setRow = (i: number, v: string) => {
    if (attachRows[i] === pinnedPath) setPinned(v)
    setAttachRows((rows) => rows.map((r, j) => (j === i ? v : r)))
  }
  const dropRow = (i: number) => {
    if (attachRows[i] === pinnedPath) setPinned("")
    setAttachRows((rows) => rows.filter((_, j) => j !== i))
  }
  const [title, setTitle] = useState(stem.replace(/[-_]+/g, " "))
  const [slug, setSlug] = useState("")
  const [slugTouched, setSlugTouched] = useState(false)
  const [tags, setTags] = useState("")
  const [visibility, setVisibility] = useState<Visibility>("public")
  const [menuOpen, setMenuOpen] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const menuRef = useRef<HTMLDivElement>(null)

  /* close the visibility menu on outside click */
  useEffect(() => {
    if (!menuOpen) return
    const close = (e: MouseEvent) => {
      if (!menuRef.current?.contains(e.target as Node)) setMenuOpen(false)
    }
    document.addEventListener("mousedown", close)
    return () => document.removeEventListener("mousedown", close)
  }, [menuOpen])

  /* the slug preview + publish namespace come from the caller's Labs
   * profile — the doc's username is what /hub/<name> routes on */
  useEffect(() => {
    let dead = false
    void (async () => {
      const token = await firebaseIdToken()
      if (dead || !token) return
      try {
        const { doc } = await api.labsProfile(token)
        const u = (doc as { username?: unknown })?.username
        if (!dead && typeof u === "string" && u) setUsername(u)
      } catch {
        /* preview-only — publish re-checks auth and reports real errors */
      }
    })()
    return () => {
      dead = true
    }
  }, [])

  const editor = useEditor({
    extensions: SPELL_EXTENSIONS,
    immediatelyRender: false,
    editorProps: {
      attributes: {
        class: "spell-prose px-3 py-2.5",
      },
    },
  })

  /* load the shared file: a .runbook yields node/edge counts for the
   * pinned row (the composer's RunbookPicker readout); a notebook
   * converts to markdown and BECOMES the manuscript — its blocks
   * (datasheets, queries, structure cards) flatten the same way the
   * notebook's own .md export does */
  useEffect(() => {
    let dead = false
    api
      .readFile(ws, rel)
      .then((f) => {
        if (dead || f.encoding !== "utf-8") return
        try {
          const d = JSON.parse(f.content) as {
            nodes?: unknown
            edges?: unknown
            doc?: unknown
          }
          if (isRunbook) {
            if (Array.isArray(d.nodes) && Array.isArray(d.edges))
              setCounts({ n: d.nodes.length, e: d.edges.length })
          } else if (d.doc && typeof d.doc === "object") {
            const md = notebookBodyMd(d.doc).trim()
            if (md)
              editor?.commands.setContent(md, { contentType: "markdown" })
          }
        } catch {
          /* unparseable file — runbook ships raw; nbk leaves an empty
           * manuscript the user can still write */
        }
      })
      .catch(() => {})
    return () => {
      dead = true
    }
  }, [ws, rel, isRunbook, editor])

  /* the attach picker lists sibling .runbook files — every share can
   * pin extra canvases; the shared file itself is never a choice */
  useEffect(() => {
    let dead = false
    api
      .searchFiles(ws, ".runbook", 200)
      .then((hits) => {
        if (dead) return
        setRunbookChoices(
          hits
            .filter((h) => h.path.endsWith(".runbook") && h.path !== rel)
            .map((h) => h.path)
        )
      })
      .catch(() => {})
    return () => {
      dead = true
    }
  }, [ws, rel])

  const finalSlug = slugify(slugTouched ? slug : title) || slugify(slug)

  async function publish(e: React.FormEvent) {
    e.preventDefault()
    setErr(null)
    if (!title.trim()) return setErr("Give the spell a title")
    if (!finalSlug) return setErr("Pick a slug — the title must leave one letter or digit")
    if (finalSlug === "new")
      return setErr('"new" is reserved for the editor — pick another slug')
    const token = await firebaseIdToken()
    if (!token)
      return setErr(
        "Sign in with your Sorcery account to publish — local accounts can't write to Labs"
      )
    setSaving(true)
    try {
      const res = await api.publishSpellLabs(
        {
          folder_id: ws,
          path: rel,
          attach_paths: attachRows.filter(Boolean),
          pin_path: pinned || null,
          title: title.trim(),
          slug: finalSlug,
          tags: tags
            .split(",")
            .map((t) => t.trim())
            .filter(Boolean),
          visibility,
          body: editor?.getMarkdown() ?? "",
        },
        token
      )
      toast.success(
        res.visibility === "public" ? "Published to Sorcery Labs" : "Saved as draft",
        {
          action: {
            label: "View spell",
            onClick: () => window.open(res.url, "_blank"),
          },
        }
      )
      onDone()
    } catch (e2) {
      setErr(e2 instanceof Error ? e2.message : "Publish failed")
      setSaving(false)
    }
  }

  return (
    <form
      onSubmit={publish}
      className="flex min-h-0 flex-col"
      onKeyDown={(e) => {
        if (e.key !== "Enter" || saving) return
        /* Enter presses the publish button itself — except in the
         * manuscript (Enter = newline), a select (opens the list), or
         * a button (activates THAT control, e.g. the pin toggle) */
        const el = e.target as HTMLElement
        if (el.closest('button, select, textarea, [contenteditable="true"]'))
          return
        e.preventDefault()
        e.currentTarget.requestSubmit()
      }}
    >
      {/* header — kicker + publish split-button, like the composer */}
      <div className="flex items-start justify-between gap-6 border-b border-border/60 px-6 pt-5 pb-4">
        <div className="min-w-0">
          <div className="font-mono text-[10px] uppercase tracking-[0.22em] text-muted-foreground">
            New spell{username ? ` · @${username}` : ""}
          </div>
          <h2 className="mt-1 font-serif text-2xl font-semibold tracking-tight">
            Share to Sorcery Labs
          </h2>
          <p className="mt-1.5 text-xs leading-5 text-muted-foreground">
            Publish this file as a spell — a write-up of your workflow with
            the canvas attached.
          </p>
        </div>
        <div ref={menuRef} className="relative flex shrink-0 items-stretch">
          <button
            type="submit"
            disabled={saving}
            className="w-[104px] bg-foreground py-1.5 text-center font-mono text-[10px] uppercase tracking-[0.14em] text-background transition-opacity hover:opacity-80 disabled:opacity-50"
          >
            {saving ? "Saving…" : visibility === "draft" ? "Save draft" : "Publish"}
          </button>
          <button
            type="button"
            onClick={() => setMenuOpen((o) => !o)}
            className="border-l border-background/30 bg-foreground px-2 text-background transition-opacity hover:opacity-80"
            aria-label="Choose visibility"
          >
            <ChevronDown className="h-3.5 w-3.5" />
          </button>
          {menuOpen && (
            <div className="absolute right-0 top-full z-10 mt-1.5 w-60 rounded-md border border-border/60 bg-popover p-1 shadow-lg">
              {VIS.map((v) => (
                <button
                  key={v.key}
                  type="button"
                  onClick={() => {
                    setVisibility(v.key)
                    setMenuOpen(false)
                  }}
                  className="flex w-full items-start gap-2 rounded px-2.5 py-2 text-left transition-colors hover:bg-accent"
                >
                  <Check
                    className={cn(
                      "mt-0.5 h-4 w-4",
                      visibility === v.key ? "text-foreground" : "text-transparent"
                    )}
                  />
                  <span>
                    <span className="block text-xs font-medium">{v.label}</span>
                    <span className="block text-[11px] text-muted-foreground">
                      {v.hint}
                    </span>
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>

      <div className="min-h-0 overflow-y-auto px-6 py-5">
        {/* 01 / Canvas — a .runbook is the pinned canvas itself; a
         * notebook is content and can pin a sibling .runbook instead */}
        <div className="flex items-baseline justify-between">
          <h3 className="font-mono text-[10px] uppercase tracking-[0.22em]">
            01 / Canvas
          </h3>
          <span className="font-mono text-micro uppercase tracking-[0.18em] text-muted-foreground">
            {isRunbook ? ".runbook · attached" : "optional"}
          </span>
        </div>
        <div className="mt-2 border-t border-foreground/70" />
        <div className="mt-3 flex flex-col gap-2">
          {isRunbook ? (
            <div
              className={cn(
                "flex items-center gap-2.5 border px-3 py-2",
                pinnedPath === rel
                  ? "border-border/60 bg-accent/40"
                  : "border-border/40 bg-accent/20"
              )}
            >
              <button
                type="button"
                title={
                  pinnedPath === rel
                    ? "pinned canvas — renders on the spell page"
                    : "pin this file as the canvas instead"
                }
                onClick={() => setPinned("")}
                className="shrink-0 rounded p-0.5 hover:bg-accent"
              >
                <Pin
                  className={cn(
                    "h-3.5 w-3.5",
                    pinnedPath === rel
                      ? "fill-foreground text-foreground"
                      : "text-muted-foreground/50"
                  )}
                />
              </button>
              <span className="min-w-0 flex-1 truncate font-mono text-xs">
                {name}
              </span>
              <span className="shrink-0 text-[11px] text-muted-foreground">
                {counts ? `${counts.n}n · ${counts.e}e` : "this file"}
              </span>
            </div>
          ) : (
            <div className="flex items-center gap-2.5 border border-border/40 bg-accent/20 px-3 py-2">
              <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground">
                {name}
              </span>
              <span className="shrink-0 text-[11px] text-muted-foreground">
                → manuscript below
              </span>
            </div>
          )}
          {attachRows.map((v, i) => (
            <div key={i} className="flex items-center gap-1.5">
              <select
                value={v}
                onChange={(e) => setRow(i, e.target.value)}
                className={cn(
                  "w-full border border-dashed bg-transparent px-3 py-2 text-xs outline-none focus:border-foreground/50",
                  pinnedPath === v && v
                    ? "border-border/80 text-foreground"
                    : "border-border/60 text-muted-foreground"
                )}
              >
                <option value="">
                  Attach a .runbook canvas… (optional)
                </option>
                {runbookChoices
                  .filter((p) => p === v || !attachRows.includes(p))
                  .map((p) => (
                    <option key={p} value={p}>
                      {p}
                    </option>
                  ))}
              </select>
              <button
                type="button"
                disabled={!v}
                title={
                  pinnedPath === v
                    ? "pinned canvas — renders on the spell page"
                    : "pin this file as the canvas instead"
                }
                onClick={() => setPinned(pinnedPath === v ? "" : v)}
                className={cn(
                  "shrink-0 rounded p-1 hover:bg-accent disabled:opacity-30",
                  pinnedPath === v && v
                    ? "text-foreground"
                    : "text-muted-foreground/50 hover:text-foreground"
                )}
              >
                <Pin
                  className={cn(
                    "h-3 w-3",
                    pinnedPath === v && v && "fill-foreground"
                  )}
                />
              </button>
              <button
                type="button"
                title="remove this canvas"
                onClick={() => dropRow(i)}
                className="shrink-0 rounded p-1 text-muted-foreground/60 hover:bg-accent hover:text-foreground"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          ))}
          {attachRows.length < Math.min(runbookChoices.length, 9) && (
            <button
              type="button"
              onClick={() => setAttachRows((r) => [...r, ""])}
              className="self-start font-mono text-[11px] text-muted-foreground transition-colors hover:text-foreground"
            >
              + attach another .runbook
            </button>
          )}
        </div>

        {/* 02 / Manuscript */}
        <div className="mt-7 flex items-baseline justify-between">
          <h3 className="font-mono text-[10px] uppercase tracking-[0.22em]">
            02 / Manuscript
          </h3>
          <span className="font-mono text-micro uppercase tracking-[0.18em] text-muted-foreground">
            {visibility}
          </span>
        </div>
        <div className="mt-2 border-t border-foreground/70" />

        <input
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="Title"
          className="mt-5 w-full border-none bg-transparent font-serif text-3xl font-semibold leading-tight tracking-tight outline-none placeholder:text-muted-foreground/40"
        />
        <div className="mt-2 flex items-center gap-3 text-xs text-muted-foreground">
          <span className="shrink-0 font-mono">
            /hub/{username ?? "…"}/spells/
          </span>
          <input
            value={finalSlug}
            onChange={(e) => {
              setSlugTouched(true)
              setSlug(e.target.value)
            }}
            placeholder="slug"
            className="w-40 border-b border-dashed border-border bg-transparent font-mono outline-none focus:border-foreground/60"
          />
          <input
            value={tags}
            onChange={(e) => setTags(e.target.value)}
            placeholder="add tags — rna-seq, single-cell"
            className="ml-auto min-w-0 flex-1 bg-transparent text-right outline-none placeholder:text-muted-foreground/50"
          />
        </div>

        <div className="mt-5 rounded-md border border-border/60">
          <Toolbar editor={editor} />
          <EditorContent editor={editor} />
        </div>

        {err && <p className="mt-3 text-xs text-destructive">{err}</p>}
        {!username && (
          <p className="mt-3 text-[11px] text-amber-600 dark:text-amber-400">
            {labsUrl
              ? "Couldn't resolve your Sorcery profile — publishing needs a linked Sorcery account."
              : "Publishing needs a Sorcery account sign-in."}
          </p>
        )}
      </div>
    </form>
  )
}

export function ShareSpellDialog() {
  const target = useExplorer((s) => s.shareTarget)
  return (
    <Dialog
      open={!!target}
      onOpenChange={(o) => {
        if (!o) useExplorer.getState().clearShare()
      }}
    >
      <DialogContent
        className="flex max-h-[85vh] gap-0 overflow-hidden p-0 sm:max-w-2xl"
        showCloseButton
      >
        <DialogTitle className="sr-only">Share to Sorcery Labs</DialogTitle>
        {target && (
          <SpellForm
            ws={target.ws}
            rel={target.rel}
            onDone={() => useExplorer.getState().clearShare()}
          />
        )}
      </DialogContent>
    </Dialog>
  )
}
