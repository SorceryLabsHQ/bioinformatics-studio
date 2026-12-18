/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import {
  FileText,
  Loader2,
  Mic,
  MicOff,
  Paperclip,
  Plus,
  SendHorizonal,
  Square,
  X,
} from "lucide-react"
import { cn } from "@/lib/utils"
import {
  api,
  type AgentAttachment,
  type FileStat,
  type MessageMeta,
} from "@/lib/api"
import {
  collectDroppedFiles,
  hasOsFiles,
  snapshotDroppedEntries,
} from "@/lib/fs-drop"
import { useExplorer } from "@/stores/explorer"
import { MENTION_RE, type Mention } from "@/lib/mentions"
import { SYSTEM_NODES, nodeDef } from "@/components/editor/canvas/model/registry"
import { useCanvas } from "@/components/editor/canvas/store"
import { usePanes } from "@/stores/panes"
import { ChatComposer, type ChatComposerHandle } from "./chat-composer"
import {
  AttachmentViewer,
  type AttachmentPreview,
} from "./attachment-viewer"
import { molExtFor } from "@/lib/mol"
import { isTextish } from "@/lib/textfile"
import { MolGlyph } from "./mol-glyph"
import {
  MentionMenu,
  type MentionCat,
  type MentionEntry,
  type MentionMenuHandle,
} from "./mention-menu"
import { TierAdvisory } from "./tier-advisory"

export type { Mention }

/* file extension → picker category (+ the wire type the mention
   carries) — .nbk/.nbook/.runbook/.db files sort under their domain
   cats instead of drowning in Files */
const FILE_CAT: [RegExp, MentionCat, Mention["type"]][] = [
  [/\.runbook$/i, "workflow", "workflow"],
  [/\.(nbk|nbook)$/i, "notebook", "notebook"],
  [/\.(db|sqlite3?|duckdb)$/i, "database", "database"],
]

function fileCat(path: string): { cat: MentionCat; type: Mention["type"] } {
  for (const [re, cat, type] of FILE_CAT) if (re.test(path)) return { cat, type }
  return { cat: "file", type: "file" }
}

function collectFiles(node: FileStat, out: MentionEntry[]) {
  if (node.type === "file") {
    const { cat, type } = fileCat(node.path)
    out.push({ cat, type, id: node.path, label: node.name, hint: node.path })
  }
  for (const c of node.children ?? []) collectFiles(c, out)
}

/** optional source — the backend call may be absent (older server,
   mocked api) or fail; a missing category is better than a dead
   picker */
async function opt<T>(p: Promise<T> | undefined): Promise<T | null> {
  if (!p) return null
  try {
    return await p
  } catch {
    return null
  }
}

/* the catalog is shared module-wide — every docked chat mounts its own
 * ChatInput, so the workspace trees + backend round-trips are deduped
 * into one in-flight fetch and reused for a short window instead of
 * once per component. Re-fetching after TTL keeps stale entries on
 * screen while the refresh lands — no empty-menu flash. */
let itemsCache: { key: string; at: number; p: Promise<MentionEntry[]> } | null =
  null
const ITEMS_TTL = 30_000

