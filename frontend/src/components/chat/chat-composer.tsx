/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* ChatComposer — the rich composer surface: a TipTap single-paragraph
 * editor with inline mention chips (atom nodes). The wire format never
 * changes — chatMention.leafText makes doc.textBetween() emit the
 * @type("id") token in place, so the draft stays a plain string for
 * stores/producers/meta-parsing while the USER sees badges inline.
 *
 * External writes (Cmd+L appendDraftToken, clear-on-send) land as a
 * draft rebuild; the trigger query is detected in plain-text space
 * and mapped back to doc positions for the pick's replace. */

import { forwardRef, useEffect, useImperativeHandle, useRef } from "react"
import { Document } from "@tiptap/extension-document"
import { Paragraph } from "@tiptap/extension-paragraph"
import { Text } from "@tiptap/extension-text"
import { HardBreak } from "@tiptap/extension-hard-break"
import { Placeholder, UndoRedo } from "@tiptap/extensions"
import {
  EditorContent,
  NodeViewWrapper,
  ReactNodeViewRenderer,
  useEditor,
  type Editor,
  type NodeViewProps,
} from "@tiptap/react"
import { Extension, Node, mergeAttributes } from "@tiptap/core"
import { FileText, X } from "lucide-react"
import { MENTION_RE, tokenFor } from "@/lib/mentions"
import { TYPE_ICON } from "./mention-menu"
import { AgentAvatar } from "@/lib/avatar"

export type MentionWire = {
  type: string
  id: string
  label?: string
  /** agent mentions: the routine's agent-avatar seed — the chip
   *  shows its face; falls back to the routine's name */
  avatarSeed?: string
  /** optional payload text inside the token (@t("id","extra")) — e.g.
   *  the excerpt a notebook block-mention was selected on; the model
   *  reads it in the token, the chip only shows it on hover */
  extra?: string
}

export interface ChatComposerHandle {
  /** replace the live @trigger (or append) with a mention chip */
  insertMention: (m: MentionWire) => void
  /** plain-text insert at the caret — the + button's "@" */
  insertText: (t: string) => void
  /** the live doc as wire text — the draft prop is the same string
   *  but reading the doc directly makes send() immune to a missed
   *  onChange→store round-trip */
  getText: () => string
  focus: () => void
}

/* ── the inline chip ──────────────────────────────────────────────── */

function basename(id: string) {
  const tail = id.split("/").pop()
  return tail || id
}

function MentionChip({ node, deleteNode }: NodeViewProps) {
  const Icon = TYPE_ICON[node.attrs.type] ?? FileText
  const label = node.attrs.label || basename(node.attrs.id)
  const isAgent = node.attrs.type === "agent"
  return (
    <NodeViewWrapper
      as="span"
      className="mx-0.5 inline-flex items-center gap-1 rounded bg-accent px-1.5 py-0.5 align-baseline text-micro leading-none"
      contentEditable={false}
    >
      {isAgent ? (
        <span className="inline-flex h-3 w-3 shrink-0 overflow-hidden rounded-full">
          <AgentAvatar name={node.attrs.avatarSeed || label} size={12} />
        </span>
      ) : (
        <Icon className="h-2.5 w-2.5 shrink-0 text-muted-foreground" />
      )}
      <span
        className="max-w-40 truncate"
        title={node.attrs.extra ? `${node.attrs.id}\n“${node.attrs.extra}”` : node.attrs.id}
      >
        {label}
      </span>
      <button
        type="button"
        aria-label={`remove ${label}`}
        className="shrink-0 text-muted-foreground hover:text-foreground"
        onClick={deleteNode}
        tabIndex={-1}
      >
        <X className="h-2.5 w-2.5" />
      </button>
    </NodeViewWrapper>
  )
}

