/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Command palette — ⌘K.
 *
 * Plain text   -> file search across all workspace roots (debounced
 *                 backend query, basename-ranked like quick-open)
 * "> command"  -> action mode: everything the app can do
 *
 * Selecting a file reveals it in the explorer (expand ancestors +
 * select); commands run against the selected/first workspace folder.
 */

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import {
  Bot,
  File,
  FilePlus,
  Folder,
  FolderPlus,
  ListCollapse,
  Moon,
  Palette as PaletteIcon,
  RotateCcw,
  Save,
  Settings,
  Sun,
  SunMoon,
} from "lucide-react"
import {
  Command,
  CommandDialog,
  CommandInput,
  CommandEmpty,
  CommandGroup,
  CommandItem,
  CommandList,
  CommandSeparator,
  CommandShortcut,
} from "@/components/ui/command"
import { useExplorer, ROOT } from "@/stores/explorer"
import { api } from "@/lib/api"
import { fuzzyBest, fuzzyMatch, type FuzzyMatch } from "@/lib/fuzzy"
import { usePanes } from "@/stores/panes"
import { useWorkbench } from "@/lib/workbench"
import { saveTab } from "@/lib/editor-bridge"
import { useUi } from "@/stores/ui"
import { useTheme } from "@/components/theme-provider"
import { useResolvedMode } from "@/lib/appearance"
import { fileIcon } from "@/components/explorer/file-icons"
import { track } from "@/lib/posthog"

type Hit = { path: string; name: string; type: string; ws: string }

/* display-only: /Users/<me>/… or /home/<me>/… reads as ~/… */
const shortPath = (p: string) => p.replace(/^\/(?:Users|home)\/[^/]+/, "~")

/* Renders text with the fuzzy-matched characters emphasized — the
 * reason a result ranks the way it does stays visible. */
function Marked({ text, indices }: { text: string; indices?: number[] }) {
  if (!indices?.length) return <>{text}</>
  const hit = new Set(indices)
  return (
    <>
      {[...text].map((ch, i) => (
        <span key={i} className={hit.has(i) ? "font-bold underline" : undefined}>
          {ch}
        </span>
      ))}
    </>
  )
}

/** one row of a command entry — shared by command mode and the file
 * view's Commands/Quick-actions group */
function CommandRow({
  c,
  label,
  onPick,
}: {
  c: { icon: typeof File; label: string; hint?: string }
  label: FuzzyMatch | null
  onPick: () => void
}) {
  return (
    <CommandItem onSelect={onPick}>
      <span className="flex size-5 shrink-0 items-center justify-center rounded bg-muted">
        <c.icon className="size-3" />
      </span>
      <span>
        <Marked text={c.label} indices={label?.indices} />
      </span>
      {c.hint && (
        <CommandShortcut className="tracking-normal">{c.hint}</CommandShortcut>
      )}
    </CommandItem>
  )
}

