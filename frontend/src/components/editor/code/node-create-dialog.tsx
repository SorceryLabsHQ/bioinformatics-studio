/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* NodeCreateDialog — "make this script a node" from the code toolbar.
 * Two phases, same pipeline as a JSON pack upload:
 *   1. Compile — posts the buffer + metadata to /nodes/validate; the
 *      backend statically derives handles from the function signature.
 *      A healthy report draws the node as it will look on the canvas
 *      (typed port dots, fn/language badges) beside the form.
 *   2. Install — posts the same spec to /nodes/install; the node
 *      lands in the palette.
 * Editing any field clears the compiled preview — a stale preview
 * would lie about the handles. */

import { useState } from "react"
import { CheckCircle2, Puzzle, XCircle } from "lucide-react"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { api, type NodePackReport } from "@/lib/api"
import { languageFor } from "@/lib/languages"
import { setCustomNodes } from "@/components/editor/canvas/model/custom"
import { NodePreview } from "@/components/editor/canvas/node-preview"
import { useUi } from "@/stores/ui"
import { useWorkbench } from "@/lib/workbench"
import { toast } from "sonner"
import type { PaneTab } from "@/stores/panes"
import type { RunbookNode } from "@/components/editor/canvas/model/types"

/** monaco language → the runtime language the backend knows */
function runtimeLang(path?: string): string {
  const lang = languageFor(path ?? "")
  return lang === "shell" ? "bash" : lang
}

function slug(s: string): string {
  return s
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
}

const inputCls =
  "h-8 w-full rounded-md border border-border/60 bg-background px-2 text-xs outline-none placeholder:text-muted-foreground/60 focus:ring-1 focus:ring-primary/50"
const labelCls = "block text-[11px] font-medium text-muted-foreground mb-1"

