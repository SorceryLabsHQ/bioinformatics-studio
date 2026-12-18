/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Terminal toolbar stats — stacked mono LABEL/value cells, uppercase gray
 * labels, values threshold-colored (green <60 < yellow <80+ red),
 * SERVER IP blue, STATUS tracking the live channel (LIVE/CONN/DISC).
 *
 * Data path: the backend publishes `system.stats` on the /ws channel
 * every 2s — so STATUS honestly reflects the pipe delivering the
 * numbers. One REST fetch paints the first frame; a ws.open re-fetch
 * covers the gap between socket connect and the first push. */

import { useEffect, useState } from "react"
import { api, type SystemStats } from "@/lib/api"
import { subscribeWs, wsConnected } from "@/lib/ws"
import { useStatsVisible } from "@/lib/appearance"
import { cn } from "@/lib/utils"

function tone(pct: number) {
  if (pct >= 80) return "text-red-400"
  if (pct >= 60) return "text-yellow-400"
  return "text-green-400"
}

/** 3661 → "1h 1m"; the cell stays mono and one-line at any age */
function fmtUptime(s: number) {
  const d = Math.floor(s / 86400)
  const h = Math.floor((s % 86400) / 3600)
  const m = Math.floor((s % 3600) / 60)
  if (d > 0) return `${d}d ${h}h`
  if (h > 0) return `${h}h ${m}m`
  if (m > 0) return `${m}m`
  return `${Math.floor(s)}s`
}

type Conn = "connected" | "connecting" | "disconnected"

function Cell({
  label,
  className,
  title,
  children,
}: {
  label: string
  className?: string
  title?: string
  children: React.ReactNode
}) {
  return (
    <div className="flex flex-col justify-center leading-tight" title={title}>
      <span className="font-mono text-xs tracking-wider text-muted-foreground">
        {label}
      </span>
      <span className={cn("font-mono text-xs tabular-nums", className)}>
        {children}
      </span>
    </div>
  )
}

const STATUS: Record<Conn, { text: string; cls: string }> = {
  connected: { text: "LIVE", cls: "text-green-400" },
  connecting: { text: "CONN", cls: "text-yellow-400" },
  disconnected: { text: "DISC", cls: "text-red-400" },
}

export function TerminalStats() {
  // Appearance → "Terminal stats" hides the strip entirely — and skips
  // the ws subscription + REST paint while it's off. `cells` is the
  // per-cell filter the same section exposes.
  const { visible, cells } = useStatsVisible()
  const [stats, setStats] = useState<SystemStats | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [conn, setConn] = useState<Conn>(
    wsConnected() ? "connected" : "connecting"
  )

  useEffect(() => {
    if (!visible) return
    let alive = true
    const fetchOnce = () =>
      api
        .systemStats()
        .then((s) => {
          if (!alive) return
          setStats(s)
          setError(null)
        })
        .catch((e: unknown) => {
          if (alive) setError(e instanceof Error ? e.message : "unreachable")
        })

    fetchOnce() // first paint before the first 2s push lands
    const un = subscribeWs((ev) => {
      if (ev.type === "ws.open") {
        setConn("connected")
        fetchOnce() // reconnect — cover the push gap
      } else if (ev.type === "ws.closed") {
        setConn("disconnected")
      } else if (ev.type === "system.stats") {
        setStats(ev.data as SystemStats)
        setError(null)
      }
    })
    // subscribed after ws.open fired → resync once
    setConn(wsConnected() ? "connected" : "connecting")
    return () => {
      alive = false
      un()
    }
  }, [visible])

  if (!visible || cells.size === 0) return null

  // loading branch — same cells with Loading.../Connecting... + a
  // CONNECTION cell, exactly like the original component
  if (!stats) {
    return (
      <div className="flex items-center gap-6 px-3">
        {cells.has("cpu") && (
          <Cell label="CPU USAGE" className="text-muted-foreground">
            {error ? "Error" : conn === "connecting" ? "Connecting..." : "Loading..."}
          </Cell>
        )}
        {cells.has("ram") && (
          <Cell label="RAM USAGE" className="text-muted-foreground">
            {error ? "Error" : conn === "connecting" ? "Connecting..." : "Loading..."}
          </Cell>
        )}
        {cells.has("status") && (
          <Cell label="STATUS" className={STATUS[conn].cls}>
            {STATUS[conn].text}
          </Cell>
        )}
        {error && (
          <Cell label="ERROR" className="text-red-400" title={error}>
            FAIL
          </Cell>
        )}
      </div>
    )
  }

  return (
    <div className="flex items-center gap-6 px-3">
      {cells.has("cpu") && (
        <Cell
          label="CPU USAGE"
          className={tone(stats.cpu_pct)}
          title={`${stats.cpu_count} cores`}
        >
          {stats.cpu_pct.toFixed(1)}%
        </Cell>
      )}
      {cells.has("ram") && (
        <Cell
          label="RAM USAGE"
          className={tone(stats.mem_pct)}
          title={`${stats.mem_used_mb}/${stats.mem_total_mb} MB`}
        >
          {stats.mem_pct.toFixed(1)}%
        </Cell>
      )}
      {cells.has("gpu") && stats.gpu_pct != null && (
        <Cell
          label="GPU USAGE"
          className={tone(stats.gpu_pct)}
          title={
            stats.gpu_name
              ? `${stats.gpu_name} · VRAM ${stats.gpu_mem_used_mb ?? "?"}/${stats.gpu_mem_total_mb ?? "?"} MB`
              : `VRAM ${stats.gpu_mem_used_mb ?? "?"}/${stats.gpu_mem_total_mb ?? "?"} MB`
          }
        >
          {stats.gpu_pct.toFixed(1)}%
        </Cell>
      )}
      {cells.has("disk") && stats.disk_pct != null && (
        <Cell
          label="DISK USAGE"
          className={tone(stats.disk_pct)}
          title={`${stats.disk_free_gb} GB free of ${stats.disk_total_gb} GB — volume holding the data dir`}
        >
          {stats.disk_pct.toFixed(1)}%
        </Cell>
      )}
      {cells.has("load") && stats.load1 != null && (
        <Cell
          label="LOAD"
          className={tone(
            Math.min(100, (stats.load1 / (stats.cpu_count || 1)) * 100)
          )}
          title={`load avg 1m ${stats.load1.toFixed(2)} · 5m ${stats.load5?.toFixed(2)} · 15m ${stats.load15?.toFixed(2)} (${stats.cpu_count} cores)`}
        >
          {stats.load1.toFixed(2)}
        </Cell>
      )}
      {cells.has("ip") && (
        <Cell label="SERVER IP" className="text-blue-400">
          {stats.server_ip}
        </Cell>
      )}
      {cells.has("uptime") && stats.uptime_s != null && (
        <Cell label="UPTIME" title="backend process uptime">
          {fmtUptime(stats.uptime_s)}
        </Cell>
      )}
      {cells.has("status") && (
        <Cell label="STATUS" className={STATUS[conn].cls}>
          {STATUS[conn].text}
        </Cell>
      )}
      {error && (
        <Cell label="ERROR" className="text-red-400" title={error}>
          FAIL
        </Cell>
      )}
    </div>
  )
}
