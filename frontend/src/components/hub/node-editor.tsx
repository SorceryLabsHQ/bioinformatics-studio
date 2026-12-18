/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useEffect, useRef, useState } from "react"
import {
  AlertCircle,
  Loader2,
  Plus,
  Trash2,
} from "lucide-react"
import {
  api,
  ApiError,
  type HubNodeSpec,
  type NodeAnalysis,
  type NodePackIssue,
} from "@/lib/api"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { toPorts } from "./node-card"

/* Node editor — create/edit a node spec inside a hub package. Two-sided
 * validation in action: the app's own /api/orch/nodes/validate runs first
 * (fast feedback, identical rules), then the hub re-validates before it
 * commits — a 422 there renders the same issue list. `force` is the
 * documented escape hatch for signatures static analysis can't see. */

interface Port {
  name: string
  type: string
  description: string
  [k: string]: unknown
}

const LANGUAGES = ["python", "r", "bash"]

const titleCase = (fn: string) =>
  fn.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase())

export function NodeEditorDialog({
  id,
  node,
  onClose,
  onSaved,
  onSubmit,
}: {
  id: string
  /** null → create; spec → edit */
  node: HubNodeSpec | null
  onClose: () => void
  onSaved: () => void
  /** write override — local drafts save to /local/packages instead of
   *  the registry; default is the hub repo's nodes endpoint */
  onSubmit?: (spec: Record<string, unknown>) => Promise<unknown>
}) {
  const [functionName, setFunctionName] = useState(node?.function_name ?? "")
  const [title, setTitle] = useState(node?.title ?? "")
  const [language, setLanguage] = useState(node?.language ?? "python")
  const [description, setDescription] = useState(node?.description ?? "")
  const [sourceCode, setSourceCode] = useState(node?.source_code ?? "")
  const [inputs, setInputs] = useState<Port[]>(
    toPorts(node?.inputs).map((p) => ({
      ...p,
      type: p.type ?? "any",
      description: p.description ?? "",
    })),
  )
  const [outputs, setOutputs] = useState<Port[]>(
    toPorts(node?.outputs).map((p) => ({
      ...p,
      type: p.type ?? "any",
      description: p.description ?? "",
    })),
  )
  const [tags, setTags] = useState(
    (Array.isArray(node?.tags) ? node.tags : [])
      .filter((t): t is string => typeof t === "string")
      .join(", "),
  )
  const [force, setForce] = useState(false)
  const [busy, setBusy] = useState(false)
  const [issues, setIssues] = useState<NodePackIssue[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [analysis, setAnalysis] = useState<NodeAnalysis | null>(null)
  /* fields the user wrote themselves — auto-derive may fill the rest but
   * never overwrites a deliberate edit. Editing an existing node seeds
   * everything as authored (its stored metadata wins). */
  const touched = useRef({ fn: !!node, title: !!node, desc: !!node, ports: !!node })
  const seq = useRef(0)

  /* paste-to-node: debounce the source through the analyzer — a single
   * public def (or the one picked below) fills function name, title,
   * docstring description and the derived ports */
  useEffect(() => {
    const code = sourceCode.trim()
    if (!code) {
      setAnalysis(null)
      return
    }
    const mine = ++seq.current
    const t = setTimeout(() => {
      api
        .analyzeNode({
          source_code: sourceCode,
          language,
          function_name: functionName.trim(),
        })
        .then((res) => {
          if (mine !== seq.current) return
          setAnalysis(res)
          const e = res.entry
          if (!e || e.error) return
          const picked = e.picked || e.function_name
          if (picked) {
            if (!touched.current.fn) setFunctionName(picked)
            if (!touched.current.title) setTitle(titleCase(picked))
          }
          if (!touched.current.desc && e.description)
            setDescription(e.description)
          if (!touched.current.ports) {
            setInputs(
              e.inputs.map((p) => ({
                name: p.name,
                type: p.dtype || "any",
                description: p.description ?? "",
              })),
            )
            setOutputs(
              e.outputs.map((p) => ({
                name: p.name,
                type: p.dtype || "any",
                description: p.description ?? "",
              })),
            )
          }
        })
        .catch(() => {
          if (mine === seq.current) setAnalysis(null)
        })
    }, 450)
    return () => clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sourceCode, language, functionName])

  const spec = () => ({
    /* editing keeps the node's identity — node_id-or-function_name is
     * what the draft store and the hub key on, so a function_name
     * rename updates the same entry instead of forking a duplicate */
    ...(node?.node_id ? { node_id: node.node_id } : {}),
    function_name: functionName.trim(),
    title: title.trim() || functionName.trim(),
    language,
    description: description.trim(),
    source_code: sourceCode,
    inputs: inputs
      .filter((p) => p.name.trim())
      .map((p) => ({
        ...p,
        name: p.name.trim(),
        type: p.type.trim() || "any",
        description: p.description.trim(),
      })),
    outputs: outputs
      .filter((p) => p.name.trim())
      .map((p) => ({
        ...p,
        name: p.name.trim(),
        type: p.type.trim() || "any",
        description: p.description.trim(),
      })),
    tags: tags
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean),
    force,
  })

  const save = async () => {
    if (!functionName.trim() || !sourceCode.trim()) return
    setBusy(true)
    setIssues(null)
    setError(null)
    try {
      // client-side validation — same validator the hub runs, so the
      // user sees issues before the write attempt rather than after
      const report = await api.validateNodes([spec()], id)
      const nodeReport = report.nodes[0]
      if (nodeReport && !nodeReport.ok && !force) {
        setIssues(nodeReport.issues)
        setBusy(false)
        return
      }
      await (onSubmit
        ? onSubmit(spec())
        : api.hubRepoSub(id, "nodes", "POST", spec()))
      onSaved()
    } catch (e) {
      if (e instanceof ApiError && e.status === 422) {
        // hub re-validated and refused — detail carries {issues, derived}
        const d = e.data?.detail as { issues?: NodePackIssue[] } | undefined
        setIssues(d?.issues ?? [{ code: "invalid", message: e.message }])
      } else {
        setError(e instanceof ApiError ? e.message : "Save failed")
      }
    } finally {
      setBusy(false)
    }
  }

  const updatePort = (
    setter: React.Dispatch<React.SetStateAction<Port[]>>,
    idx: number,
    patch: Partial<Port>,
  ) => {
    touched.current.ports = true
    setter((ps) => ps.map((p, i) => (i === idx ? { ...p, ...patch } : p)))
  }

  const portRows = (
    label: string,
    ports: Port[],
    setter: React.Dispatch<React.SetStateAction<Port[]>>,
  ) => (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between">
        <Label className="text-xs">{label}</Label>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-6 gap-1 text-xs"
          onClick={() => {
            touched.current.ports = true
            setter((ps) => [...ps, { name: "", type: "any", description: "" }])
          }}
        >
          <Plus className="h-3 w-3" /> Add
        </Button>
      </div>
      {ports.length === 0 && (
        <p className="text-[0.65rem] text-muted-foreground">none</p>
      )}
      {ports.map((p, i) => (
        <div key={i} className="flex items-center gap-1.5">
          <Input
            className="h-7 w-28 font-mono text-xs"
            placeholder="name"
            value={p.name}
            aria-label={`${label} port ${i + 1} name`}
            onChange={(e) => updatePort(setter, i, { name: e.target.value })}
          />
          <Input
            className="h-7 w-24 font-mono text-xs"
            placeholder="type"
            value={p.type}
            aria-label={`${label} port ${i + 1} type`}
            onChange={(e) => updatePort(setter, i, { type: e.target.value })}
          />
          <Input
            className="h-7 flex-1 text-xs"
            placeholder="description"
            value={p.description}
            aria-label={`${label} port ${i + 1} description`}
            onChange={(e) =>
              updatePort(setter, i, { description: e.target.value })
            }
          />
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={`Remove ${label} port ${i + 1}`}
            onClick={() => {
              touched.current.ports = true
              setter((ps) => ps.filter((_, j) => j !== i))
            }}
          >
            <Trash2 className="h-3.5 w-3.5" />
          </Button>
        </div>
      ))}
    </div>
  )

  return (
    <Dialog open onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="flex max-h-[90vh] w-[85vw] max-w-[calc(100%-2rem)] flex-col gap-3 overflow-y-auto sm:max-w-4xl">
        <DialogHeader>
          <DialogTitle>
            {node ? `Edit ${node.function_name}` : "New node"}
          </DialogTitle>
          <DialogDescription>
            Saved to <span className="font-mono">{id}</span> — validated by the
            hub before it commits.
          </DialogDescription>
        </DialogHeader>

        <div className="grid grid-cols-2 gap-3">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="ne-fn" className="text-xs">
              Function name
            </Label>
            <Input
              id="ne-fn"
              className="h-8 font-mono text-xs"
              placeholder="process_reads"
              value={functionName}
              disabled={!!node}
              onChange={(e) => {
                touched.current.fn = true
                setFunctionName(
                  e.target.value.replace(/[^a-zA-Z0-9_]/g, "_"),
                )
              }}
            />
            {/* the defs the analyzer sees — click to pick the entry
                point (needed when the file has more than one) */}
            {analysis &&
              !node &&
              (analysis.functions.length > 1 ||
                (analysis.functions.length === 1 &&
                  functionName.trim() !== analysis.functions[0])) && (
                <div className="flex flex-wrap gap-1">
                  {analysis.functions.map((f) => (
                    <button
                      key={f}
                      type="button"
                      onClick={() => setFunctionName(f)}
                      className={`rounded border px-1.5 py-0.5 font-mono text-[0.65rem] ${
                        f === functionName.trim()
                          ? "border-primary/50 bg-primary/10 text-primary"
                          : "border-border/60 text-muted-foreground hover:bg-accent hover:text-foreground"
                      }`}
                    >
                      {f}
                    </button>
                  ))}
                </div>
              )}
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="ne-title" className="text-xs">
              Title
            </Label>
            <Input
              id="ne-title"
              className="h-8 text-xs"
              placeholder="Process Reads"
              value={title}
              onChange={(e) => {
                touched.current.title = true
                setTitle(e.target.value)
              }}
            />
          </div>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div className="flex flex-col gap-1.5">
            <Label className="text-xs">Language</Label>
            <Select value={language} onValueChange={setLanguage}>
              <SelectTrigger className="h-8 text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {LANGUAGES.map((l) => (
                  <SelectItem key={l} value={l} className="text-xs">
                    {l}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="ne-tags" className="text-xs">
              Tags (comma-separated)
            </Label>
            <Input
              id="ne-tags"
              className="h-8 text-xs"
              placeholder="genomics, qc"
              value={tags}
              onChange={(e) => setTags(e.target.value)}
            />
          </div>
        </div>

        <div className="flex flex-col gap-1.5">
          <Label htmlFor="ne-desc" className="text-xs">
            Description
          </Label>
          <Input
            id="ne-desc"
            className="h-8 text-xs"
            value={description}
            onChange={(e) => {
              touched.current.desc = true
              setDescription(e.target.value)
            }}
          />
        </div>

        {portRows("Inputs", inputs, setInputs)}
        {portRows("Outputs", outputs, setOutputs)}

        <div className="flex flex-col gap-1.5">
          <div className="flex items-baseline justify-between">
            <Label htmlFor="ne-src" className="text-xs">
              Source code
            </Label>
            {!node && (
              <span className="text-[0.65rem] text-muted-foreground">
                paste a function — name and ports auto-fill
              </span>
            )}
          </div>
          <Textarea
            id="ne-src"
            className="min-h-44 resize-y font-mono text-xs"
            placeholder={
              language === "python"
                ? "def process_reads(input_file: str) -> str:\n    ..."
                : "# your node code"
            }
            value={sourceCode}
            onChange={(e) => setSourceCode(e.target.value)}
          />
          {analysis?.entry?.error && (
            <p className="text-[0.65rem] text-destructive" role="alert">
              {analysis.entry.error}
            </p>
          )}
          {analysis &&
            !analysis.entry &&
            language === "python" &&
            analysis.functions.length === 0 && (
              <p className="text-[0.65rem] text-muted-foreground">
                No function found — wrap the logic in one def; its
                parameters become the input ports and the dict it returns
                the outputs.
              </p>
            )}
        </div>

        {issues && (
          <div
            className="flex flex-col gap-1 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
            role="alert"
          >
            <div className="flex items-center gap-1.5 font-medium">
              <AlertCircle className="h-3.5 w-3.5" />
              Validation failed — the hub won't save this as-is
            </div>
            <ul className="pl-5">
              {issues.map((i, idx) => (
                <li key={idx} className="list-disc">
                  {i.code}: {i.message}
                </li>
              ))}
            </ul>
            <label className="mt-1 flex items-center gap-1.5 text-[0.65rem]">
              <input
                type="checkbox"
                checked={force}
                onChange={(e) => setForce(e.target.checked)}
              />
              Save anyway (force) — for signatures static analysis can't see
            </label>
          </div>
        )}
        {error && (
          <p className="text-xs text-destructive" role="alert">
            {error}
          </p>
        )}

        <DialogFooter className="gap-2">
          <Button
            variant="outline"
            size="sm"
            className="text-xs"
            onClick={onClose}
            disabled={busy}
          >
            Cancel
          </Button>
          <Button
            size="sm"
            className="gap-1 text-xs"
            onClick={() => void save()}
            disabled={busy || !functionName.trim() || !sourceCode.trim()}
          >
            {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            {node ? "Save node" : "Add node"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
