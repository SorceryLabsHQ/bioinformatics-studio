/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Standalone sub-windows opened by a tab's "Move to New Window":
 *
 *   ?terminal-window=<tab-id>&name=<title>   bare window on a live pty
 *   ?file-ws=<ws>&file-path=<path>           bare window on one file
 *   ?ngl-window=<key>&title=<title>          a viewer node's full NGL output
 *   ?chat-window=<session-id>                one chat, popped out
 *   ?campaign-window=<id>&name=<title>       a campaign's provenance page
 *   ?hub-window=1                            the Sorcery Hub registry UI
 *
 * These windows run the same bundle with their own store instances, but
 * they are VIEWS, not a workbench — pane layout, focused pane, etc. must
 * never persist from them or the next main-window reload would restore
 * a one-tab layout. Parsed once at module load. */

export type StandaloneWindow =
  | { kind: "terminal"; sessionId: string; name: string }
  | { kind: "file"; ws: string; path: string; title: string }
  | { kind: "ngl"; key: string; title: string }
  | { kind: "chat"; sessionId: string }
  | { kind: "campaign"; campaignId: string; name: string }
  | { kind: "hub" }

/* Factored out of the module-load IIFE so tests can exercise the parser
 * without importing globals before jsdom/hooks are ready. */
export function parseStandalone(search: string): StandaloneWindow | null {
  const p = new URLSearchParams(search)
  const term = p.get("terminal-window")
  if (term)
    return {
      kind: "terminal",
      sessionId: term,
      name: p.get("name") ?? "Terminal",
    }
  const ngl = p.get("ngl-window")
  if (ngl)
    return { kind: "ngl", key: ngl, title: p.get("title") ?? "NGL Viewer" }
  const chat = p.get("chat-window")
  if (chat) return { kind: "chat", sessionId: chat }
  const campaign = p.get("campaign-window")
  if (campaign)
    return {
      kind: "campaign",
      campaignId: campaign,
      name: p.get("name") ?? campaign,
    }
  if (p.get("hub-window")) return { kind: "hub" }
  const ws = p.get("file-ws")
  const path = p.get("file-path")
  if (ws !== null && path !== null)
    return {
      kind: "file",
      ws,
      path,
      title: path.split("/").pop() ?? path,
    }
  return null
}

export const standaloneWindow: StandaloneWindow | null = (() => {
  if (typeof window === "undefined") return null // tests run in node
  return parseStandalone(window.location.search)
})()
