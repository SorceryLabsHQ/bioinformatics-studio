/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* The composer's @-picker — a two-pane popup: categories on the left,
 * matching entries on the right (Sorcery Studio's @ menu,
 * adapted to Sorcery's plain-textarea composer). The parent textarea
 * owns the trigger state (@token under the caret) and forwards keys
 * through the imperative handle — the menu itself is dumb. */

import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useMemo,
  useState,
  type ReactNode,
} from "react"
import {
  Bot,
  CalendarClock,
  Database,
  FileText,
  Folder,
  Layers,
  Loader2,
  MessageSquare,
  Notebook,
  Play,
  Sparkles,
  SquareTerminal,
  Workflow,
  Wrench,
  type LucideIcon,
} from "lucide-react"
import { AgentAvatar } from "@/lib/avatar"
import { cn } from "@/lib/utils"
import { fileIcon } from "@/components/explorer/file-icons"
import type { MessageMeta } from "@/lib/api"

export type MentionCat =
  | "file"
  | "skill"
  | "tool"
  | "node"
  | "workflow"
  | "notebook"
  | "database"
  | "run"
  | "env"
  | "chat"
  | "agent"

export interface MentionEntry {
  cat: MentionCat
  /** meta.mentions type sent on the wire */
  type: NonNullable<MessageMeta["mentions"]>[number]["type"]
  id: string
  label: string
  /** right-aligned context — path, op list, status, … */
  hint?: string
  /** agent entries: the routine's agent-avatar seed — the row and
   *  the picked chip show its face instead of a generic glyph */
  avatarSeed?: string
}

type CatId = "all" | MentionCat

const CATS: { id: CatId; label: string; icon: LucideIcon }[] = [
  { id: "all", label: "All", icon: Layers },
  { id: "file", label: "Files", icon: Folder },
  { id: "agent", label: "Agents", icon: CalendarClock },
  { id: "skill", label: "Skills", icon: Sparkles },
  { id: "tool", label: "Tools", icon: Wrench },
  { id: "node", label: "Nodes", icon: Bot },
  { id: "workflow", label: "Workflows", icon: Workflow },
  { id: "notebook", label: "Notebooks", icon: Notebook },
  { id: "database", label: "Databases", icon: Database },
  { id: "run", label: "Runs", icon: Play },
  { id: "env", label: "Envs", icon: SquareTerminal },
  { id: "chat", label: "Chats", icon: MessageSquare },
]

export const CAT_ICON: Record<CatId, LucideIcon> = Object.fromEntries(
  CATS.map((c) => [c.id, c.icon])
) as Record<CatId, LucideIcon>

/** picked-badge icon by wire type (badges don't carry the picker cat) */
export const TYPE_ICON: Record<string, LucideIcon> = {
  file: FileText,
  agent: CalendarClock,
  tool: Wrench,
  skill: Sparkles,
  node: Bot,
  workflow: Workflow,
  notebook: Notebook,
  database: Database,
  run: Play,
  env: SquareTerminal,
  chat: MessageSquare,
  context: FileText,
}

/* a color per kind so the All view scans by icon before the label
 * registers — same hues the rest of the app assigns these domains */
const TYPE_TONE: Record<string, string> = {
  file: "text-sky-500",
  agent: "text-fuchsia-500",
  tool: "text-amber-500",
  skill: "text-violet-500",
  node: "text-emerald-500",
  workflow: "text-blue-500",
  notebook: "text-orange-500",
  database: "text-rose-500",
  run: "text-lime-600",
  env: "text-cyan-500",
  chat: "text-pink-500",
  context: "text-sky-500",
}

const PAGE = 30

export interface MentionMenuHandle {
  /** composer keydowns route here while open — true = consumed */
  key: (e: { key: string; shiftKey?: boolean }) => boolean
}

function matches(e: MentionEntry, q: string): boolean {
  if (!q) return true
  return (
    e.label.toLowerCase().includes(q) ||
    e.id.toLowerCase().includes(q) ||
    (e.hint ?? "").toLowerCase().includes(q)
  )
}

