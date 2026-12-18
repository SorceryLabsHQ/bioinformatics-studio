/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Notebook API — db endpoints, file download, and path resolution.
 *
 * All paths are workspace-relative. Block srcs are stored relative to the
 * .nbk file's directory (a leading "/" means workspace-root-relative), so
 * notebooks keep working when a folder is moved.
 */

import { apiBase, authToken } from "@/lib/api"
import { useExplorer } from "@/stores/explorer"

/** Per-editor context — set by NotebookEditor when a tab mounts. */
export const nbkCtx = {
  /** workspace folder id (matches tab.ws) */
  ws: "",
  /** directory containing the .nbk, relative to the workspace root */
  baseDir: "",
}

/** Workspace root's absolute fs path, "" until the explorer store has
 *  the workspaces list. */
export function wsRootAbs(): string {
  return (
    useExplorer.getState().workspaces.find((w) => w.id === nbkCtx.ws)
      ?.path ?? ""
  )
}

/** Resolve a block src to a workspace-relative path. */
export function resolveSrc(src: string): string {
  if (!src) return ""
  if (src.startsWith("/") || !nbkCtx.baseDir) return src.replace(/^\/+/, "")
  return `${nbkCtx.baseDir}/${src}`.replace(/\/+/g, "/").replace(/^\/+/, "")
}

/** Make a workspace-relative path relative to the notebook dir when possible. */
export function relativize(p: string): string {
  const clean = p.replace(/^\/+/, "")
  if (nbkCtx.baseDir && clean.startsWith(nbkCtx.baseDir + "/")) {
    return clean.slice(nbkCtx.baseDir.length + 1)
  }
  return nbkCtx.baseDir ? `/${clean}` : clean
}

/** Normalize a user-typed src for storage. Two kinds of "/…" input:
 *  under the workspace ROOT's absolute path → a pasted fs path, strip
 *  the root; otherwise it's the documented workspace-root-relative
 *  form. Relative input resolves against the notebook dir as before. */
export function normalizeSrcInput(raw: string): string {
  const v = raw.trim()
  const root = wsRootAbs().replace(/\/+$/, "")
  if (root && v.startsWith(root + "/")) {
    return relativize(v.slice(root.length + 1))
  }
  return relativize(resolveSrc(v)) || v
}

/** Raw bytes of a workspace file (raw endpoint needs the auth header). */
export async function downloadFile(rel: string): Promise<Blob> {
  const res = await fetch(
    `${apiBase()}/api/files/${encodeURIComponent(nbkCtx.ws)}/raw?path=${encodeURIComponent(rel)}`,
    { headers: { Authorization: `Bearer ${authToken.get()}` } }
  )
  if (!res.ok) {
    const detail = (await res.json().catch(() => null))?.detail
    throw new Error(detail || `read failed (${res.status})`)
  }
  return res.blob()
}

export interface QueryResult {
  columns: string[]
  rows: unknown[][]
  row_count: number
  truncated: boolean
  tables?: { name: string; source: string; rows: number }[]
  attached_dbs?: { alias: string; source: string }[]
}

async function dbFetch(path: string, init: RequestInit): Promise<Response> {
  const token = authToken.get()
  return fetch(
    `${apiBase()}/api/files/${encodeURIComponent(nbkCtx.ws)}/db${path}`,
    {
      ...init,
      headers: {
        "content-type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...init.headers,
      },
    }
  )
}

export async function dbQuery(
  sql: string,
  sources: string[],
  limit = 500
): Promise<QueryResult> {
  const res = await dbFetch("/query", {
    method: "POST",
    body: JSON.stringify({ sql, sources, limit }),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data?.detail || `Query failed (${res.status})`)
  return data
}

export interface ImportResult {
  db_path: string
  rel_path: string
  tables: { table: string; rows: number; columns: number }[]
}

export async function dbImport(
  dbPath: string,
  sources: { path: string; table?: string }[]
): Promise<ImportResult> {
  const res = await dbFetch("/import", {
    method: "POST",
    body: JSON.stringify({ db_path: dbPath, sources }),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data?.detail || `Import failed (${res.status})`)
  return data
}

export async function dbSchema(
  path: string
): Promise<Record<string, { columns: { name: string; type: string }[]; rows: number }>> {
  const res = await dbFetch(`/schema?path=${encodeURIComponent(path)}`, {})
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data?.detail || `Schema failed (${res.status})`)
  return data || {}
}

/** Filename search over the workspace (the @ file mention + pickers). */
export async function searchFiles(
  query: string,
  limit = 15
): Promise<{ path: string; name: string; type: string }[]> {
  const token = authToken.get()
  const res = await fetch(
    `${apiBase()}/api/files/${encodeURIComponent(nbkCtx.ws)}/search?q=${encodeURIComponent(query)}&limit=${limit}`,
    { headers: token ? { Authorization: `Bearer ${token}` } : {} }
  )
  if (!res.ok) return []
  return res.json()
}

export const tableNameFor = (path: string) =>
  (path.split("/").pop() || "data")
    .replace(/\.[^.]+$/, "")
    .replace(/\W+/g, "_") || "data"
