/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import type { PermissionMode } from "@/lib/api"

const MODES: { id: PermissionMode; hint: string }[] = [
  { id: "apprentice", hint: "read-only — suggests, never acts" },
  { id: "adept", hint: "asks before acting" },
  { id: "scribe", hint: "acts inside the canvas" },
  { id: "archmage", hint: "full autonomy" },
]

/** The armed permission mode — a real PATCH /flags control, not a
 *  chat hint. Kept visibly in the composer so the user always knows
 *  what authority the agent has right now (the "asks again and again"
 *  post-mortem: the mode must be unmistakable). */
export function ModeSelect({
  mode,
  onMode,
}: {
  mode: PermissionMode
  onMode: (mode: PermissionMode) => void
}) {
  return (
    <Select
      value={mode}
      onValueChange={(v) => onMode(v as PermissionMode)}
    >
      <SelectTrigger
        aria-label="permission mode"
        size="sm"
        className="h-6 gap-1 rounded-md border-transparent px-2 font-mono text-micro capitalize shadow-none hover:bg-accent/60 focus-visible:ring-1 [&_svg]:size-3"
      >
        <SelectValue />
      </SelectTrigger>
      {/* popper sizes to content — no scroll arrows for a 4-item menu
          — and opens upward since the controls row sits at the bottom */}
      <SelectContent position="popper" side="top" align="start" sideOffset={4} className="min-w-44">
        {MODES.map((m) => (
          <SelectItem
            key={m.id}
            value={m.id}
            hint={m.hint}
            className="font-mono text-xs"
          >
            <span className="capitalize">{m.id}</span>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}
