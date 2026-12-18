/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Python interpreter select — writes the doc-level `env` block
 * ({python_env: env id, python: interpreter path}) that the compiler
 * folds under every node's own env. Only python-capable managers
 * (conda/venv) are listed; a stored id that no longer resolves (env
 * deleted) still shows so the select never silently resets. */

import { useEffect, useState } from "react"
import { api, type PkgEnv } from "@/lib/api"
import { useCanvas } from "./store"

export function PythonEnvSelect({
  tabId,
  onChange,
}: {
  tabId: string
  /** fired after the doc env is written — e.g. the settings dialog
   *  uses it to auto-save so the change lands in the .runbook file */
  onChange?: () => void
}) {
  const rawEnv = useCanvas((s) => s.docs[tabId]?.model.env)
  const env = (
    rawEnv && typeof rawEnv === "object" && !Array.isArray(rawEnv) ? rawEnv : {}
  ) as Record<string, unknown>
  const [envs, setEnvs] = useState<PkgEnv[] | null>(null)
  useEffect(() => {
    let live = true
    api
      .pkgEnvs()
      .then((r) => live && setEnvs(r.envs))
      .catch(() => live && setEnvs([]))
    return () => {
      live = false
    }
  }, [])
  if (envs === null) return null

  const pythonEnvs = envs.filter(
    (e) => e.manager === "conda" || e.manager === "venv"
  )
  const current = typeof env.python_env === "string" ? env.python_env : ""
  const known = pythonEnvs.some((e) => e.id === current)

  return (
    <select
      aria-label="python environment"
      title="Python environment the runbook's python nodes execute under"
      value={current}
      onChange={(e) => {
        const id = e.target.value
        if (!id) {
          useCanvas.getState().setDocEnv(tabId, null)
          onChange?.()
          return
        }
        const hit = envs.find((x) => x.id === id)
        if (!hit?.path) return
        useCanvas.getState().setDocEnv(tabId, {
          python_env: hit.id,
          python: `${hit.path.replace(/\/+$/, "")}/bin/python`,
        })
        onChange?.()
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
