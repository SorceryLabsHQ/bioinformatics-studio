/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import type { ReactNode } from "react"
import { Lock, Sparkles } from "lucide-react"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import type { AgentModelInfo } from "@/lib/api"
import { LABS_URL } from "@/lib/config"

/** friendly source label — gateway rows carry the real upstream in
 *  `family` (openrouter / zai / ollama); direct providers name
 *  themselves. Ollama-backed models read "local" since they run on
 *  this machine, metered or not. */
function sourceOf(m: AgentModelInfo): string | null {
  const src = `${m.family ?? ""} ${m.provider ?? ""} ${m.name}`.toLowerCase()
  if (src.includes("ollama") || src.includes("vllm")) return "local"
  if (src.includes("zai")) return "z.ai"
  if (src.includes("openrouter")) return "openrouter"
  if (src.includes("bedrock")) return "bedrock"
  return m.provider ?? null
}

function metaFor(m: AgentModelInfo): string | undefined {
  /* no per-model pricing here by product decision — the picker is for
   * picking, not metering; cost pressure lives on the upgrade path */
  const bits = [
    sourceOf(m),
    m.context_length ? `${Math.round(m.context_length / 1024)}k ctx` : null,
  ].filter(Boolean)
  return bits.length ? bits.join(" · ") : undefined
}

/** 'gateway:glm-5' → 'glm-5' — the registry prefixes non-ollama specs
 *  (ollama tags carry real colons, so strip only a known provider
 *  prefix); hosted lineup names arrive already bare. Deduping locked
 *  rows needs the bare form or a live 'gateway:x' never matches a
 *  declared 'x'. */
function bareName(m: AgentModelInfo): string {
  const p = m.provider
  return p && p !== "ollama" && m.name.startsWith(`${p}:`)
    ? m.name.slice(p.length + 1)
    : m.name
}

/** item hint = provider/ctx metadata + a green "free" marker for
 *  zero-cost models (local daemons, provider free tiers). No
 *  capability words and no pricing by product decision — the picker
 *  row stays a name plus where it runs. */
function itemHint(m: AgentModelInfo): ReactNode {
  const meta = metaFor(m)
  if (!meta && !m.free) return undefined
  return (
    <>
      {meta}
      {meta && m.free ? " · " : null}
      {m.free && <span className="text-emerald-500">free</span>}
    </>
  )
}

/** Per-chat model picker — a Select fed by the backend's installed-
 *  model list with provider/ctx/free hints. An empty list (daemon
 *  offline, unprobed) shows a "no model found" trigger.
 *
 *  On a free plan the hosted catalog renders as a locked "cloud"
 *  section: every row links out to the upgrade page, so a free user
 *  can always see what a paid plan would unlock (incl. when nothing
 *  local is installed at all). */
export function ModelSelect({
  model,
  models,
  onModel,
  onOpen,
  hosted,
  freePlan,
  upgradeUrl = `${LABS_URL}/pricing`,
}: {
  model: string | null
  models: AgentModelInfo[]
  onModel: (model: string) => void
  /** fired when the dropdown opens — the catalog goes stale between
   *  init and now (daemons start, keys get saved), so callers refetch */
  onOpen?: () => void
  /** paid-tier cloud catalog (backend /api/agent/models `hosted`) —
   *  rendered locked when `freePlan` is set */
  hosted?: AgentModelInfo[]
  /** true ⇒ metered (free === false) + hosted rows render locked */
  freePlan?: boolean
  /** where locked rows + the upgrade link point — labs pricing page */
  upgradeUrl?: string
}) {
  // a model the list doesn't know (renamed/removed upstream) still
  // renders — Select can't display a value with no item
  const options =
    model && !models.some((m) => m.name === model)
      ? [{ name: model }, ...models]
      : models
  /* free plan: metered rows (the gateway and paid provider tiers) are
   * hidden outright. A metered ARMED model gets no exception — it
   * must not stay active on a free plan: it's filtered here and the
   * trigger shows the placeholder until the re-arm hook (or the user)
   * picks something runnable. */
  const usable = freePlan
    ? options.filter((m) => m.free !== false)
    : options
  const empty = usable.length === 0
  /* locked cloud rows — free plan only: the declared hosted lineup
   * plus the live metered rows, deduped by bare name against each
   * other and the usable list */
  const locked = freePlan
    ? (() => {
        const taken = new Set(usable.map(bareName))
        const rows: AgentModelInfo[] = []
        for (const m of [
          ...(hosted ?? []),
          ...options.filter((o) => o.free === false),
        ]) {
          const bare = bareName(m)
          if (taken.has(bare)) continue
          taken.add(bare)
          rows.push(m)
        }
        return rows
      })()
    : []

  return (
    <Select
      value={model ?? ""}
      onValueChange={onModel}
      disabled={empty && locked.length === 0}
      onOpenChange={(o) => {
        if (o) onOpen?.()
      }}
    >
      <SelectTrigger
        aria-label="model"
        size="sm"
        className="h-6 gap-1 rounded-md border-transparent px-2 font-mono text-micro shadow-none hover:bg-accent/60 focus-visible:ring-1 [&_svg]:size-3"
      >
        <SelectValue
          placeholder={
            empty && locked.length ? "no model — upgrade ↗" : "no model found"
          }
        />
      </SelectTrigger>
      <SelectContent
        position="popper"
        side="top"
        align="start"
        sideOffset={4}
        className="max-h-80"
      >
        {usable.map((m) => (
          <SelectItem
            key={m.name}
            value={m.name}
            hint={itemHint(m)}
            className="font-mono text-xs"
          >
            {m.name}
          </SelectItem>
        ))}
        {empty && locked.length === 0 && (
          <div className="px-2 py-1.5 font-mono text-micro text-muted-foreground">
            no local models — enable one in Settings → Integrations
          </div>
        )}
        {locked.length > 0 && (
          <>
            <SelectSeparator />
            <div className="px-2 pb-0.5 pt-1.5 font-mono text-micro text-muted-foreground">
              cloud · paid plans
            </div>
            {locked.map((m) => (
              <a
                key={m.name}
                data-track="upgrade-model"
                href={upgradeUrl}
                target="_blank"
                rel="noreferrer"
                title={`${m.name} — available on paid plans`}
                className="relative flex w-full items-center gap-2 rounded-sm px-2 py-1.5 font-mono text-xs text-muted-foreground outline-none hover:bg-accent hover:text-accent-foreground"
              >
                <Lock className="size-3 shrink-0" />
                <span className="truncate">{bareName(m)}</span>
                <span className="text-micro text-amber-500">pro</span>
                {metaFor(m) && (
                  <span className="ml-auto inline-flex items-center gap-1 text-micro">
                    {metaFor(m)}
                  </span>
                )}
              </a>
            ))}
          </>
        )}
        {freePlan && (
          <>
            <SelectSeparator />
            <a
              data-track="upgrade-model"
              href={upgradeUrl}
              target="_blank"
              rel="noreferrer"
              className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 font-mono text-micro text-primary outline-none hover:bg-accent"
            >
              <Sparkles className="size-3 shrink-0" />
              upgrade to Pro →
            </a>
          </>
        )}
      </SelectContent>
    </Select>
  )
}