async function collectMentionItems(
  workspaces: { id: string; missing?: boolean }[]
): Promise<MentionEntry[]> {
  const out: MentionEntry[] = SYSTEM_NODES.filter((d) => !d.hidden).map((d) => ({
    cat: "node",
    type: "node",
    id: d.ref,
    label: d.title,
    hint: `node type · ${d.description}`,
  }))
  /* live canvas nodes — an instance mention is "path#nodeId" so the
   * agent can canvas_read(scope=node) it without hunting files */
  const canvasDocs = useCanvas.getState().docs
  for (const pane of Object.values(usePanes.getState().panes))
    for (const t of pane.tabs) {
      if (t.kind !== "file" || !t.path || !/\.(runbook|blueprint)$/.test(t.path))
        continue
      for (const n of canvasDocs[t.id]?.model.nodes ?? [])
        out.push({
          cat: "node",
          type: "node",
          id: `${t.path}#${n.id}`,
          label: n.label ?? nodeDef(n.ref)?.title ?? n.ref,
          hint: `${t.path} · ${n.ref}`,
        })
    }
  const [remote, runs, envs, chats, ...trees] = await Promise.all([
    opt(api.agentMentions?.()),
    opt(api.runs?.()),
    opt(api.pkgEnvs?.()),
    opt(api.agentSessions?.()),
    ...workspaces
      .filter((ws) => !ws.missing)
      .map((ws) => opt(api.tree(ws.id, "", 4))),
  ])
  for (const t of trees) if (t) collectFiles(t, out)
  for (const t of remote?.tools ?? [])
    out.push({
      cat: "tool", type: "tool", id: t.name,
      label: t.name, hint: t.description,
    })
  for (const s of remote?.skills ?? [])
    if (s.enabled)
      out.push({
        cat: "skill", type: "skill", id: s.name,
        label: s.name, hint: s.description,
      })
  /* callable agents — picking one sends a type:"agent" mention,
   * which fires the routine's chat_mention hook on the backend.
   * Disabled routines still list (hinted) so the category is
   * discoverable; enabled sort first */
  for (const a of [...(remote?.routines ?? [])].sort(
    (x, y) => Number(y.enabled) - Number(x.enabled)
  ))
    out.push({
      cat: "agent", type: "agent", id: a.id,
      label: a.name,
      hint: a.enabled ? `${a.trigger_kind} agent` : "disabled agent",
      avatarSeed: a.avatar_seed ?? undefined,
    })
  for (const d of remote?.dbs ?? [])
    out.push({
      cat: "database", type: "database", id: d.name,
      label: d.name, hint: d.ops.join(", "),
    })
  for (const r of runs?.runs.slice(0, 30) ?? [])
    out.push({
      cat: "run", type: "run", id: r.id,
      label: r.title || r.id, hint: r.status,
    })
  for (const e of envs?.envs ?? [])
    out.push({
      cat: "env", type: "env", id: e.id,
      label: e.name, hint: e.manager,
    })
  for (const s of chats?.sessions.slice(0, 30) ?? [])
    out.push({
      cat: "chat", type: "chat", id: s.id,
      label: s.title || "untitled", hint: s.model ?? undefined,
    })
  return out
}

function fetchMentionItems(
  workspaces: { id: string; missing?: boolean }[]
): Promise<MentionEntry[]> {
  const key = workspaces.map((w) => w.id).join(",")
  if (itemsCache?.key === key && Date.now() - itemsCache.at < ITEMS_TTL)
    return itemsCache.p
  const p = collectMentionItems(workspaces)
  itemsCache = { key, at: Date.now(), p }
  return p
}

/* SpeechRecognition isn't in the DOM lib — feature-detect it. */
interface SpeechRec {
  lang: string
  interimResults: boolean
  onresult: ((e: unknown) => void) | null
  onend: (() => void) | null
  onerror: (() => void) | null
  start: () => void
  stop: () => void
}
type SR = new () => SpeechRec
interface SREvent {
  results: { [k: number]: { [k: number]: { transcript: string } } }
}
const SpeechRecognitionCtor: SR | undefined = (
  window as unknown as { SpeechRecognition?: SR; webkitSpeechRecognition?: SR }
).SpeechRecognition ??
(window as unknown as { webkitSpeechRecognition?: SR }).webkitSpeechRecognition

/** a file the user picked — the upload resolves to the attachment
 *  dict the backend minted (or an error string); image picks carry an
 *  objectURL thumbnail until the chip is removed */
type Pending = {
  key: string
  name: string
  att?: AgentAttachment
  err?: string
  pct: number
  /** server-side extraction percentage, streamed back as ndjson
   *  stage events while the extractor runs (pdf pages report real %);
   *  undefined until the upload finishes and extraction starts */
  xpct?: number
  /** objectURL preview for kinds the viewer can render
   *  (image, pdf, molecular structures) */
  url?: string
  pdf?: boolean
  /** ngl loader ext when the file is a molecular structure */
  mol?: string | null
  /** plain-text preview (md renders as markdown in the viewer) */
  textish?: boolean
}

let pendingSeq = 0

