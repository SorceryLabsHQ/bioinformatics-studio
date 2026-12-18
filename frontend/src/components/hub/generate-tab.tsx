/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useMemo, useState } from "react"
import {
  Bot,
  Clock3,
  Code2,
  Cpu,
  FileCode2,
  Globe,
  Link2,
  Loader2,
  Package,
  Sparkles,
  Wand2,
  X,
} from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { ScrollArea } from "@/components/ui/scroll-area"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import { cn } from "@/lib/utils"

/* Generate — ask the agent to author a node pack from a source link
 * (a GitHub repo, a HuggingFace model/dataset, API docs, a paper's
 * codebase). UI-only for now: submitting enqueues a local preview job
 * so the interaction is testable; the real pipeline is an agent task
 * that inspects the source, writes node specs, and lands a draft in
 * My Packages. */

type SourceKind = "github" | "huggingface" | "package" | "docs" | "other"

const SOURCE_META: Record<
  SourceKind,
  { label: string; icon: typeof Link2; hint: string }
> = {
  github: {
    label: "GitHub repository",
    icon: Code2,
    hint: "tools, CLIs and libraries become workflow nodes",
  },
  huggingface: {
    label: "Hugging Face",
    icon: Bot,
    hint: "models and datasets wrap as typed nodes",
  },
  package: {
    label: "Package registry",
    icon: Package,
    hint: "PyPI / npm / bioconda releases",
  },
  docs: {
    label: "Docs or API",
    icon: FileCode2,
    hint: "reference docs, REST APIs, papers",
  },
  other: {
    label: "Link",
    icon: Globe,
    hint: "any reachable source",
  },
}

function detectSource(url: string): SourceKind {
  const u = url.toLowerCase()
  if (/github\.com|gitlab\.com|bitbucket\.org/.test(u)) return "github"
  if (/huggingface\.co|hf\.co/.test(u)) return "huggingface"
  if (/pypi\.org|npmjs\.com|anaconda\.org|bioconda/.test(u)) return "package"
  if (/readthedocs|docs\.|\/docs|api\.|arxiv\.org|doi\.org/.test(u))
    return "docs"
  return "other"
}

/** package-name slug from whatever the source URL ends with */
function slugFromUrl(url: string): string {
  const tail = url
    .replace(/\/+$/, "")
    .split("/")
    .pop()
    ?.replace(/\.git$/, "") ?? ""
  return tail
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
}

interface GenJob {
  id: string
  source: string
  kind: SourceKind
  name: string
  queuedAt: number
}