export function NodeCreateDialog({
  tab,
  open,
  onOpenChange,
}: {
  tab: PaneTab
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {/* DialogContent unmounts on close → the form's useState reseeds
          itself, no reset effect needed. Wider than default so the
          compile preview can sit beside the form. */}
      <DialogContent className="w-[min(92vw,52rem)] max-w-[calc(100%-2rem)] sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Puzzle className="h-4 w-4" /> Make a node
          </DialogTitle>
          <DialogDescription>
            Compile <span className="font-mono">{tab.path}</span> into a
            custom node — handles are derived from the function
            signature, so inputs/outputs come from your code.
          </DialogDescription>
        </DialogHeader>
        <NodeCreateForm tab={tab} close={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  )
}

function NodeCreateForm({ tab, close }: { tab: PaneTab; close: () => void }) {
  const stem = (tab.path ?? "node").split("/").pop()!.replace(/\.[^.]+$/, "")
  const [title, setTitle] = useState(stem.replace(/[-_]/g, " "))
  const [nodeId, setNodeId] = useState(slug(stem))
  const [fn, setFn] = useState("run")
  const [desc, setDesc] = useState("")
  const [pack, setPack] = useState("")
  const [busy, setBusy] = useState<"compile" | "install" | "">("")
  const [report, setReport] = useState<NodePackReport | null>(null)

  function spec() {
    return {
      node_id: nodeId || slug(title),
      title: title.trim(),
      description: desc.trim(),
      function_name: fn.trim(),
      language: runtimeLang(tab.path),
      source_code: useWorkbench.getState().buffers[tab.id]?.content ?? "",
    }
  }

  /** every field edit invalidates the preview — the drawn node must
   *  always match what would compile NOW */
  function edit(fn2: () => void) {
    fn2()
    setReport(null)
  }

  async function compile() {
    setBusy("compile")
    setReport(null)
    try {
      setReport(await api.validateNodes([spec()], pack.trim()))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy("")
    }
  }

  async function install() {
    setBusy("install")
    try {
      const res = await api.installNodes([spec()], pack.trim())
      if (res.skipped.length || !res.installed) {
        setReport(res.report)
        return
      }
      const { nodes } = await api.customNodes()
      setCustomNodes(nodes)
      useUi.getState().bumpNodes()
      toast.success(`"${spec().title || spec().node_id}" installed as a custom node`)
      close()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy("")
    }
  }

  const issues = report?.nodes.flatMap((n) =>
    n.issues.map((i) => ({ node: n.title, ...i }))
  )
  const compiled = report?.ok ? report.nodes[0]?.node : undefined
  // the report's node dict → a RunbookNode shape the preview draws
  const previewNode: RunbookNode | null = compiled
    ? {
        id: "preview",
        kind: (compiled.kind as RunbookNode["kind"]) || "script",
        ref: compiled.ref,
        params: compiled.params,
        in: compiled.in,
        out: compiled.out,
        ui: { x: 0, y: 0 },
      }
    : null

  return (
    <div className="flex gap-4">
      <div className="min-w-0 flex-1">
        <div className="grid gap-3">
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className={labelCls}>Title</label>
              <input
                value={title}
                onChange={(e) =>
                  edit(() => {
                    setTitle(e.target.value)
                    if (nodeId === slug(title)) setNodeId(slug(e.target.value))
                  })
                }
                placeholder="My node"
                className={inputCls}
                aria-label="node title"
              />
            </div>
            <div>
              <label className={labelCls}>Node id</label>
              <input
                value={nodeId}
                onChange={(e) => edit(() => setNodeId(e.target.value))}
                placeholder="my_node"
                className={`${inputCls} font-mono`}
                aria-label="node id"
              />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className={labelCls}>Function</label>
              <input
                value={fn}
                onChange={(e) => edit(() => setFn(e.target.value))}
                placeholder="run"
                className={`${inputCls} font-mono`}
                aria-label="function name"
              />
            </div>
            <div>
              <label className={labelCls}>Pack (optional)</label>
              <input
                value={pack}
                onChange={(e) => edit(() => setPack(e.target.value))}
                placeholder="my-tools"
                className={inputCls}
                aria-label="pack name"
              />
            </div>
          </div>
          <div>
            <label className={labelCls}>Description</label>
            <textarea
              value={desc}
              onChange={(e) => edit(() => setDesc(e.target.value))}
              placeholder="What does this node do?"
              rows={2}
              className="w-full resize-none rounded-md border border-border/60 bg-background px-2 py-1.5 text-xs outline-none placeholder:text-muted-foreground/60 focus:ring-1 focus:ring-primary/50"
              aria-label="node description"
            />
          </div>
        </div>

        {issues && issues.length > 0 && (
          <div className="mt-3 max-h-32 overflow-y-auto rounded border border-destructive/40 bg-destructive/5 p-2">
            {issues.map((i, ix) => (
              <div
                key={ix}
                className="flex items-start gap-1.5 text-[11px] text-destructive"
              >
                <XCircle className="mt-px h-3 w-3 shrink-0" />
                {i.message}
              </div>
            ))}
          </div>
        )}

        <DialogFooter>
          <button
            className="rounded border border-border px-3 py-1.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
            disabled={!!busy || !title.trim() || !fn.trim()}
            onClick={() => void compile()}
          >
            {busy === "compile" ? "Compiling…" : compiled ? "Recompile" : "Compile"}
          </button>
          {compiled && (
            <button
              className="rounded bg-primary px-3 py-1.5 text-xs text-primary-foreground disabled:opacity-40"
              disabled={!!busy}
              onClick={() => void install()}
            >
              {busy === "install" ? "Installing…" : "Install node"}
            </button>
          )}
        </DialogFooter>
      </div>

      {/* after a healthy compile the drawn node sits on the side —
          the user sees the real handles before anything installs */}
      {previewNode && (
        <div className="w-60 shrink-0 border-l border-border/50 pl-4">
          <div className="mb-2 flex items-center gap-1.5 text-[11px] text-emerald-500">
            <CheckCircle2 className="h-3.5 w-3.5" /> compiled — this is
            your node
          </div>
          <NodePreview
            node={previewNode}
            title={title.trim() || previewNode.id}
            def={{ description: compiled?.description ?? desc.trim() }}
            lang={runtimeLang(tab.path)}
          />
        </div>
      )}
    </div>
  )
}
