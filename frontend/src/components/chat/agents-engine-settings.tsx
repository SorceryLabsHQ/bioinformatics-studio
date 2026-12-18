/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* AgentsEngineSettings — the "Settings" tab of the Agents dialog.
 * The routine engine's knobs, stored as ONE user-scope JSON setting
 * (`agent.routines`) through /api/settings — the backend falls back
 * to its env defaults for anything empty/0, so placeholders show the
 * default rather than storing it. */

import { useEffect, useState } from "react"
import { toast } from "sonner"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { api } from "@/lib/api"
import { useChat } from "@/stores/chat"
import { useAuth } from "@/stores/auth"
import { usePlan, isPaidPlan } from "@/lib/plan"

type RoutinePrefs = {
  enabled?: boolean
  model?: string
  max_steps?: number
  token_budget?: number
  max_fires_per_hour?: number
  fail_streak_disable?: number
  max_routines?: number
}

function NumField({
  label,
  hint,
  placeholder,
  value,
  onCommit,
}: {
  label: string
  hint: string
  placeholder: string
  value: number | undefined
  onCommit: (n: number | undefined) => void
}) {
  return (
    <div className="flex items-center gap-3 py-1">
      <Input
        key={String(value ?? "")}
        aria-label={label}
        type="number"
        min={0}
        defaultValue={value ?? ""}
        placeholder={placeholder}
        onBlur={(e) => {
          const raw = e.target.value.trim()
          const n = raw ? Number(raw) : undefined
          if (raw && Number.isFinite(n)) onCommit(n)
          else if (!raw) onCommit(undefined)
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") e.currentTarget.blur()
        }}
        className="h-7 w-24 shrink-0 text-xs"
      />
      <div className="min-w-0">
        <div className="text-xs font-medium">{label}</div>
        <div className="text-micro leading-tight text-muted-foreground">
          {hint}
        </div>
      </div>
    </div>
  )
}

export function AgentsEngineSettings() {
  const [prefs, setPrefs] = useState<RoutinePrefs | null>(null)
  const models = useChat((s) => s.models)
  /* free plans arm only zero-cost models — same rule as the chat
   * picker; the saved value stays so the select can display it */
  const plan = usePlan(useAuth((s) => s.user?.firebase_uid))
  const usableModels = isPaidPlan(plan)
      ? models
      : models.filter((m) => m.free !== false || m.name === prefs?.model)
  useEffect(() => {
    api
      .getSetting("agent.routines", "user")
      .then((r) =>
        setPrefs(
          r?.value && typeof r.value === "object"
            ? (r.value as RoutinePrefs)
            : {}
        )
      )
      .catch(() => setPrefs({}))
  }, [])
  const patch = (p: Partial<RoutinePrefs>) => {
    const next = { ...(prefs ?? {}), ...p }
    setPrefs(next)
    void api
      .setSetting("agent.routines", next, "user")
      .catch(() => toast.error("couldn't save agent settings"))
  }
  const enabled = prefs?.enabled !== false
  return (
    <div className="flex flex-col gap-4">
      <section className="flex items-start justify-between gap-4">
        <div>
          <h3 className="mb-1 text-sm font-medium">Agents</h3>
          <p className="max-w-md text-xs leading-relaxed text-muted-foreground">
            Scheduled and event-driven routines that run the agent for
            you. These are the brakes on what a background run may do.
          </p>
        </div>
        <Switch
          aria-label="Agents enabled"
          checked={enabled}
          onCheckedChange={(v) => patch({ enabled: v })}
        />
      </section>
      {!enabled && (
        <p className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
          Agents are paused — no schedule, watch, hook, or mention will
          fire until you turn them back on.
        </p>
      )}
      <section className="space-y-1">
        <div className="flex items-center gap-3 py-1">
          <Select
            value={prefs?.model || "__default"}
            onValueChange={(v) =>
              patch({ model: v === "__default" ? "" : v })
            }
          >
            <SelectTrigger
              aria-label="Default agent model"
              className="h-7 w-56 shrink-0 text-xs"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="__default">
                Default (chat model)
              </SelectItem>
              {usableModels.map((m) => (
                <SelectItem key={m.name} value={m.name}>
                  {m.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <div className="min-w-0">
            <div className="text-xs font-medium">Default model</div>
            <div className="text-micro leading-tight text-muted-foreground">
              model for agents that don't pick their own
            </div>
          </div>
        </div>
        <NumField
          label="Max steps per run"
          hint="tool calls a single run may make — stops runaway loops"
          placeholder="25"
          value={prefs?.max_steps}
          onCommit={(n) => patch({ max_steps: n })}
        />
        <NumField
          label="Token budget per run"
          hint="total tokens a run may spend before it's cut off"
          placeholder="120000"
          value={prefs?.token_budget}
          onCommit={(n) => patch({ token_budget: n })}
        />
        <NumField
          label="Max runs per hour"
          hint="per agent — a watch loop can never fire faster than this"
          placeholder="30"
          value={prefs?.max_fires_per_hour}
          onCommit={(n) => patch({ max_fires_per_hour: n })}
        />
        <NumField
          label="Auto-pause after failures"
          hint="consecutive failed runs that pause an agent — 0 = never"
          placeholder="3"
          value={prefs?.fail_streak_disable}
          onCommit={(n) => patch({ fail_streak_disable: n })}
        />
        <NumField
          label="Max agents"
          hint="how many agents you may keep"
          placeholder="50"
          value={prefs?.max_routines}
          onCommit={(n) => patch({ max_routines: n })}
        />
      </section>
    </div>
  )
}
