/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useEffect, useRef } from "react"
import { Terminal } from "@xterm/xterm"
import { FitAddon } from "@xterm/addon-fit"
import { WebglAddon } from "@xterm/addon-webgl"
import { resolvedMode } from "@/lib/appearance"
import { authToken, createWs, wsBase, type WsLike } from "@/lib/api"
import { registerTerminalSink } from "@/lib/studio"
import "@xterm/xterm/css/xterm.css"

/* Binary frames both ways — input as bytes, output as bytes; JSON text
 * frames are control only (resize/exit). Sessions live backend-side
 * keyed by the tab id, so remounts reattach + replay scrollback. */

function cssColor(name: string, fallback: string): string {
  const v = getComputedStyle(document.documentElement)
    .getPropertyValue(name)
    .trim()
  if (!v) return fallback
  // oklch()/lab() — rasterize 1px and read sRGB bytes (xterm wants hex)
  const c = document.createElement("canvas")
  c.width = c.height = 1
  const ctx = c.getContext("2d", { willReadFrequently: true })
  if (!ctx) return fallback
  try {
    ctx.fillStyle = v
    ctx.clearRect(0, 0, 1, 1)
    ctx.fillRect(0, 0, 1, 1)
    const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data
    return `#${((1 << 24) | (r << 16) | (g << 8) | b).toString(16).slice(1)}`
  } catch {
    return fallback
  }
}

function xtermTheme() {
  const dark = resolvedMode() === "dark"
  /* 16-color ANSI palette — Ghostty-adjacent hues tuned to the app's
   * dark/light surfaces. This is what colors ls/grep/git output, the
   * prompt segments, and every TUI: without it xterm's stock palette
   * reads flat and muddy against our background. */
  const ansi = dark
    ? {
        black: "#45475a",
        red: "#f38ba8",
        green: "#a6e3a1",
        yellow: "#f9e2af",
        blue: "#89b4fa",
        magenta: "#cba6f7",
        cyan: "#94e2d5",
        white: "#bac2de",
        brightBlack: "#585b70",
        brightRed: "#f38ba8",
        brightGreen: "#a6e3a1",
        brightYellow: "#f9e2af",
        brightBlue: "#89b4fa",
        brightMagenta: "#cba6f7",
        brightCyan: "#94e2d5",
        brightWhite: "#a6adc8",
      }
    : {
        black: "#24292f",
        red: "#cf222e",
        green: "#116329",
        yellow: "#9a6700",
        blue: "#0969da",
        magenta: "#8250df",
        cyan: "#1b7c83",
        white: "#6e7781",
        brightBlack: "#57606a",
        brightRed: "#a40e26",
        brightGreen: "#1a7f37",
        brightYellow: "#7d4e00",
        brightBlue: "#218bff",
        brightMagenta: "#a475f9",
        brightCyan: "#3192aa",
        brightWhite: "#8c959f",
      }
  return {
    background: cssColor("--content", dark ? "#0a0a0a" : "#ffffff"),
    foreground: cssColor("--foreground", dark ? "#e5e5e5" : "#171717"),
    cursor: cssColor("--primary", dark ? "#e5e5e5" : "#171717"),
    cursorAccent: cssColor("--content", dark ? "#0a0a0a" : "#ffffff"),
    selectionBackground: cssColor(
      "--accent",
      dark ? "#3f3f46" : "#e5e5e5"
    ),
    selectionForeground: cssColor(
      "--foreground",
      dark ? "#e5e5e5" : "#171717"
    ),
    ...ansi,
  }
}

