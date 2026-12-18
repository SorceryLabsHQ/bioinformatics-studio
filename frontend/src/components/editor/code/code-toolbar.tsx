/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* CodeToolbar — the slim action strip above Monaco for script files
 * (.py / .r / .sh). Plain text, JSON, markdown etc. open without it.
 *
 * Run/Format pipe the file into the shared "run" terminal tab —
 * visible, scrollable, Ctrl+C-able, and it uses the user's real shell
 * so a missing tool prints a normal error instead of a silent no-op.
 * The env picker is the same conda/venv list the runbook chrome shows;
 * the choice is remembered per file (localStorage, not the document —
 * a .py has no env block to write). */

import { useEffect, useState } from "react"
import { Play, Puzzle, Wand2 } from "lucide-react"
import { codeToolbarFor, languageFor } from "@/lib/languages"
import { api, type PkgEnv } from "@/lib/api"
import { saveTab } from "@/lib/editor-bridge"
import { sendToTerminal } from "@/lib/studio"
import { absPath } from "@/stores/explorer"
import { usePanes, type PaneTab } from "@/stores/panes"
import { NodeCreateDialog } from "./node-create-dialog"

/* one dedicated terminal for toolbar runs — like VS Code reusing its
 * "Python" terminal. Reopening reattaches to the same pty session. */
const RUN_TAB = "term:run"

const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

const btn =
  "flex items-center gap-1 rounded px-1.5 py-1 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-40"

function dirOf(abs: string) {
  const i = abs.lastIndexOf("/")
  return i > 0 ? abs.slice(0, i) : "."
}

/** the shell command Run types into the terminal, per language */
function runCommand(lang: string, file: string, python: string) {
  const interp =
    lang === "python" ? python : lang === "r" ? "Rscript" : lang === "shell" ? "bash" : null
  if (!interp) return null
  return `cd ${sq(dirOf(file))} && ${sq(interp)} ${sq(file)}`
}

/** best-effort formatter per language; missing tools surface as shell
 *  errors in the run terminal. After it lands the file watcher reloads
 *  the buffer, so the editor just repaints. */
function formatCommand(lang: string, file: string, python: string) {
  const base = file.slice(file.lastIndexOf("/") + 1)
  const pre = `cd ${sq(dirOf(file))}`
  if (lang === "python")
    return `${pre} && (${sq(python)} -m ruff format ${sq(file)} 2>/dev/null || ${sq(python)} -m black -q ${sq(file)})`
  if (lang === "shell") return `${pre} && shfmt -w ${sq(file)}`
  if (lang === "r")
    return `${pre} && Rscript -e 'styler::style_file(${JSON.stringify(base)})'`
  return null
}

/** same conda/venv select the runbook chrome shows — but stored in
 *  localStorage per file, since a script has no doc env block. */
function PythonEnvSelect({
  tab,
  envs,
  onPick,
}: {
  tab: PaneTab
  envs: PkgEnv[]
  onPick: (env: PkgEnv | null) => void
}) {
  const key = `sorcery:fileenv:${tab.ws ?? ""}:${tab.path ?? ""}`
  const [current, setCurrent] = useState(() => {
    try {
      return localStorage.getItem(key) ?? ""
    } catch {
      return ""
    }
  })
  const pythonEnvs = envs.filter(
    (e) => e.manager === "conda" || e.manager === "venv"
  )
  const known = pythonEnvs.some((e) => e.id === current)

  // keep Run's interpreter resolution in sync without prop-threading
  useEffect(() => {
    onPick(pythonEnvs.find((e) => e.id === current) ?? null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current, envs])

  return (
    <select
      aria-label="python environment"
      title="Python environment Run/Format execute under"
      value={current}
      onChange={(e) => {
        const id = e.target.value
        setCurrent(id)
        try {
          if (id) localStorage.setItem(key, id)
          else localStorage.removeItem(key)
        } catch {
          /* private mode — the in-memory pick still applies */
        }
      }}
      className="h-6 max-w-36 truncate rounded border border-border bg-transparent px-1 text-[10px] text-muted-foreground"
    >
      <option value="">python: system</option>
      {pythonEnvs.map((e) => (
        <option key={e.id} value={e.id}>
          {e.name} ({e.manager})
        </option>
      ))}
      {current && !known && (
        <option value={current}>{current} (missing)</option>
      )}
    </select>
  )
}

export function CodeToolbar({ tab }: { tab: PaneTab }) {
  const lang = languageFor(tab.path ?? "")
  const [makeNode, setMakeNode] = useState(false)
  const [envs, setEnvs] = useState<PkgEnv[] | null>(null)
  const [env, setEnv] = useState<PkgEnv | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (lang !== "python") return
    let live = true
    api
      .pkgEnvs()
      .then((r) => live && setEnvs(r.envs))
      .catch(() => live && setEnvs([]))
    return () => {
      live = false
    }
  }, [lang])

  if (!codeToolbarFor(tab.path)) return null

  const python = env?.path
    ? `${env.path.replace(/\/+$/, "")}/bin/python`
    : "python3"
  const file = absPath(tab.ws ?? "", tab.path ?? "")

  /** save → (re)open the run terminal → type the command + Enter */
  const exec = async (cmd: string | null) => {
    if (!cmd || busy) return
    setBusy(true)
    try {
      await saveTab(tab.id)
      const s = usePanes.getState()
      // the run tab can live in either area (bottom tabs are draggable)
      const loc = s.findTab(RUN_TAB)
      if (loc) s.activate(loc.area, loc.paneId, RUN_TAB)
      else
        s.openTab("bottom", { id: RUN_TAB, kind: "terminal", title: "run" })
      await sendToTerminal(RUN_TAB, `${cmd}\r`)
    } finally {
      setBusy(false)
    }
  }

  return (
    // same chrome as the runbook toolbar — h-9 / background/60 so the
    // editor surface reads identical to the canvas's bar
    <div className="flex h-9 shrink-0 items-center gap-1 border-b border-border/60 bg-background/60 px-2">
      <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wide text-muted-foreground">
        {lang}
      </span>
      <div className="flex-1" />
      {lang === "python" && envs !== null && (
        <PythonEnvSelect tab={tab} envs={envs} onPick={setEnv} />
      )}
      <button
        type="button"
        disabled={busy}
        title="Save and run this script in the run terminal"
        onClick={() => void exec(runCommand(lang, file, python))}
        className={btn}
      >
        <Play className="h-3.5 w-3.5" /> Run
      </button>
      <button
        type="button"
        disabled={busy}
        title="Format this file in the run terminal (ruff/black, shfmt or styler — whichever the language uses)"
        onClick={() => void exec(formatCommand(lang, file, python))}
        className={btn}
      >
        <Wand2 className="h-3.5 w-3.5" /> Format
      </button>
      <button
        type="button"
        title="Compile this script into a custom node"
        onClick={() => setMakeNode(true)}
        className={btn}
      >
        <Puzzle className="h-3.5 w-3.5" /> Make node
      </button>
      <NodeCreateDialog tab={tab} open={makeNode} onOpenChange={setMakeNode} />
    </div>
  )
}