const ChatMention = Node.create({
  name: "chatMention",
  group: "inline",
  inline: true,
  atom: true,
  /* not selectable — a click lands the caret beside the chip instead
     of putting a NodeSelection on it, so nothing can be replaced
     into oblivion by accident. Backspace/✕ still remove it. */
  selectable: false,
  addAttributes() {
    return {
      type: { default: "file" },
      id: { default: "" },
      label: { default: "" },
      /* agent chips carry the routine's avatar seed — an empty attr
       * falls back to the label (= the routine's name, same seed the
       * Agents panel uses when none was stored) */
      avatarSeed: { default: "" },
      /* optional token payload (@t("id","extra")) — e.g. the selected
       * excerpt a notebook block-mention carries */
      extra: { default: "" },
    }
  },
  /* PM honors `leafText` on the NodeSpec — tiptap whitelists its own
     field names, so inject it via extendNodeSchema. doc.textBetween
     then emits @type("id") wherever the chip sits. */
  extendNodeSchema(extension) {
    if (extension.name !== this.name) return {}
    return {
      /* extra spec fields set here can bleed onto other leaf specs
       * (hardBreak's own leafText ends up overwritten by this one), so
       * textBetween may hand us ANY leaf node — dispatch on the real
       * node type instead of assuming mention attrs exist */
      leafText: (node: {
        type: { name: string }
        attrs: { type?: string; id?: string; extra?: string }
      }) => {
        if (node.type.name === "hardBreak") return "\n"
        const a = node.attrs
        if (node.type.name !== "chatMention" || a.id == null) return ""
        return tokenFor(a.type ?? "file", a.id, a.extra || undefined)
      },
    }
  },
  parseHTML() {
    return [{ tag: "span[data-chat-mention]" }]
  },
  renderHTML({ HTMLAttributes }) {
    return [
      "span",
      mergeAttributes(HTMLAttributes, { "data-chat-mention": "1" }),
    ]
  },
  addNodeView() {
    return ReactNodeViewRenderer(MentionChip)
  },
})

/* ── draft ⇄ doc ──────────────────────────────────────────────────── */

function parseDraft(draft: string) {
  return {
    type: "doc",
    content: draft.split("\n").map((line) => {
      const content: object[] = []
      let last = 0
      for (const m of line.matchAll(MENTION_RE)) {
        if (m.index > last)
          content.push({ type: "text", text: line.slice(last, m.index) })
        content.push({
          type: "chatMention",
          attrs: { type: m[1], id: m[2], label: "", extra: m[3] ?? "" },
        })
        last = m.index + m[0].length
      }
      if (last < line.length)
        content.push({ type: "text", text: line.slice(last) })
      return {
        type: "paragraph",
        content: content.length ? content : undefined,
      }
    }),
  }
}

const serialize = (ed: Editor) =>
  ed.state.doc.textBetween(0, ed.state.doc.content.size, "\n")

/* ── the @ trigger in plain-text space ────────────────────────────── */

interface Trigger {
  query: string
  from: number
  to: number
}

