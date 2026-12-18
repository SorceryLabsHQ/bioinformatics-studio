/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Runbook settings — doc-level .runbook fields (name, meta, env) that
 * serialize into the file itself. Edits commit on blur/Enter and write
 * straight through to the file on disk. Layout mirrors the app's
 * SettingsDialog: left nav + h3/description sections on the right. */

import { useEffect, useState } from "react"
import {
  FileText,
  FlaskConical,
  Info,
  Map as MapIcon,
  RotateCcw,
  SquareTerminal,
} from "lucide-react"
import {
  Dialog,
  DialogContent,
  DialogTitle,
} from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import { saveTab } from "@/lib/editor-bridge"
import { api, ApiError } from "@/lib/api"
import { toast } from "sonner"
import { cn } from "@/lib/utils"
import { useCanvas } from "./store"
import { PythonEnvSelect } from "./python-env-select"
import { usePanes, type PaneTab } from "@/stores/panes"
import { useWorkbench, fileTabId } from "@/lib/workbench"
import { baseName, joinRel, parentDir, useExplorer } from "@/stores/explorer"

/* Enter blurs → commits; blur alone commits. Nothing applies per
 * keystroke, so a half-typed name never becomes an undo step. */
const commitKeys = {
  onKeyDown: (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") (e.target as HTMLInputElement).blur()
  },
}

const NAV = [
  { id: "metadata", icon: FileText, label: "Metadata" },
  { id: "environment", icon: SquareTerminal, label: "Environment" },
  { id: "canvas", icon: MapIcon, label: "Canvas" },
  { id: "experimental", icon: FlaskConical, label: "Experimental" },
  { id: "details", icon: Info, label: "Details" },
] as const

type Section = (typeof NAV)[number]["id"]