export function TerminalView({ sessionId }: { sessionId: string }) {
  const hostRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const host = hostRef.current
    if (!host) return

    const term = new Terminal({
      fontSize: 12.5,
      // same stack as the code editor — one typeface across the IDE
      fontFamily: "'Geist Mono', ui-monospace, SFMono-Regular, Menlo, monospace",
      lineHeight: 1.2,
      cursorBlink: true,
      scrollback: 5000,
      theme: xtermTheme(),
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(host)
    try {
      term.loadAddon(new WebglAddon())
    } catch {
      /* canvas/DOM fallback — WebGL unavailable (e.g. remote desktop) */
    }
    fit.fit()

    const enc = new TextEncoder()
    let ws: WsLike | null = null
    let retries = 0
    let disposed = false

    const connect = () => {
      ws = createWs(
        `${wsBase()}/ws/terminal/${encodeURIComponent(sessionId)}?rows=${term.rows}&cols=${term.cols}${sessionId.startsWith("tmux:") ? "&type=tmux" : ""}&token=${encodeURIComponent(authToken.get() ?? "")}`
      )
      ws.binaryType = "arraybuffer"
      let fatalError = false
      ws.onmessage = (e) => {
        if (typeof e.data === "string") {
          try {
            const ctl = JSON.parse(e.data)
            if (ctl.type === "exit")
              term.write("\r\n\x1b[90m[process exited]\x1b[0m\r\n")
            else if (ctl.type === "error") {
              fatalError = true
              const msg = typeof ctl.message === "string" ? ctl.message : "terminal error"
              term.write(`\r\n\x1b[31m[${msg}]\x1b[0m\r\n`)
            }
          } catch {
            /* stray text frame — ignore */
          }
          return
        }
        term.write(new Uint8Array(e.data))
      }
      ws.onopen = () => {
        retries = 0
      }
      ws.onclose = (e) => {
        if (disposed) return
        // 4401 dead session / 4403 no OS binding — retrying can't fix either
        if (e.code === 4401 || e.code === 4403) {
          term.write(
            `\r\n\x1b[31m[${e.code === 4401 ? "session expired — sign in again" : "no OS account bound — terminal unavailable"}]\x1b[0m\r\n`
          )
          if (e.code === 4401) window.dispatchEvent(new Event("sorcery:unauth"))
          return
        }
        // backend sent a typed error then closed (e.g. spawn failure) —
        // reconnecting just repeats the same message
        if (fatalError || e.code === 1011) {
          if (!fatalError)
            term.write("\r\n\x1b[31m[terminal failed to start]\x1b[0m\r\n")
          return
        }
        if (retries < 5) {
          retries += 1
          term.write(`\r\n\x1b[90m[reconnecting ${retries}/5…]\x1b[0m\r\n`)
          setTimeout(() => !disposed && connect(), 800)
        } else {
          term.write("\r\n\x1b[31m[disconnected]\x1b[0m\r\n")
        }
      }
      ws.onerror = () => ws?.close()
    }
    connect()

    // studio_control(stage, "terminal") — the agent types a command at
    // the prompt WITHOUT a newline; the user always presses Enter
    const unSink = registerTerminalSink(sessionId, (text) => {
      if (ws?.readyState !== 1 /* OPEN */) return false
      ws.send(enc.encode(text))
      return true
    })

    const disData = term.onData((d) => {
      if (ws?.readyState === 1 /* OPEN */) ws.send(enc.encode(d))
    })
    const disResize = term.onResize(({ rows, cols }) => {
      if (ws?.readyState === 1 /* OPEN */)
        ws.send(JSON.stringify({ type: "resize", rows, cols }))
    })
    const ro = new ResizeObserver(() => {
      try {
        fit.fit()
      } catch {
        /* hidden pane — fit when visible again */
      }
    })
    ro.observe(host)

    // live theme/accent flips — class changes cover light↔dark, style
    // covers applyAccent/applyFontSize writing inline vars on the root
    const themeObs = new MutationObserver(() => {
      term.options.theme = xtermTheme()
    })
    themeObs.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "style"],
    })

    return () => {
      disposed = true
      themeObs.disconnect()
      ro.disconnect()
      unSink()
      disData.dispose()
      disResize.dispose()
      ws?.close()
      term.dispose()
    }
  }, [sessionId])

  return (
    <div
      ref={hostRef}
      className="h-full w-full overflow-hidden bg-content pl-2 pt-1"
    />
  )
}
