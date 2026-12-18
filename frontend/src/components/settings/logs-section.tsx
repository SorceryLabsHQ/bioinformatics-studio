/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useEffect, useState } from "react"
import { Activity } from "lucide-react"
import { api, type Run } from "@/lib/api"
import { RunList } from "@/components/runs/run-list"

/** Your own runs — /api/runs is already owner-scoped server-side.
 *  Admin → Logs shows every user's runs via the same RunList. */
export function LogsSection() {
  const [runs, setRuns] = useState<Run[] | null>(null)

  useEffect(() => {
    const load = () => api.runs().then((r) => setRuns(r.runs)).catch(() => setRuns([]))
    load()
    const t = setInterval(load, 5000)
    return () => clearInterval(t)
  }, [])

  if (runs === null)
    return (
      <div className="flex h-full items-center justify-center text-muted-foreground">
        <Activity className="mr-2 h-4 w-4 animate-pulse" /> loading runs…
      </div>
    )

  if (runs.length === 0)
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 text-muted-foreground">
        <Activity className="h-5 w-5" />
        <div className="text-sm">No runs yet</div>
        <div className="text-micro">Cast a flow and the run instance lands here.</div>
      </div>
    )

  return (
    <div className="mx-auto max-w-3xl py-6">
      <RunList runs={runs} />
    </div>
  )
}