export function GenerateTab() {
  const [url, setUrl] = useState("")
  const [name, setName] = useState("")
  const [nameTouched, setNameTouched] = useState(false)
  const [displayName, setDisplayName] = useState("")
  const [description, setDescription] = useState("")
  const [tags, setTags] = useState("")
  const [runtime, setRuntime] = useState("python")
  const [visibility, setVisibility] = useState("draft")
  const [installAfter, setInstallAfter] = useState(true)
  const [jobs, setJobs] = useState<GenJob[]>([])

  const kind = useMemo(() => detectSource(url), [url])
  const KindIcon = SOURCE_META[kind].icon
  const suggested = useMemo(() => slugFromUrl(url), [url])
  const pkgName = nameTouched ? name : suggested
  const canGenerate = url.trim().length > 0

  const submit = () => {
    if (!canGenerate) return
    setJobs((js) => [
      {
        id: `gen-${Date.now().toString(36)}`,
        source: url.trim(),
        kind,
        name: pkgName || "untitled-pack",
        queuedAt: Date.now(),
      },
      ...js,
    ])
  }

  return (
    <div className="flex h-full flex-col">
      {/* ── header row — same strip Browse/My Packages use ── */}
      <div className="flex items-center gap-2 border-b border-border px-4 py-2">
        <Wand2 className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        <span className="text-xs text-muted-foreground">
          Generate a node pack from a source — the agent inspects it and
          authors the nodes for you
        </span>
        <Badge
          variant="outline"
          className="ml-auto shrink-0 border-amber-500/40 bg-amber-500/10 text-[0.6rem] text-amber-600 dark:text-amber-400"
        >
          Coming soon
        </Badge>
      </div>

      <ScrollArea className="min-h-0 flex-1">
        <div className="mx-auto max-w-3xl space-y-6 p-6">
          {/* ── coming-soon notice ── */}
          <div className="flex items-start gap-2.5 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2.5">
            <Wand2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
            <div className="text-[0.7rem] leading-relaxed text-amber-700 dark:text-amber-300">
              <span className="font-medium">Coming soon.</span>{" "}
              Agent-authored pack generation isn't wired to the backend
              yet — submissions below enqueue a local preview only, no
              nodes are actually written.
            </div>
          </div>

          {/* ── source ── */}
          <section className="space-y-3">
            <div>
              <Label htmlFor="gen-url" className="text-xs font-medium">
                Source link
              </Label>
              <p className="mt-0.5 text-[0.7rem] text-muted-foreground">
                Paste a repository, model, registry page or docs URL —
                the agent reads it and writes the pack's nodes.
              </p>
            </div>
            <div className="relative">
              <Link2 className="absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                id="gen-url"
                aria-label="Source link"
                placeholder="https://github.com/org/tool — or huggingface.co/model"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") submit()
                }}
                className="h-9 w-full pl-8 pr-32 text-sm"
              />
              {url.trim() && (
                <span className="absolute top-1/2 right-2 flex -translate-y-1/2 items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-[0.65rem] text-muted-foreground">
                  <KindIcon className="h-3 w-3" />
                  {SOURCE_META[kind].label}
                </span>
              )}
            </div>
            <div className="flex items-center justify-between gap-2">
              <p className="text-[0.7rem] text-muted-foreground">
                {url.trim() ? SOURCE_META[kind].hint : " "}
              </p>
              <Button
                onClick={submit}
                disabled={!canGenerate}
                className="h-8 shrink-0 gap-1.5"
              >
                <Sparkles className="h-3.5 w-3.5" />
                Generate
              </Button>
            </div>
          </section>

          {/* ── package details ── */}
          <section className="space-y-3 rounded-lg border border-border bg-card p-4">
            <div className="text-xs font-medium">Package details</div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label htmlFor="gen-name" className="text-[0.7rem] text-muted-foreground">
                  Name
                </Label>
                <Input
                  id="gen-name"
                  placeholder={suggested || "my-node-pack"}
                  value={pkgName}
                  onChange={(e) => {
                    setNameTouched(true)
                    setName(e.target.value)
                  }}
                  className="h-8 font-mono text-xs"
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="gen-display" className="text-[0.7rem] text-muted-foreground">
                  Display name
                </Label>
                <Input
                  id="gen-display"
                  placeholder="My Node Pack"
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  className="h-8 text-xs"
                />
              </div>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="gen-desc" className="text-[0.7rem] text-muted-foreground">
                What should this pack do?
              </Label>
              <Textarea
                id="gen-desc"
                placeholder="Optional — e.g. 'wrap the alignment and variant-calling commands; expose FASTQ and reference inputs'"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                className="min-h-16 text-xs"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="gen-tags" className="text-[0.7rem] text-muted-foreground">
                Tags
              </Label>
              <Input
                id="gen-tags"
                placeholder="genomics, alignment, vcf — comma separated"
                value={tags}
                onChange={(e) => setTags(e.target.value)}
                className="h-8 text-xs"
              />
            </div>
          </section>

          {/* ── options ── */}
          <section className="space-y-3 rounded-lg border border-border bg-card p-4">
            <div className="text-xs font-medium">Options</div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label className="text-[0.7rem] text-muted-foreground">
                  Runtime
                </Label>
                <Select value={runtime} onValueChange={setRuntime}>
                  <SelectTrigger className="h-8 text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="python">
                      <span className="flex items-center gap-1.5">
                        <Cpu className="h-3 w-3" /> Python (system env)
                      </span>
                    </SelectItem>
                    <SelectItem value="conda">
                      <span className="flex items-center gap-1.5">
                        <Cpu className="h-3 w-3" /> Conda env (isolated)
                      </span>
                    </SelectItem>
                    <SelectItem value="container">
                      <span className="flex items-center gap-1.5">
                        <Cpu className="h-3 w-3" /> Container
                      </span>
                    </SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1.5">
                <Label className="text-[0.7rem] text-muted-foreground">
                  Lands in
                </Label>
                <Select value={visibility} onValueChange={setVisibility}>
                  <SelectTrigger className="h-8 text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="draft">My Packages — local draft</SelectItem>
                    <SelectItem value="private">Hub — private package</SelectItem>
                    <SelectItem value="public">Hub — public package</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>
            <div className="flex items-center justify-between pt-1">
              <Label htmlFor="gen-install" className="cursor-pointer text-[0.7rem] text-muted-foreground">
                Install into this workspace when it finishes
              </Label>
              <Switch
                id="gen-install"
                checked={installAfter}
                onCheckedChange={setInstallAfter}
              />
            </div>
          </section>

          {/* ── queue ── */}
          <section className="space-y-2">
            <div className="flex items-center gap-2 text-xs font-medium">
              <Clock3 className="h-3.5 w-3.5 text-muted-foreground" />
              Generation queue
              {jobs.length > 0 && (
                <span className="text-[0.65rem] font-normal text-muted-foreground">
                  {jobs.length}
                </span>
              )}
            </div>
            {jobs.length === 0 ? (
              <div className="rounded-lg border border-dashed border-border py-6 text-center text-xs text-muted-foreground">
                Nothing queued — submit a source above and the generated
                pack will land in My Packages
              </div>
            ) : (
              <div className="space-y-2">
                {jobs.map((j) => (
                  <GenJobCard
                    key={j.id}
                    job={j}
                    onDismiss={() =>
                      setJobs((js) => js.filter((x) => x.id !== j.id))
                    }
                  />
                ))}
              </div>
            )}
          </section>
        </div>
      </ScrollArea>
    </div>
  )
}