export function ChatInput({
  draft,
  sending,
  running,
  onDraft,
  onSend,
  onStop,
  freeModel,
  controls,
}: {
  draft: string
  sending: boolean
  /** a turn is in-flight on the backend — the send button becomes
   *  stop (streaming outlives the POST 'sending' window) */
  running?: boolean
  onDraft: (text: string) => void
  onSend: (text: string, meta: MessageMeta) => void
  onStop?: () => void
  /** selected model's name when it is free-tier — drives the
   *  interpretation advisory; null/undefined hides it */
  freeModel?: string | null
  /** composer bottom-left — mode/model pickers and future actions */
  controls?: ReactNode
}) {
  const composerRef = useRef<ChatComposerHandle>(null)
  const menuRef = useRef<MentionMenuHandle>(null)
  const workspaces = useExplorer((s) => s.workspaces)
  const [items, setItems] = useState<MentionEntry[] | null>(null)
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState("")
  const [listening, setListening] = useState(false)
  const recRef = useRef<SpeechRec | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  const [pending, setPending] = useState<Pending[]>([])
  /* OS-file drag affordance — enter/leave fire per child element, so a
   * depth counter keeps the ring lit while the pointer crosses nested
   * nodes instead of flickering */
  const [dragging, setDragging] = useState(false)
  const [preview, setPreview] = useState<AttachmentPreview | null>(null)
  const dragDepth = useRef(0)

  /* prefetch the catalog on mount — the picker used to wait for the
   * first @ keystroke and flash an empty menu while workspace trees +
   * the backend catalog loaded. Shared via fetchMentionItems, so a
   * second composer mounts warm. wsKey re-fetches when the workspace
   * set changes. */
  const wsKey = workspaces.map((w) => w.id).join(",")
  useEffect(() => {
    let live = true
    void fetchMentionItems(workspaces).then(
      (out) => void (live && setItems(out))
    )
    return () => {
      live = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- workspaces tracked via wsKey
  }, [wsKey])

  /* the composer reports the live @query (or null) as the caret
     moves — driving the menu's open state and filtering. The trigger
     also refreshes a stale (past-TTL) cache in place. */
  const onTrigger = (q: string | null) => {
    if (q === null) {
      setOpen(false)
      return
    }
    setQuery(q)
    setOpen(true)
    void fetchMentionItems(workspaces).then((out) => setItems(out))
  }

  /* menu gets first claim on keys while open; Esc always closes */
  const onMenuKey = (e: KeyboardEvent) => {
    if (!open) return false
    if (e.key === "Escape") {
      setOpen(false)
      return true
    }
    return menuRef.current?.key(e) ?? false
  }

  /* picked mentions are derived — the tokens live IN the draft at
     their insertion points; resolving a label via the loaded entries,
     falling back to the id's basename */
  const picked = useMemo(() => {
    const seen = new Set<string>()
    const out: Mention[] = []
    for (const m of draft.matchAll(MENTION_RE)) {
      const key = `${m[1]}:${m[2]}`
      if (seen.has(key)) continue
      seen.add(key)
      const hit = items?.find((e) => e.type === m[1] && e.id === m[2])
      out.push({
        type: m[1] as Mention["type"],
        id: m[2],
        label:
          hit?.label ??
          (m[2].includes("/") ? (m[2].split("/").pop() ?? m[2]) : m[2]),
      })
    }
    return out
  }, [draft, items])

  /* a pick replaces the live @query with an inline chip at the caret —
     the serialized draft carries the @type("id") token in place */
  const pick = (item: MentionEntry) => {
    composerRef.current?.insertMention({
      type: item.type,
      id: item.id,
      label: item.label,
      avatarSeed: item.avatarSeed,
    })
    setOpen(false)
  }

  const attach = (files: FileList | File[] | null) => {
    if (!files?.length) return
    for (const f of Array.from(files)) {
      const key = `p${++pendingSeq}`
      const pdf =
        f.type === "application/pdf" || /\.pdf$/i.test(f.name)
      const mol = molExtFor(f.name)
      const textish = !mol && isTextish(f.name, f.type)
      const url =
        f.type.startsWith("image/") || pdf || mol || textish
          ? URL.createObjectURL(f)
          : undefined
      setPending((ps) => [
        ...ps,
        { key, name: f.name, pct: 0, url, pdf, mol, textish },
      ])
      api
        .agentUpload(
          f,
          (loaded, total) =>
            setPending((ps) =>
              ps.map((p) =>
                p.key === key
                  ? {
                      ...p,
                      pct: total ? Math.round((loaded / total) * 100) : 0,
                    }
                  : p
              )
            ),
          (_stage, xpct) =>
            setPending((ps) =>
              ps.map((p) => (p.key === key ? { ...p, xpct } : p))
            )
        )
        .then((att) =>
          setPending((ps) =>
            ps.map((p) => (p.key === key ? { ...p, att, pct: 100 } : p))
          )
        )
        .catch((e) =>
          setPending((ps) =>
            ps.map((p) =>
              p.key === key
                ? { ...p, err: e instanceof Error ? e.message : "upload failed" }
                : p
            )
          )
        )
    }
    if (fileRef.current) fileRef.current.value = ""
  }

  /* OS drag & drop onto the composer — the app's window-level deny
   * prevents navigation only when no target handles it, so these
   * handlers must preventDefault themselves. Dropped folders flatten
   * to their file contents (same walker as the explorer). */
  const onDrop = (e: React.DragEvent) => {
    if (!hasOsFiles(e)) return
    e.preventDefault()
    dragDepth.current = 0
    setDragging(false)
    const entries = snapshotDroppedEntries(e.dataTransfer)
    void collectDroppedFiles(entries).then((dropped) =>
      attach(dropped.map((d) => d.file))
    )
  }

  /* Cmd+V files — screenshots land as clipboardData.files; an empty
   *   file list means plain text and passes through to the composer.
   *   A paste that lands on a chip/button inside the box never reaches
   *   the editor's own listener — forward its text so it can't die. */
  const onPaste = (e: React.ClipboardEvent) => {
    const files = e.clipboardData?.files
    const text = e.clipboardData?.getData("text/plain") ?? ""
    const inEditor = !!(e.target as HTMLElement).closest?.(
      "[data-chat-composer]"
    )
    if (files?.length) attach(Array.from(files))
    if (!inEditor) {
      if (text) composerRef.current?.insertText(text)
      e.preventDefault()
      return
    }
    if (files?.length) e.preventDefault()
  }

  const send = () => {
    /* the doc is the truth the user sees — if a draft sync ever lags
     * (the store write is one-way), the visible text still sends */
    const text = (draft.trim() ? draft : (composerRef.current?.getText() ?? "")).trim()
    // attachments alone can carry a message — the backend composes
    // their extract block into the stored body
    const done = pending.filter((p) => p.att).map((p) => p.att!)
    if ((!text && !done.length) || sending) return
    // mentions ride twice: literal @type("id") tokens in the body the
    // model reads in place, and meta for the session-context list
    const skills = picked
      .filter((m) => m.type === "skill")
      .map((m) => m.id)
    onSend(text, {
      ...(picked.length ? { mentions: picked } : {}),
      ...(skills.length ? { skills } : {}),
      ...(done.length ? { attachments: done } : {}),
    })
    // settled + failed chips clear with the send; in-flight uploads
    // stay so they can ride the NEXT message
    setPending((ps) => {
      ps.filter((p) => p.att || p.err).forEach((p) => {
        if (p.url) URL.revokeObjectURL(p.url)
      })
      return ps.filter((p) => !p.att && !p.err)
    })
    setOpen(false)
  }

  // the + button inserts the mention trigger at the caret — the
  // composer's trigger detection opens the picker from there
  const addMention = () => {
    const ed = composerRef.current
    if (!ed) return
    ed.insertText(draft && !/\s$/.test(draft) ? " @" : "@")
  }

  const toggleMic = () => {
    if (!SpeechRecognitionCtor) return
    if (listening) {
      recRef.current?.stop()
      return
    }
    const rec = new SpeechRecognitionCtor()
    rec.lang = "en-US"
    rec.interimResults = false
    rec.onresult = (e) => {
      const t = (e as SREvent).results[0]?.[0]?.transcript
      if (t) onDraft(draft + (draft.endsWith(" ") || !draft ? "" : " ") + t)
    }
    rec.onend = rec.onerror = () => setListening(false)
    recRef.current = rec
    rec.start()
    setListening(true)
  }

  return (
    <div className="border-t border-border px-2 pb-2 pt-1.5">
      <div
        className={cn(
          "relative rounded-md border border-input bg-transparent transition-shadow focus-within:ring-1 focus-within:ring-ring",
          dragging && "border-primary ring-2 ring-primary/50"
        )}
        onDragEnter={(e) => {
          if (!hasOsFiles(e)) return
          e.preventDefault()
          dragDepth.current++
          setDragging(true)
        }}
        onDragOver={(e) => {
          if (hasOsFiles(e)) e.preventDefault()
        }}
        onDragLeave={() => {
          if (--dragDepth.current <= 0) {
            dragDepth.current = 0
            setDragging(false)
          }
        }}
        onDrop={onDrop}
        onPaste={onPaste}
        /* clicks in the box's padding/gaps still focus the editor —
         * without this a Cmd+V after clicking below the text line goes
         * nowhere because the contenteditable never had focus */
        onMouseDown={(e) => {
          const t = e.target as HTMLElement
          if (t.closest("button,input,a,[contenteditable]")) return
          composerRef.current?.focus()
        }}
      >
        <TierAdvisory model={freeModel ?? null} draft={draft} />
        {open && (
          <MentionMenu
            ref={menuRef}
            entries={items ?? []}
            loading={items === null}
            query={query}
            onPick={pick}
          />
        )}
        {/* attachment chips — one per picked file; images and pdfs
            show a thumbnail tile (click → full preview), others a
            named badge; pct while uploading, extraction % while the
            server-side extractor runs, error text on rejection */}
        {pending.length > 0 && (
          <div className="flex flex-wrap gap-1 px-2 pt-2">
            {pending.map((p) =>
              !p.err && p.url ? (
                <span
                  key={p.key}
                  title={`${p.name} — ${p.att?.path ?? "uploading"}`}
                  className="relative flex flex-col items-center rounded border border-border/50"
                >
                  <button
                    type="button"
                    aria-label={`preview ${p.name}`}
                    onClick={() =>
                      setPreview({
                        src: p.url!,
                        name: p.name,
                        kind: p.pdf
                          ? "pdf"
                          : p.mol
                            ? "mol"
                            : p.textish
                              ? "text"
                              : "image",
                        ext: p.mol ?? undefined,
                      })
                    }
                    className="cursor-zoom-in"
                  >
                    {p.pdf ? (
                      <span
                        className={cn(
                          "flex h-9 w-9 flex-col items-center justify-center rounded bg-red-500/10",
                          !p.att && "opacity-60"
                        )}
                      >
                        <FileText className="h-4 w-4 text-red-500" />
                        <span className="text-[6px] font-bold leading-tight text-red-500">
                          PDF
                        </span>
                      </span>
                    ) : p.mol ? (
                      <span
                        className={cn(
                          "flex h-9 w-9 flex-col items-center justify-center rounded bg-emerald-500/10",
                          !p.att && "opacity-60"
                        )}
                      >
                        <MolGlyph className="h-4 w-4 text-emerald-500" />
                        <span className="text-[6px] font-bold uppercase leading-tight text-emerald-500">
                          {p.mol === "sdf" && p.name.endsWith(".mol")
                            ? "MOL"
                            : p.mol}
                        </span>
                      </span>
                    ) : p.textish ? (
                      <span
                        className={cn(
                          "flex h-9 w-9 flex-col items-center justify-center rounded bg-sky-500/10",
                          !p.att && "opacity-60"
                        )}
                      >
                        <FileText className="h-4 w-4 text-sky-500" />
                        <span className="text-[6px] font-bold uppercase leading-tight text-sky-500">
                          {p.name.split(".").pop()?.slice(0, 4)}
                        </span>
                      </span>
                    ) : (
                      <img
                        src={p.url}
                        alt={p.name}
                        className={cn(
                          "h-9 w-9 rounded object-cover",
                          !p.att && "opacity-60"
                        )}
                      />
                    )}
                  </button>
                  <span className="max-w-12 truncate px-0.5 text-[7px] leading-tight text-muted-foreground">
                    {p.name}
                  </span>
                  {!p.att && (
                    <span className="pointer-events-none absolute inset-x-0 top-0 flex h-9 items-center justify-center">
                      {p.xpct != null ? (
                        <span className="rounded bg-background/85 px-1 text-[7px] font-semibold tabular-nums">
                          {p.xpct}%
                        </span>
                      ) : (
                        <Loader2 className="h-3.5 w-3.5 animate-spin text-foreground" />
                      )}
                    </span>
                  )}
                  <button
                    aria-label={`remove ${p.name}`}
                    onClick={() =>
                      setPending((ps) => {
                        URL.revokeObjectURL(p.url!)
                        return ps.filter((x) => x.key !== p.key)
                      })
                    }
                    className="absolute -right-1.5 -top-1.5 flex h-4 w-4 items-center justify-center rounded-full bg-muted text-muted-foreground shadow-sm hover:text-foreground"
                  >
                    <X className="h-2.5 w-2.5" />
                  </button>
                </span>
              ) : (
                <span
                  key={p.key}
                  title={p.err ?? p.att?.path ?? p.name}
                  className={cn(
                    "flex max-w-44 items-center gap-1 rounded bg-muted/70 px-1.5 py-0.5 text-[10px] text-muted-foreground",
                    p.err && "bg-destructive/15 text-destructive"
                  )}
                >
                  {!p.att && !p.err ? (
                    <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
                  ) : (
                    <FileText className="h-3 w-3 shrink-0" />
                  )}
                  <span className="truncate">
                    {p.err ? `${p.name} — ${p.err}` : p.name}
                  </span>
                  {!p.att && !p.err && (p.xpct ?? p.pct) > 0 && (
                    <span className="shrink-0 tabular-nums">
                      {p.xpct ?? p.pct}%
                    </span>
                  )}
                  <button
                    aria-label={`remove ${p.name}`}
                    onClick={() =>
                      setPending((ps) => ps.filter((x) => x.key !== p.key))
                    }
                    className="shrink-0 rounded-full hover:text-foreground"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </span>
              )
            )}
          </div>
        )}
        {/* rich composer — mention chips are inline atoms; the draft
            stays a plain string with @type("id") tokens in place */}
        <ChatComposer
          ref={composerRef}
          value={draft}
          onChange={onDraft}
          onTrigger={onTrigger}
          onSend={send}
          onMenuKey={onMenuKey}
        />
        {/* bottom row — mention + actions; armed-context controls
            live BELOW the box (Local ⌄ Agent ⌄ style), not inside it */}
        <div className="flex items-center gap-1.5 px-2 pb-2">
          <button
            aria-label="add mention"
            title="Mention a file or tool (@)"
            onClick={addMention}
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-border/70 text-muted-foreground transition-colors hover:border-border hover:bg-accent/60 hover:text-foreground"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
          <button
            aria-label="attach files"
            title="Attach a file (pdf, image, docx, data…)"
            onClick={() => fileRef.current?.click()}
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-border/70 text-muted-foreground transition-colors hover:border-border hover:bg-accent/60 hover:text-foreground"
          >
            <Paperclip className="h-3.5 w-3.5" />
          </button>
          <input
            ref={fileRef}
            type="file"
            multiple
            hidden
            onChange={(e) => attach(e.target.files)}
          />
          <div className="ml-auto flex items-center gap-1">
            <button
              aria-label={listening ? "stop dictation" : "dictate"}
              title={
                SpeechRecognitionCtor
                  ? listening
                    ? "Stop"
                    : "Dictate"
                  : "Speech recognition unavailable"
              }
              disabled={!SpeechRecognitionCtor}
              onClick={toggleMic}
              className={cn(
                "flex h-6 w-6 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-30",
                listening && "text-destructive"
              )}
            >
              {listening ? (
                <MicOff className="h-3.5 w-3.5" />
              ) : (
                <Mic className="h-3.5 w-3.5" />
              )}
            </button>
            {running ? (
              <button
                aria-label="stop generation"
                title="Stop"
                onClick={onStop}
                className="flex h-6 w-6 items-center justify-center rounded-full bg-destructive text-destructive-foreground transition-colors hover:bg-destructive/90"
              >
                <Square className="h-3 w-3" fill="currentColor" />
              </button>
            ) : (
              <button
                aria-label="send"
                title="Send"
                onClick={send}
                disabled={
                  sending || (!draft.trim() && !pending.some((p) => p.att))
                }
                className="flex h-6 w-6 items-center justify-center rounded-full bg-primary text-primary-foreground transition-colors hover:bg-primary/90 disabled:bg-muted disabled:text-muted-foreground disabled:opacity-60"
              >
                {sending ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <SendHorizonal className="h-3.5 w-3.5" />
                )}
              </button>
            )}
          </div>
        </div>
      </div>
      {controls && (
        <div className="mt-1.5 flex items-center gap-1.5 px-0.5">
          {controls}
        </div>
      )}
      <AttachmentViewer
        preview={preview}
        onClose={() => setPreview(null)}
      />
    </div>
  )
}
