/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useEffect, useState } from "react"
import { Clock3 } from "lucide-react"
import type { AgentModelInfo } from "@/lib/api"
import { cacheAge, priceClock } from "@/lib/turn-stats"

function useClock() {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  return now
}

export function PricingTimer({ status }: { status: NonNullable<AgentModelInfo["pricing_status"]> }) {
  const now = useClock()
  return (
    <span
      className="cursor-default rounded px-1 py-0.5 font-mono text-micro text-muted-foreground"
      title={`OpenRouter price book fetched ${new Date(status.fetched_at * 1000).toLocaleString()}. Last-good prices are valid until ${new Date(status.expires_at * 1000).toLocaleString()}; expired prices block new requests. Listed USD rates include gateway markup. Actual OpenRouter-reported costs account for cache writes and provider-specific pricing.`}
    >
      {priceClock(status, now)}
    </span>
  )
}

export function CacheActivityTimer({ at, kind }: { at: number; kind: "hit" | "write" }) {
  const now = useClock()
  return (
    <span
      className="flex cursor-default items-center gap-1 rounded px-1 py-0.5 font-mono text-micro leading-none text-muted-foreground"
      title="Time since the last reported cache hit or write for this model in this chat. Cache expiry is controlled by the upstream provider; this is not an expiry countdown. OpenRouter routing stickiness is separate from prompt-cache retention."
      aria-label={`Last cache ${kind} ${cacheAge(at, now)} ago; provider-controlled expiry`}
    >
      <Clock3 className="size-3" />
      {kind} {cacheAge(at, now)} ago
    </span>
  )
}