export function RunbookSettingsDialog({
  tab,
  open,
  onOpenChange,
}: {
  tab: PaneTab
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const doc = useCanvas((s) => s.docs[tab.id])
  const model = doc?.model
  const [section, setSection] = useState<Section>("metadata")
  const [name, setName] = useState("")
  const [author, setAuthor] = useState("")
  const [description, setDescription] = useState("")
  const [tags, setTags] = useState("")

  /* the file's name on disk IS the runbook's name — the field shows
   * the basename (sans .runbook) and committing renames the file. */
  const fileBase = (tab.path ? baseName(tab.path) : "").replace(/\.runbook$/i, "")

  // snapshot on open — commits are on blur so mid-edit values can't be
  // clobbered by canvas churn (ops rebuild doc.model constantly)
  useEffect(() => {
    if (!open || !model) return
    setName(fileBase)
    setAuthor(String(model.meta.author ?? ""))
    setDescription(String(model.meta.description ?? ""))
    setTags((model.meta.tags ?? []).join(", "))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  if (!doc || !model) return null

  /* every commit writes through to the .runbook on disk — these ARE
   * file settings, so a change left sitting in a dirty buffer would
   * surprise anyone who opens the file elsewhere */
  const persist = () => void saveTab(tab.id)

  const commitName = async () => {
    const base = name.trim().replace(/\.runbook$/i, "").replace(/[/\\]/g, "")
    const cur = fileBase
    if (!base || base === cur || !tab.ws || !tab.path) {
      setName(cur)
      return
    }
    const dst = joinRel(parentDir(tab.path), `${base}.runbook`)
    const newId = fileTabId(tab.ws, dst)
    try {
      // internal name rides the same file — keep the two in lockstep
      if (model.name !== base)
        useCanvas.getState().apply(tab.id, [{ op: "rename", name: base }])
      await saveTab(tab.id) // flush the buffer to the old path first
      await api.movePath(tab.ws, tab.path, dst)
    } catch (e) {
      toast.error(
        e instanceof ApiError && e.status === 409
          ? `${base}.runbook already exists`
          : `Couldn't rename: ${e instanceof Error ? e.message : String(e)}`
      )
      setName(cur)
      return
    }
    /* retarget every tabId-keyed store BEFORE the fs watcher can see a
     * bare delete — it would close a clean tab sitting on the dead path */
    usePanes.getState().retargetTab(tab.id, {
      id: newId,
      title: `${base}.runbook`,
      path: dst,
    })
    useWorkbench.getState().retargetFile(tab.id, newId)
    useCanvas.getState().retarget(tab.id, newId)
    void useExplorer.getState().refresh(tab.ws, parentDir(tab.path))
  }

  const commitMeta = (key: string, value: unknown, display: string) => {
    const cur = model.meta[key]
    const curDisplay = Array.isArray(cur) ? cur.join(", ") : String(cur ?? "")
    if (curDisplay !== display) {
      useCanvas.getState().setDocMeta(tab.id, { [key]: value })
      persist()
    }
  }
  const commitTags = () => {
    const list = tags.split(",").map((t) => t.trim()).filter(Boolean)
    commitMeta("tags", list, tags)
  }

  /* everything except the filename — that's disk identity, not a
   * setting: meta clears, env block drops, canvas/experimental flags
   * go back to their defaults. One save commits the batch. */
  const resetDefaults = () => {
    const s = useCanvas.getState()
    s.setDocMeta(tab.id, { author: "", description: "", tags: [] })
    s.setDocEnv(tab.id, null)
    s.setDocHints(tab.id, { experimental: false, minimap: true })
    setAuthor("")
    setDescription("")
    setTags("")
    persist()
    toast.success("Runbook settings reset")
  }

  const experimental = model.schema_hints?.experimental === true
  const rune = (model.schema_hints?.rune ?? {}) as {
    enabled?: boolean
    on_drop?: boolean
    on_click?: boolean
    top_k?: number
  }
  const setRune = (patch: Record<string, unknown>) => {
    useCanvas.getState().setDocHints(tab.id, { rune: { ...rune, ...patch } })
    persist()
  }
  const execMode = String(model.schema_hints?.execution_mode ?? "dag")
  const info: [string, string][] = [
    ["id", model.id],
    ["file", tab.path ?? "—"],
    ["format", `${model.format} v${model.format_version}`],
    ["execution", execMode],
    ["created", model.meta.created ? new Date(model.meta.created).toLocaleString() : "—"],
    ["modified", model.meta.modified ? new Date(model.meta.modified).toLocaleString() : "—"],
    ["graph", `${model.nodes.length} nodes · ${model.edges.length} edges`],
  ]

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="h-[60vh] w-[60vw] max-w-[60vw] gap-0 overflow-hidden p-0 sm:max-w-[60vw]">
        <DialogTitle className="sr-only">Runbook settings</DialogTitle>
        <div className="flex h-full">
          <nav className="w-48 shrink-0 border-r border-border bg-card p-2">
            <div className="px-2 py-1.5 text-xs font-medium text-muted-foreground">
              Runbook settings
            </div>
            {NAV.map(({ id, icon: Icon, label }) => (
              <button
                key={id}
                onClick={() => setSection(id)}
                className={cn(
                  "flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground",
                  section === id && "bg-accent text-foreground"
                )}
              >
                <Icon className="h-4 w-4" />
                <span className="flex-1 text-left">{label}</span>
              </button>
            ))}
          </nav>
          <div className="flex-1 overflow-auto p-6">
            {section === "metadata" ? (
              <div className="space-y-8">
                <section>
                  <h3 className="mb-3 text-sm font-medium">Name</h3>
                  <p className="mb-4 text-xs text-muted-foreground">
                    The runbook's file name — committing renames the .runbook on disk
                  </p>
                  <div className="flex max-w-md items-center gap-2">
                    <Input
                      id="rb-name"
                      value={name}
                      title="File name — renames the .runbook on disk"
                      onChange={(e) => setName(e.target.value)}
                      onBlur={() => void commitName()}
                      {...commitKeys}
                    />
                    <span className="shrink-0 font-mono text-xs text-muted-foreground">
                      .runbook
                    </span>
                  </div>
                </section>
                <section>
                  <h3 className="mb-3 text-sm font-medium">Author</h3>
                  <p className="mb-4 text-xs text-muted-foreground">
                    Who maintains this runbook — stored in meta.author
                  </p>
                  <Input
                    id="rb-author"
                    className="max-w-md"
                    value={author}
                    placeholder="who maintains this runbook"
                    onChange={(e) => setAuthor(e.target.value)}
                    onBlur={() => commitMeta("author", author, author)}
                    {...commitKeys}
                  />
                </section>
                <section>
                  <h3 className="mb-3 text-sm font-medium">Description</h3>
                  <p className="mb-4 text-xs text-muted-foreground">
                    What this runbook does — stored in meta.description
                  </p>
                  <Textarea
                    id="rb-desc"
                    className="max-w-2xl"
                    value={description}
                    placeholder="what this runbook does"
                    rows={4}
                    onChange={(e) => setDescription(e.target.value)}
                    onBlur={() =>
                      commitMeta("description", description, description)
                    }
                  />
                </section>
                <section>
                  <h3 className="mb-3 text-sm font-medium">Tags</h3>
                  <p className="mb-4 text-xs text-muted-foreground">
                    Comma-separated labels — stored in meta.tags
                  </p>
                  <Input
                    id="rb-tags"
                    className="max-w-md"
                    value={tags}
                    placeholder="comma, separated, tags"
                    onChange={(e) => setTags(e.target.value)}
                    onBlur={commitTags}
                    {...commitKeys}
                  />
                </section>
              </div>
            ) : section === "environment" ? (
              <div className="space-y-8">
                <section>
                  <h3 className="mb-3 text-sm font-medium">
                    Python environment
                  </h3>
                  <p className="mb-4 text-xs text-muted-foreground">
                    Interpreter the runbook's python nodes execute under —
                    inherits into every node unless a node pins its own
                  </p>
                  <div className="max-w-md">
                    <PythonEnvSelect tabId={tab.id} onChange={persist} />
                  </div>
                </section>
              </div>
            ) : section === "canvas" ? (
              <div className="space-y-8">
                <section>
                  <h3 className="mb-3 text-sm font-medium">Canvas</h3>
                  <p className="mb-4 text-xs text-muted-foreground">
                    View options for this runbook — stored in the file at
                    schema_hints
                  </p>
                  <div className="flex max-w-2xl items-center justify-between gap-4 rounded-lg border border-border px-4 py-3">
                    <div className="min-w-0">
                      <div className="text-sm">Show minimap</div>
                      <div className="text-xs text-muted-foreground">
                        Overview map in the canvas corner
                      </div>
                    </div>
                    <Switch
                      checked={model.schema_hints?.minimap !== false}
                      onCheckedChange={(v) => {
                        useCanvas
                          .getState()
                          .setDocHints(tab.id, { minimap: v })
                        persist()
                      }}
                    />
                  </div>
                </section>
              </div>
            ) : section === "experimental" ? (
              <div className="space-y-8">
                <section>
                  <h3 className="mb-3 text-sm font-medium">
                    Experimental features
                  </h3>
                  <p className="mb-4 text-xs text-muted-foreground">
                    Opts this runbook into unfinished behavior — stored in
                    the file at schema_hints.experimental
                  </p>
                  <div className="flex max-w-2xl items-center justify-between gap-4 rounded-lg border border-border px-4 py-3">
                    <div className="min-w-0">
                      <div className="text-sm">Show experimental features</div>
                      <div className="text-xs text-muted-foreground">
                        Surfaces work-in-progress nodes and options for
                        this runbook
                      </div>
                    </div>
                    <Switch
                      checked={experimental}
                      onCheckedChange={(v) => {
                        useCanvas
                          .getState()
                          .setDocHints(tab.id, { experimental: v })
                        persist()
                      }}
                    />
                  </div>
                  {experimental && (
                    <p className="mt-3 text-xs text-amber-600 dark:text-amber-500">
                      Experimental features are on for this runbook.
                    </p>
                  )}
                </section>

                <section>
                  <h3 className="mb-3 text-sm font-medium">
                    RUNE node suggestions
                  </h3>
                  <p className="mb-4 text-xs text-muted-foreground">
                    Ghost previews of likely next nodes — stored per
                    runbook at schema_hints.rune
                  </p>
                  <div className="max-w-2xl space-y-3">
                    <div className="flex items-center justify-between gap-4 rounded-lg border border-border px-4 py-3">
                      <div className="min-w-0">
                        <div className="text-sm">Enable suggestions</div>
                        <div className="text-xs text-muted-foreground">
                          Master switch — off means no RUNE traffic at all
                        </div>
                      </div>
                      <Switch
                        checked={rune.enabled !== false}
                        onCheckedChange={(v) => setRune({ enabled: v })}
                      />
                    </div>
                    <div className="flex items-center justify-between gap-4 rounded-lg border border-border px-4 py-3">
                      <div className="min-w-0">
                        <div className="text-sm">Suggest on drop</div>
                        <div className="text-xs text-muted-foreground">
                          Dragging a node in fans out what comes next
                        </div>
                      </div>
                      <Switch
                        checked={rune.on_drop !== false}
                        onCheckedChange={(v) => setRune({ on_drop: v })}
                      />
                    </div>
                    <div className="flex items-center justify-between gap-4 rounded-lg border border-border px-4 py-3">
                      <div className="min-w-0">
                        <div className="text-sm">Suggest on click</div>
                        <div className="text-xs text-muted-foreground">
                          Clicking an unwired node asks what follows it
                        </div>
                      </div>
                      <Switch
                        checked={rune.on_click !== false}
                        onCheckedChange={(v) => setRune({ on_click: v })}
                      />
                    </div>
                    <div className="flex items-center justify-between gap-4 rounded-lg border border-border px-4 py-3">
                      <div className="min-w-0">
                        <div className="text-sm">Fan size</div>
                        <div className="text-xs text-muted-foreground">
                          How many ghosts a trigger shows
                        </div>
                      </div>
                      <div className="flex gap-1">
                        {[1, 2, 3, 4, 5].map((n) => (
                          <button
                            key={n}
                            onClick={() => setRune({ top_k: n })}
                            className={
                              (rune.top_k ?? 3) === n
                                ? "h-7 w-7 rounded border border-primary bg-accent text-xs"
                                : "h-7 w-7 rounded border border-border text-xs text-muted-foreground hover:bg-accent"
                            }
                          >
                            {n}
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>
                </section>
              </div>
            ) : (
              <div className="space-y-8">
                <section>
                  <h3 className="mb-3 text-sm font-medium">Details</h3>
                  <p className="mb-4 text-xs text-muted-foreground">
                    Read-only — pulled from the file and the live graph
                  </p>
                  <div className="max-w-2xl rounded-lg border border-border">
                    {info.map(([k, v]) => (
                      <div
                        key={k}
                        className="flex items-center justify-between gap-4 border-b border-border px-4 py-2.5 last:border-b-0"
                      >
                        <span className="shrink-0 text-[10px] font-medium tracking-wider text-muted-foreground uppercase">
                          {k}
                        </span>
                        <span className="truncate font-mono text-xs">{v}</span>
                      </div>
                    ))}
                  </div>
                </section>
                <section>
                  <h3 className="mb-3 text-sm font-medium">Reset</h3>
                  <div className="flex max-w-2xl items-center justify-between gap-4 rounded-lg border border-border px-4 py-3">
                    <div className="min-w-0">
                      <div className="text-sm">Reset to defaults</div>
                      <div className="text-xs text-muted-foreground">
                        Clears metadata, environment, and canvas options —
                        the file name is untouched
                      </div>
                    </div>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={resetDefaults}
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                      Reset
                    </Button>
                  </div>
                </section>
              </div>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