/* ── a queued generation — preview only; the real one is an agent
 * task that produces a local draft package ─────────────────────────── */

const PREVIEW_STEPS = [
  "Inspect source",
  "Infer tool surface",
  "Author node specs",
  "Write package draft",
]

function GenJobCard({
  job,
  onDismiss,
}: {
  job: GenJob
  onDismiss: () => void
}) {
  const Icon = SOURCE_META[job.kind].icon
  return (
    <div className="rounded-lg border border-border bg-card p-3">
      <div className="flex items-start gap-3">
        <div
          className={cn(
            "flex h-9 w-9 shrink-0 items-center justify-center rounded-md",
            "bg-primary/10",
          )}
        >
          <Icon className="h-4 w-4 text-primary/70" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="truncate font-mono text-sm">{job.name}</span>
            <Badge variant="outline" className="shrink-0 text-[0.6rem]">
              <Loader2 className="mr-1 h-2.5 w-2.5 animate-spin" />
              queued
            </Badge>
          </div>
          <div className="mt-0.5 truncate text-[0.65rem] text-muted-foreground">
            {job.source}
          </div>
          <div className="mt-2 flex flex-wrap gap-1">
            {PREVIEW_STEPS.map((s, i) => (
              <span
                key={s}
                className={cn(
                  "flex items-center gap-1 rounded px-1.5 py-0.5 text-[0.6rem]",
                  i === 0
                    ? "bg-primary/10 text-primary"
                    : "bg-muted text-muted-foreground",
                )}
              >
                {s}
              </span>
            ))}
          </div>
          <p className="mt-2 text-[0.65rem] text-muted-foreground">
            Preview — generation isn't wired to the agent yet; this job
            is a placeholder for the real pipeline.
          </p>
        </div>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Dismiss job"
          title="Dismiss"
          onClick={onDismiss}
        >
          <X className="h-3.5 w-3.5" />
        </Button>
      </div>
    </div>
  )
}