function triggerAt(ed: Editor): Trigger | null {
  const sel = ed.state.selection
  if (!sel.empty) return null
  const $from = sel.$from
  /* textBefore includes tokens via leafText — a completed @type("…")
     can't retrigger since (" is excluded from the query charset */
  const before = $from.parent.textBetween(0, $from.parentOffset)
  const m = /(^|\s)@([^\s@()"]*)$/.exec(before)
  if (!m) return null
  const plainStart = before.length - m[2].length - 1
  // map the plain-text offset to a doc pos — atoms count their token
  // length in plain space but one position in doc space
  let t = 0
  let pos = $from.start()
  for (let i = 0; i < $from.parent.childCount; i++) {
    const c = $from.parent.child(i)
    /* plain length must mirror textBetween exactly: text nodes give
       their text, leaves give their spec.leafText ("" when unset —
       hardBreak contributes nothing) — NOT tokenFor, which would
       only be right for mention atoms */
    const clen = c.isText
      ? (c.text ?? "").length
      : (c.type.spec.leafText?.(c) ?? "").length
    if (plainStart < t + clen || (plainStart === t + clen && c.isText)) {
      /* inside a leaf's plain span the @ can't live — its doc pos is
         after the leaf; taking the leaf's START would eat it */
      pos += c.isText ? plainStart - t : c.nodeSize
      return { query: m[2], from: pos, to: $from.pos }
    }
    t += clen
    pos += c.nodeSize
  }
  return null
}

/* ── the editor ───────────────────────────────────────────────────── */

export const ChatComposer = forwardRef<
  ChatComposerHandle,
  {
    value: string
    onChange: (text: string) => void
    /** the live @query under the caret, or null — drives the menu */
    onTrigger: (q: string | null) => void
    onSend: () => void
    /** DOM keydowns while the menu is open — true consumes the key */
    onMenuKey?: (e: KeyboardEvent) => boolean
  }
>(function ChatComposer(
  { value, onChange, onTrigger, onSend, onMenuKey },
  ref
) {
  const cb = useRef({ onChange, onTrigger, onSend, onMenuKey })
  cb.current = { onChange, onTrigger, onSend, onMenuKey }
  const lastSync = useRef<string>("")

  const SendKeys = Extension.create({
    name: "composerKeys",
    addKeyboardShortcuts() {
      return {
        Enter: () => {
          cb.current.onSend()
          return true
        },
        "Shift-Enter": ({ editor }) => editor.commands.setHardBreak(),
      }
    },
  })

  /* a line break contributes \n to the serialization — keeps the
     plain-text offsets in triggerAt aligned with the doc */
  const Break = HardBreak.extend({
    extendNodeSchema(extension) {
      if (extension.name !== this.name) return {}
      return { leafText: () => "\n" }
    },
  })

  const editor = useEditor({
    extensions: [
      Document,
      Paragraph,
      Text,
      Break,
      ChatMention,
      UndoRedo,
      SendKeys,
      Placeholder.configure({ placeholder: "Ask anything" }),
    ],
    content: parseDraft(value),
    editorProps: {
      attributes: {
        "data-chat-composer": "true",
        class:
          "w-full bg-transparent px-3 pt-2.5 pb-1 text-xs outline-none [&_.ProseMirror-selectednode]:ring-1 [&_.ProseMirror-selectednode]:ring-ring",
        style: "min-height: 2.4em; max-height: 120px; overflow-y: auto;",
      },
      // the mention menu gets first claim on keys — ahead of every
      // keymap — while it's open
      handleKeyDown: (_v, e) => cb.current.onMenuKey?.(e) ?? false,
      handlePaste: (_v, event): boolean => {
        const text = event.clipboardData?.getData("text/plain") ?? ""
        if (!/@\w+\("/.test(text) || !editor) return false
        // pasted text containing tokens → real chips, not literals. The
        // insert's own verdict decides — returning true on a failed/empty
        // insert would swallow the paste with nothing to show for it
        try {
          return editor.commands.insertContent(parseDraft(text).content)
        } catch {
          return false
        }
      },
      // chips are atoms — the default DOM serializer copies them as an
      // empty span, so a cut/paste would lose the mention entirely.
      // textBetween honors leafText → the wire token round-trips
      clipboardTextSerializer: (slice) =>
        slice.content.textBetween(0, slice.content.size, "\n"),
    },
    onUpdate: ({ editor }) => {
      const plain = serialize(editor)
      lastSync.current = plain
      cb.current.onChange(plain)
      cb.current.onTrigger(triggerAt(editor)?.query ?? null)
    },
    onSelectionUpdate: ({ editor }) => {
      cb.current.onTrigger(triggerAt(editor)?.query ?? null)
    },
  })

  /* external writes (Cmd+L token appends, send-clear) rebuild the doc
     — a self-edit is skipped because serialization already matches.
     Caret lands at the end: appends always target the tail. */
  useEffect(() => {
    if (!editor || value === lastSync.current) return
    editor.commands.setContent(parseDraft(value), { emitUpdate: false })
    lastSync.current = value
    editor.commands.setTextSelection(editor.state.doc.content.size)
  }, [editor, value])

  useImperativeHandle(
    ref,
    () => ({
      insertMention(m) {
        if (!editor) return
        const trig = triggerAt(editor)
        const range = trig
          ? { from: trig.from, to: trig.to }
          : {
              from: editor.state.selection.from,
              to: editor.state.selection.to,
            }
        editor
          .chain()
          .focus()
          .insertContentAt(range, [
            {
              type: "chatMention",
              attrs: {
                type: m.type,
                id: m.id,
                label: m.label ?? "",
                avatarSeed: m.avatarSeed ?? "",
                extra: m.extra ?? "",
              },
            },
            // a space after the chip so typing continues naturally
            { type: "text", text: " " },
          ])
          .run()
      },
      insertText(t) {
        editor?.chain().focus().insertContent(t).run()
      },
      getText() {
        return editor ? serialize(editor) : ""
      },
      focus() {
        editor?.commands.focus("end")
      },
    }),
    [editor]
  )

  return <EditorContent editor={editor} />
})
