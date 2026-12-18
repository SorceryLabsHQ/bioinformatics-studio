/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Ready-made workflow search — the hub spells catalog (skills +
 * recipes) as a launcher surface: type what the workflow is about
 * ("rdkit", "rna-seq"), ranked matches stream in, click pulls the
 * byte-exact runbook (or markdown body for skill-only spells) into
 * the workspace root and opens it. Degrades to one quiet line when
 * the catalog is unreachable — an empty state must never break.
 * Shared by both launcher empty states: EmptyArea (no pane at all)
 * and EmptyPane ("No tab selected"). */

import { useEffect, useState } from "react"
import { ExternalLink, Search, Workflow } from "lucide-react"
import { toast } from "sonner"
import { api, type SpellMatch } from "@/lib/api"
import { Switch } from "@/components/ui/switch"
import {
  downloadSpellAndOpen,
  type SpellInstallProgress,
} from "@/lib/new-file"

export function WorkflowSearch() {
  const [q, setQ] = useState("")
  const [matches, setMatches] = useState<SpellMatch[]>([])
  const [unavailable, setUnavailable] = useState<string | null>(null)
  const [searching, setSearching] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [progress, setProgress] = useState<SpellInstallProgress | null>(
    null
  )
  /* with-workflow is the launcher default: only spells carrying a
   * runnable .runbook. flipping it off widens the same search to
   * knowledge-only skills — they install as markdown instead */
  const [withWorkflow, setWithWorkflow] = useState(true)

  useEffect(() => {
    const t = setTimeout(async () => {
      setSearching(true)
      try {
        const r = await api.spellSearch(q.trim(), 25, withWorkflow)
        setMatches(r.matches)
        setUnavailable(r.unavailable ?? null)
      } catch {
        setMatches([])
        setUnavailable("catalog unreachable")
      } finally {
        setSearching(false)
      }
    }, 300)
    return () => clearTimeout(t)
  }, [q, withWorkflow])

  const install = async (m: SpellMatch) => {
    if (busy) return
    setBusy(m.id)
    setProgress(null)
    try {
      const r = await downloadSpellAndOpen(m.id, setProgress)
      toast.success(
        `${r.title} → ${r.name} — ${r.fileCount} file${r.fileCount === 1 ? "" : "s"}`
      )
      if (r.packsMissing.length) {
        toast.info(
          `needs ${r.packsMissing.join(", ")} — install ${r.packsMissing.length === 1 ? "it" : "them"} from the hub for the environment`,
          { duration: 8000 },
        )
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "couldn't download the workflow")
    } finally {
      setBusy(null)
      setProgress(null)
    }
  }

  return (
    <div className="flex w-[36rem] max-w-full flex-col gap-1">
      <div className="flex items-center gap-2 rounded-md border border-border/60 bg-muted/30 px-2 py-1.5">
        <Search className="h-3 w-3 shrink-0 text-muted-foreground" />
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="ready-made workflow — try 'rdkit'"
          className="w-full bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground/70"
        />
        <label
          className="flex shrink-0 cursor-pointer items-center gap-1 text-micro text-muted-foreground"
          title="on: only workflows you can run — off: knowledge skills too"
        >
          with workflow
          <Switch
            checked={withWorkflow}
            onCheckedChange={setWithWorkflow}
            className="scale-[0.7]"
          />
        </label>
      </div>
      {unavailable ? (
        <div className="px-1 pt-1 text-micro text-muted-foreground/80">
          workflow catalog unavailable
        </div>
      ) : (
        /* ~6 rows visible, the rest a scroll away — a hard cap would
         * hide everything past the first page of the catalog */
        <div className="max-h-[15.5rem] overflow-y-auto">
          {matches.map((m) => (
            <div
              key={m.id}
              className="group flex w-full items-start rounded-md transition-colors hover:bg-accent"
            >
              <button
                onClick={() => void install(m)}
                disabled={busy !== null}
                className="flex min-w-0 flex-1 items-start gap-3 px-3 py-2 text-left disabled:opacity-50"
              >
                <Workflow className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground transition-colors group-hover:text-primary" />
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-2">
                    <span className="truncate text-xs font-medium text-foreground">
                      {busy === m.id ? "downloading…" : m.name}
                    </span>
                    {/* meta pins to the right edge — every row's chips
                        align in the same column regardless of title */}
                    <span className="ml-auto flex shrink-0 items-center gap-1">
                      {m.author && (
                        <span className="text-micro italic text-muted-foreground/80">
                          @{m.author}
                        </span>
                      )}
                      {m.tags.slice(0, 3).map((t) => (
                        <span
                          key={t}
                          className="rounded bg-muted/60 px-1 py-px text-micro text-muted-foreground"
                        >
                          {t}
                        </span>
                      ))}
                      {m.runbook_count > 0 && (
                        <span className="rounded border border-border/60 px-1 py-px font-medium text-micro text-foreground/70">
                          {m.runbook_count} runbook{m.runbook_count === 1 ? "" : "s"}
                        </span>
                      )}
                    </span>
                  </span>
                  <span className="mt-0.5 block truncate text-micro text-muted-foreground">
                    {m.description}
                  </span>
                </span>
              </button>
              {/* the labs deep-link is a SIBLING of the install button —
                  nested interactives are invalid HTML; it still lands in
                  the same right-edge column visually */}
              {m.page_url && (
                <a
                  href={m.page_url}
                  target="_blank"
                  rel="noreferrer"
                  title="open in sorcery-labs"
                  className="mr-2 mt-2 shrink-0 rounded p-0.5 text-muted-foreground/50 transition-colors hover:text-primary"
                >
                  <ExternalLink className="h-3 w-3" />
                </a>
              )}
            </div>
          ))}
        </div>
      )}
      {busy && progress && (
        <div className="px-1 pt-1">
          <div className="flex items-center gap-2 text-micro text-muted-foreground">
            <span className="truncate">
              {progress.stage === "fetch" && "downloading workflow…"}
              {progress.stage === "write" &&
                `writing ${progress.filename} (${progress.done}/${progress.total})`}
              {progress.stage === "finish" && "opening…"}
            </span>
            {progress.stage === "write" && (
              <span className="h-1 w-16 shrink-0 overflow-hidden rounded-full bg-muted">
                <span
                  className="block h-full bg-primary transition-all"
                  style={{
                    width: `${(progress.done / progress.total) * 100}%`,
                  }}
                />
              </span>
            )}
          </div>
        </div>
      )}
      {!unavailable && !searching && q.trim() && matches.length === 0 && (
        <div className="px-1 pt-1 text-micro text-muted-foreground/80">
          no workflows match — try fewer words
        </div>
      )}
      {/* the one-click promise in green at the bottom — visible whenever
          real results are up: the download carries the workflow's hub
          packs with it, no separate install step */}
      {matches.length > 0 && (
        <div className="px-1 pt-1 text-micro text-green-600 dark:text-green-500">
          the env is not auto-installed — install the workflow's packs from the hub to run it
        </div>
      )}
    </div>
  )
}