export const MentionMenu = forwardRef<
  MentionMenuHandle,
  {
    entries: MentionEntry[]
    /** catalog still in flight — show a loading row, never "no
     *  matches" for what is really "not arrived yet" */
    loading?: boolean
    query: string
    onPick: (e: MentionEntry) => void
  }
>(function MentionMenu({ entries, query, onPick, loading = false }, ref) {
  const [cat, setCat] = useState<CatId>("all")
  const [idx, setIdx] = useState(0)
  /* which pane owns ↑↓ — ←→ hops between the category list and the
     item list (the two-split navigation) */
  const [pane, setPane] = useState<"cats" | "items">("items")
  const q = query.trim().toLowerCase()

  const byCat = useMemo(() => {
    const m = new Map<MentionCat, MentionEntry[]>()
    for (const e of entries) {
      if (!matches(e, q)) continue
      const list = m.get(e.cat) ?? []
      list.push(e)
      m.set(e.cat, list)
    }
    return m
  }, [entries, q])

  /* the left pane is stable navigation: a category shows whenever it
     HAS entries, regardless of the query — the query only filters the
     right pane and the per-category counts. (Filtering the pane on
     matches made the selected category vanish mid-typing.) */
  const presentCats = useMemo(
    () => new Set(entries.map((e) => e.cat)),
    [entries]
  )
  const present = useMemo(
    () =>
      CATS.filter((c) =>
        c.id === "all"
          ? entries.length > 0
          : presentCats.has(c.id as MentionCat)
      ),
    [entries, presentCats]
  )

  /* the selected category is respected — a query that empties its
     list shows "no matches" in place; All is reached only by
     choosing it */
  const activeCat: CatId = present.some((c) => c.id === cat) ? cat : "all"

  const visible = useMemo(() => {
    if (activeCat === "all")
      return CATS.slice(1).flatMap(
        (c) => byCat.get(c.id as MentionCat) ?? []
      ).slice(0, PAGE)
    return (byCat.get(activeCat as MentionCat) ?? []).slice(0, PAGE)
  }, [activeCat, byCat])

  /* clamp instead of resetting — a shrinking list can't leave the
     selection pointing past the end */
  const sel = Math.min(idx, Math.max(0, visible.length - 1))

  const cycle = (d: 1 | -1) => {
    if (present.length === 0) return
    const i = present.findIndex((c) => c.id === activeCat)
    setCat(present[(Math.max(i, 0) + d + present.length) % present.length].id)
    setIdx(0)
  }

  useImperativeHandle(
    ref,
    () => ({
      key(e) {
        switch (e.key) {
          case "ArrowDown":
            if (pane === "cats") cycle(1)
            else setIdx((i) => Math.min(i + 1, Math.max(0, visible.length - 1)))
            return true
          case "ArrowUp":
            if (pane === "cats") cycle(-1)
            else setIdx((i) => Math.max(i - 1, 0))
            return true
          /* ←→ hops panes — at the outer edge it falls through so the
             caret can still move out of the @token and close the menu */
          case "ArrowLeft":
            if (pane !== "cats") {
              setPane("cats")
              return true
            }
            return false
          case "ArrowRight":
            if (pane !== "items") {
              setPane("items")
              setIdx(0)
              return true
            }
            return false
          case "Tab":
            cycle(e.shiftKey ? -1 : 1)
            return true
          case "Enter": {
            if (pane === "cats") {
              setPane("items")
              setIdx(0)
              return true
            }
            const item = visible[sel]
            if (!item) return false
            onPick(item)
            return true
          }
          default:
            return false
        }
      },
    }),
    [visible, sel, present, activeCat, pane, onPick]
  )

  /* keep the active row in view while arrow-keying */
  useEffect(() => {
    document
      .querySelector(`[data-mention-idx="${sel}"]`)
      ?.scrollIntoView({ block: "nearest" })
    document
      .querySelector(`[data-mention-cat="${activeCat}"]`)
      ?.scrollIntoView({ block: "nearest" })
  }, [sel, activeCat, visible.length])

  return (
    <div className="absolute bottom-full left-0 z-20 mb-1 w-[32rem] overflow-hidden rounded-lg border border-border bg-popover shadow-lg">
      {loading && entries.length === 0 ? (
        <div className="flex h-72 items-center justify-center gap-2 px-3 text-xs text-muted-foreground">
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          Loading…
        </div>
      ) : (
      <div className="flex">
        <div className="h-72 w-36 shrink-0 overflow-y-auto border-r border-border bg-muted/30 p-1">
          {present.map((c) => (
            <button
              key={c.id}
              data-mention-cat={c.id}
              onMouseDown={(e) => {
                e.preventDefault()
                setCat(c.id)
                setIdx(0)
                setPane("cats")
              }}
              className={cn(
                "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs font-medium",
                activeCat === c.id
                  ? pane === "cats"
                    ? "bg-accent text-foreground"
                    : "bg-accent/40 text-foreground"
                  : "text-muted-foreground hover:bg-accent/60 hover:text-foreground"
              )}
            >
              <c.icon className="h-3.5 w-3.5 shrink-0" />
              <span className="truncate" title={c.label}>
                {c.label}
              </span>
              {c.id !== "all" && (
                <span className="ml-auto shrink-0 rounded-full bg-muted px-1.5 py-px text-[9px] tabular-nums text-muted-foreground">
                  {byCat.get(c.id as MentionCat)?.length}
                </span>
              )}
            </button>
          ))}
        </div>
        <div className="h-72 flex-1 overflow-y-auto p-1">
          {visible.length === 0 && (
            <div className="flex h-full items-center justify-center gap-2 px-2 text-xs text-muted-foreground">
              {loading ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  Loading…
                </>
              ) : (
                "no matches"
              )}
            </div>
          )}
          {visible.map((e, i) => {
            /* file-backed mentions carry the path in id — resolve the
             * same glyph the explorer shows (.pptx/.pdf/.db …) */
            const Icon =
              e.type === "file" || e.type === "workflow" || e.type === "notebook"
                ? fileIcon(e.id, "file")
                : (TYPE_ICON[e.type] ?? FileText)
            return (
              <button
                key={`${e.type}:${e.id}`}
                data-mention-idx={i}
                title={e.hint ? `${e.label} — ${e.hint}` : e.label}
                onMouseDown={(ev) => {
                  ev.preventDefault()
                  onPick(e)
                }}
                className={cn(
                  "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs",
                  i === sel && pane === "items"
                    ? "bg-accent"
                    : "hover:bg-accent/60"
                )}
              >
                <span className="flex h-5 w-5 shrink-0 items-center justify-center overflow-hidden rounded bg-muted">
                  {e.type === "agent" ? (
                    <AgentAvatar name={e.avatarSeed || e.label} size={20} />
                  ) : (
                    <Icon
                      className={cn(
                        "h-3 w-3",
                        TYPE_TONE[e.type] ?? "text-muted-foreground"
                      )}
                    />
                  )}
                </span>
                <span className="truncate">{e.label}</span>
                {e.hint && (
                  <span className="ml-auto max-w-[45%] shrink-0 truncate text-[9px] text-muted-foreground/80">
                    {e.hint}
                  </span>
                )}
              </button>
            )
          })}
        </div>
      </div>
      )}
      <div className="flex items-center gap-2.5 border-t border-border bg-muted/30 px-2.5 py-1 text-[9px] text-muted-foreground">
        <span><Kbd>↑↓</Kbd> navigate</span>
        <span><Kbd>←→</Kbd> panes</span>
        <span><Kbd>⇥</Kbd> category</span>
        <span><Kbd>↵</Kbd> select</span>
        <span><Kbd>esc</Kbd> close</span>
      </div>
    </div>
  )
})

/** footer keycap — the glyph stands out from the action word so the
 *  hints parse as keys, not a run-on sentence */
function Kbd({ children }: { children: ReactNode }) {
  return (
    <kbd className="mr-0.5 rounded border border-border bg-background px-1 py-px font-sans">
      {children}
    </kbd>
  )
}
