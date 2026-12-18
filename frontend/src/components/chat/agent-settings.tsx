/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { Settings2 } from "lucide-react"
import type { AgentFlags, IngestMode } from "@/lib/api"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"

const ROWS: { key: keyof AgentFlags; label: string; hint: string }[] = [
  {
    key: "db_queries_enabled",
    label: "Catalog queries",
    hint: "search nodes, runs, graph, memory",
  },
  {
    key: "memory_enabled",
    label: "Memory",
    hint: "recall and save memories",
  },
  {
    key: "compaction_enabled",
    label: "Compaction",
    hint: "prune context on long chats",
  },
  {
    key: "web_enabled",
    label: "Web access",
    hint: "web search and page fetch",
  },
  {
    key: "bio_enabled",
    label: "Bio providers",
    hint: "uniprot, pdb, kegg lookups",
  },
]

/** Advanced agent settings — capability toggles.
 *  Capability toggles map to real backend `AgentFlags` so each switch
 *  reflects and patches actual gate behavior (P1: honest state).
 *  `web_enabled`/`bio_enabled` aren't in backend DEFAULT_FLAGS but
 *  the gate honors them — absent = enabled. */
export function AgentSettings({
  flags,
  onPatch,
}: {
  flags: AgentFlags | null
  onPatch: (flags: Partial<AgentFlags>) => void
}) {
  /* the stored flag is the dotted key; the patch goes out flat.
   * Uncontrolled input keyed on the stored value — a flags refresh
   * remounts it with the new value; commits on blur/Enter (a PATCH
   * per keystroke would be silly) */
  const storedDir = flags?.["agent.skills.dir"] ?? ""
  const commitDir = (raw: string) => {
    const next = raw.trim()
    if (next !== storedDir) onPatch({ agent_skills_dir: next })
  }
  const storedTemp = flags?.temperature
  const commitTemp = (raw: string) => {
    const next = raw.trim()
    if (!next) {
      if (storedTemp != null && storedTemp !== "default")
        onPatch({ temperature: "default" })
      return
    }
    const n = Number(next)
    if (Number.isFinite(n) && n >= 0 && n <= 2 && n !== storedTemp)
      onPatch({ temperature: n })
  }
  return (
    <Dialog>
      <DialogTrigger asChild>
        <button
          aria-label="agent settings"
          title="Agent settings"
          className="flex h-7 w-7 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground"
        >
          <Settings2 className="h-3.5 w-3.5" />
        </button>
      </DialogTrigger>
      <DialogContent aria-describedby={undefined} className="sm:max-w-sm min-w-3xl">
        <DialogHeader>
          <DialogTitle>Agent settings</DialogTitle>
          <DialogDescription>
            Agent capabilities for this deployment.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-1">
          {ROWS.map((row) => {
            const on = flags?.[row.key] !== false
            return (
              <div
                key={row.key}
                className="flex items-center gap-3 py-1"
              >
                <Switch
                  id={`flag-${row.key}`}
                  aria-label={row.label}
                  checked={on}
                  onCheckedChange={(checked) =>
                    onPatch({ [row.key]: checked })
                  }
                />
                <div className="min-w-0">
                  <div className="text-xs font-medium">{row.label}</div>
                  <div className="text-micro leading-tight text-muted-foreground">
                    {row.hint}
                  </div>
                </div>
              </div>
            )
          })}
          <div className="flex items-center gap-3 py-1">
            <Select
              value={flags?.reasoning_effort ?? "high"}
              onValueChange={(v) =>
                onPatch({
                  reasoning_effort:
                    v as AgentFlags["reasoning_effort"],
                })
              }
            >
              <SelectTrigger
                aria-label="Reasoning effort"
                className="h-6 w-20 shrink-0 text-xs"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent position="popper" side="top" align="start">
                <SelectItem value="default">default</SelectItem>
                <SelectItem value="low">low</SelectItem>
                <SelectItem value="high">high</SelectItem>
                <SelectItem value="max">max</SelectItem>
              </SelectContent>
            </Select>
            <div className="min-w-0">
              <div className="text-xs font-medium">Reasoning effort</div>
              <div className="text-micro leading-tight text-muted-foreground">
                glm-5.3+ thinking depth — defaults to high
              </div>
            </div>
          </div>
          <div className="flex items-center gap-3 py-1">
            <Input
              key={String(storedTemp)}
              aria-label="Temperature"
              type="number"
              min={0}
              max={2}
              step={0.05}
              defaultValue={
                typeof storedTemp === "number" ? storedTemp : ""
              }
              placeholder="0.2"
              onBlur={(e) => commitTemp(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") e.currentTarget.blur()
              }}
              className="h-6 w-20 shrink-0 text-xs"
            />
            <div className="min-w-0">
              <div className="text-xs font-medium">Temperature</div>
              <div className="text-micro leading-tight text-muted-foreground">
                sampling 0–2 — empty = provider default (0.2)
              </div>
            </div>
          </div>
          <div className="flex items-center gap-3 py-1">
            <Select
              value={flags?.ingest_mode ?? "auto"}
              onValueChange={(v) =>
                onPatch({ ingest_mode: v as IngestMode })
              }
            >
              <SelectTrigger
                aria-label="Graph ingest"
                className="h-6 w-20 shrink-0 text-xs"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent position="popper" side="top" align="start">
                <SelectItem value="off">off</SelectItem>
                <SelectItem value="ask">ask</SelectItem>
                <SelectItem value="auto">auto</SelectItem>
              </SelectContent>
            </Select>
            <div className="min-w-0">
              <div className="text-xs font-medium">Graph ingest</div>
              <div className="text-micro leading-tight text-muted-foreground">
                auto saves fetched records to this chat's graph
              </div>
            </div>
          </div>
          <div className="flex items-center gap-3 py-1">
            <Input
              key={storedDir}
              aria-label="Skills dir"
              defaultValue={storedDir}
              onBlur={(e) => commitDir(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") e.currentTarget.blur()
              }}
              placeholder="/path/to/skills"
              spellCheck={false}
              className="h-7 w-56 shrink-0 font-mono text-micro"
            />
            <div className="min-w-0">
              <div className="text-xs font-medium">Skills dir</div>
              <div className="text-micro leading-tight text-muted-foreground">
                extra folder of SKILL.md skills — empty = suite +
                workspace only
              </div>
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