export function CommandPalette() {
  const open = useUi((s) => s.paletteOpen)
  const setOpen = useUi((s) => s.setPaletteOpen)
  const workspaces = useExplorer((s) => s.workspaces)
  const activeTabId = usePanes((st) => {
    const pane = st.focused.editor ? st.panes[st.focused.editor] : undefined
    const a = pane?.tabs.find((t) => t.id === pane.active)
    return a?.kind === "file" ? a.id : null
  })
  const s = useExplorer
  const { theme, setTheme } = useTheme()
  /* the EFFECTIVE mode — theme can be "system", so theme === "dark"
   * alone offered "Switch to Dark Theme" on a system-dark desktop */
  const dark = useResolvedMode() === "dark"

  const [query, setQuery] = useState("")
  const [hits, setHits] = useState<Hit[]>([])
  const seq = useRef(0)
  const initTried = useRef(false)
  const commandMode = query.startsWith(">")
  const search = commandMode ? query.slice(1).trim() : query

  // Global keybindings: ⌘K / Ctrl+K toggles; Ctrl+Shift+P opens in command mode
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // ⌘S/Ctrl+S — editors bind their own save (canvas capture,
      // notebook keydown, Monaco command) and preventDefault before
      // this bubble listener runs, so this only fires where nothing
      // handled it. Without it the browser opens its Save Page dialog
      // whenever focus is outside an editor.
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === "s") {
        if (e.defaultPrevented || e.cancelBubble || e.repeat) return
        e.preventDefault()
        const st = usePanes.getState()
        const pane = st.focused.editor ? st.panes[st.focused.editor] : undefined
        const tab = pane?.tabs.find((t) => t.id === pane.active)
        if (tab?.kind === "file") void saveTab(tab.id)
        return
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault()
        setOpen(!useUi.getState().paletteOpen)
      }
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === "p") {
        e.preventDefault()
        setQuery(">")
        setOpen(true)
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [setOpen])

  // studio_control(open palette, {query}) — an agent seeds the query so
  // it can point the user at a command; consumed once on open
  useEffect(() => {
    if (!open) return
    const q = useUi.getState().paletteQuery
    if (q != null) {
      setQuery(q)
      useUi.getState().setPaletteQuery(null)
    }
  }, [open])

  // Palette can open before the explorer panel ever mounted — its
  // mount effect is what populates workspaces. Kick init once so ⌘K
  // searches real roots instead of an empty list (empty => no hits
  // and no way to open anything).
  useEffect(() => {
    if (open && !initTried.current && workspaces.length === 0) {
      initTried.current = true
      void useExplorer.getState().init()
    }
  }, [open, workspaces.length])

  // Debounced file search across all roots
  useEffect(() => {
    if (commandMode || !search) {
      setHits([])
      return
    }
    const id = ++seq.current
    const t = setTimeout(() => {
      void Promise.all(
        workspaces
          .filter((w) => !w.missing)
          .map((w) =>
            /* api.searchFiles attaches the Bearer token — a raw fetch
             * 401s on every authed backend and the catch used to eat it
             * silently, leaving a palette that never found anything */
            api
              .searchFiles(w.id, search, 50)
              .then((rows) => rows.map((r) => ({ ...r, ws: w.id })))
              .catch(() => [] as Hit[])
          )
      ).then((groups) => {
        if (id === seq.current) setHits(groups.flat())
      })
    }, 150)
    return () => clearTimeout(t)
  }, [search, commandMode, workspaces])

  const firstWs = workspaces[0]
  const sel = s.getState().selected
  const targetWs = sel?.ws ?? firstWs?.id
  const targetDir = sel
    ? sel.path.includes("/")
      ? sel.path.slice(0, sel.path.lastIndexOf("/"))
      : ROOT
    : ROOT

  const close = () => setOpen(false)
  const pickFile = (h: Hit) => {
    close()
    void s.getState().reveal(h.ws, h.path)
    if (h.type === "file")
      void useWorkbench.getState().openFile(h.ws, h.path, { pinned: true })
  }

  /* Re-rank across workspaces — backend returns substring + fuzzy
   * candidates per root; merge, score on the basename (path fallback),
   * drop non-matches, keep the top 30 globally. */
  const ranked = useMemo(() => {
    if (!search) return []
    return hits
      .map((h) => {
        const name = fuzzyMatch(search, h.name)
        const m = name ?? fuzzyMatch(search, h.path)
        return m ? { h, m, name } : null
      })
      .filter((x): x is { h: Hit; m: FuzzyMatch; name: FuzzyMatch | null } => x !== null)
      .sort((a, b) => b.m.score - a.m.score)
      .slice(0, 30)
  }, [hits, search])

  type Cmd = {
    icon: typeof File
    label: string
    hint?: string
    /** extra searchable words — "theme" finds "appearance" commands */
    keywords?: string
    /** show in the default view's Quick actions even without a query */
    quick?: boolean
    run: () => void
  }
  const commands = useMemo<Cmd[]>(
    () => [
      {
        icon: FilePlus,
        label: "New File",
        hint: "in selected folder",
        keywords: "create touch file",
        run: () => targetWs && s.getState().startCreate(targetWs, targetDir, "file"),
      },
      {
        icon: FolderPlus,
        label: "New Folder",
        hint: "in selected folder",
        keywords: "mkdir create directory folder",
        run: () => targetWs && s.getState().startCreate(targetWs, targetDir, "dir"),
      },
      {
        icon: FolderPlus,
        label: "Add Folder to Workspace",
        keywords: "open mount directory workspace root",
        run: () => useUi.getState().setAddFolderInput(true),
      },
      {
        icon: Save,
        label: "Save File",
        hint: "⌘S",
        keywords: "write disk persist",
        run: () => {
          if (activeTabId) void saveTab(activeTabId)
        },
      },
      {
        icon: RotateCcw,
        label: "Revert File",
        hint: "discard changes",
        keywords: "reset undo restore discard",
        run: () => {
          if (activeTabId) void useWorkbench.getState().revertFile(activeTabId)
        },
      },
      {
        icon: ListCollapse,
        label: "Collapse All Folders",
        keywords: "explorer tree fold close",
        run: () => {
          if (!targetWs) return
          useExplorer.setState((st) => ({
            expanded: new Set([...st.expanded].filter((k) => !k.startsWith(targetWs + " "))),
          }))
        },
      },
      {
        icon: dark ? Sun : Moon,
        label: dark ? "Switch to Light Theme" : "Switch to Dark Theme",
        hint: `now ${dark ? "dark" : "light"}${theme === "system" ? " (system)" : ""}`,
        keywords: "appearance mode dark light theme",
        run: () => setTheme(dark ? "light" : "dark"),
      },
      {
        icon: SunMoon,
        label: "Use System Theme",
        hint: theme === "system" ? "active" : undefined,
        keywords: "appearance mode auto dark light theme",
        run: () => setTheme("system"),
      },
      {
        icon: Bot,
        label: "New AI Agent",
        hint: "scheduled + event-driven",
        keywords: "create agent routine schedule watch automation",
        quick: true,
        run: () => useUi.getState().openAgents(true),
      },
      {
        icon: Bot,
        label: "Open Agents",
        hint: "routines that run for you",
        keywords: "agents routines list manage schedule",
        quick: true,
        run: () => useUi.getState().openAgents(false),
      },
      {
        icon: Settings,
        label: "Open Settings",
        hint: "⌘,",
        keywords: "preferences options config",
        run: () => useUi.getState().setSettingsOpen(true),
      },
    ],
    [targetWs, targetDir, theme, dark, setTheme, s, activeTabId]
  )

  /* fuzzy match on label + keyword aliases, ranked by score;
   * the label match's indices drive the highlight */
  const filteredCommands = useMemo(
    () =>
      commands
        .map((c) => {
          const label = fuzzyMatch(search, c.label)
          const best = fuzzyBest(search, [c.label, c.keywords])
          return best ? { c, label, best } : null
        })
        .filter(
          (x): x is { c: Cmd; label: FuzzyMatch | null; best: FuzzyMatch } =>
            x !== null,
        )
        .sort((a, b) => b.best.score - a.best.score),
    [commands, search]
  )

  /* file view also surfaces commands: while searching it shows fuzzy
   * matches, and with an empty query it pins the quick actions so the
   * palette isn't files-only on open */
  const viewCommands = useMemo(
    () => (search ? filteredCommands : filteredCommands.filter(({ c }) => c.quick)),
    [filteredCommands, search],
  )

  return (
    <CommandDialog
      open={open}
      onOpenChange={(v) => {
        setOpen(v)
        if (!v) setQuery("")
      }}
      title="Command Palette"
      description="Search files or run commands"
      className="top-[20%] sm:max-w-2xl translate-y-0"
    >
      <Command shouldFilter={false}>
        <CommandInput
          placeholder='Search files or commands — ">" for commands only'
          value={query}
          onValueChange={setQuery}
        />
        <CommandList>
        {!commandMode && (
          <>
            <CommandEmpty className="text-xs text-muted-foreground">
              {search
                ? `No matches for “${search}”.`
                : "No workspaces yet — add a folder to search files."}
            </CommandEmpty>
            {ranked.length > 0 && (
              <CommandGroup heading="Files">
                {ranked.map(({ h, name }) => (
                  <CommandItem
                    key={`${h.ws}:${h.path}`}
                    onSelect={() => pickFile(h)}
                  >
                    <span className="flex size-5 shrink-0 items-center justify-center rounded bg-muted">
                      {(() => {
                        const RowIcon =
                          h.type === "directory"
                            ? Folder
                            : fileIcon(h.name, "file")
                        return (
                          <RowIcon
                            className={`size-3 ${h.type === "directory" ? "text-primary/80" : ""}`}
                          />
                        )
                      })()}
                    </span>
                    <span className="truncate">
                      <Marked text={h.name} indices={name?.indices} />
                    </span>
                    <CommandShortcut
                      className="truncate tracking-normal"
                      title={h.path}
                    >
                      {h.path}
                    </CommandShortcut>
                  </CommandItem>
                ))}
              </CommandGroup>
            )}
            {!search && workspaces.length > 0 && (
              <CommandGroup heading="Workspaces">
                {workspaces.map((w) => (
                  <CommandItem
                    key={w.id}
                    onSelect={() => {
                      close()
                      useUi.getState().openItem("files")
                      void s.getState().reveal(w.id, ROOT)
                    }}
                  >
                    <span className="flex size-5 shrink-0 items-center justify-center rounded bg-muted">
                      <Folder className="size-3 text-primary/80" />
                    </span>
                    <span>{w.name}</span>
                    <CommandShortcut
                      className="truncate tracking-normal"
                      title={w.path}
                    >
                      {shortPath(w.path)}
                    </CommandShortcut>
                  </CommandItem>
                ))}
              </CommandGroup>
            )}
            {viewCommands.length > 0 && (
              <CommandGroup heading={search ? "Commands" : "Quick actions"}>
                {viewCommands.map(({ c, label }) => (
                  <CommandRow
                    key={c.label}
                    c={c}
                    label={label}
                    onPick={() => {
                      track("command_used", { command: c.label })
                      close()
                      c.run()
                    }}
                  />
                ))}
              </CommandGroup>
            )}
          </>
        )}
        {commandMode && (
          <>
            <CommandEmpty className="text-xs text-muted-foreground">
              No commands match “{search}”.
            </CommandEmpty>
            <CommandGroup heading="Commands">
              {filteredCommands.map(({ c, label }) => (
                <CommandRow
                  key={c.label}
                  c={c}
                  label={label}
                  onPick={() => {
                    track("command_used", { command: c.label })
                    close()
                    c.run()
                  }}
                />
              ))}
            </CommandGroup>
          </>
        )}
        <CommandSeparator />
        </CommandList>
      </Command>
      <div className="flex items-center gap-3 border-t bg-muted/30 px-3 py-1.5 text-[9px] text-muted-foreground">
        <span className="flex items-center gap-1">
          <PaletteIcon className="h-3 w-3" />
          <Kbd>⌘K</Kbd> toggle
        </span>
        <span><Kbd>{">"}</Kbd> commands</span>
        <span><Kbd>↑↓</Kbd> navigate</span>
        <span><Kbd>↵</Kbd> select</span>
      </div>
    </CommandDialog>
  )
}

/** footer keycap — same treatment as the mention menu's hints */
function Kbd({ children }: { children: ReactNode }) {
  return (
    <kbd className="rounded border border-border bg-background px-1 py-px font-sans">
      {children}
    </kbd>
  )
}
