/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* create-and-open in one move: first free untitled name inside the
 * target dir (overwriting someone else's untitled because we were too
 * lazy to count is how trust dies), write empty, refresh the tree,
 * adopt the workspace if it isn't in the store yet, open pinned.
 * shared by the explorer's empty-state welcome / quick-create rows and
 * the pane empty state — the only difference is how the target
 * workspace is chosen */
import { api } from "@/lib/api"
import { useExplorer, ROOT } from "@/stores/explorer"
import { useWorkbench } from "@/lib/workbench"

export type CreatableExt = "runbook" | "nbook" | "slides" | "txt"

export async function createAndOpenIn(
  wsId: string,
  dir: string,
  ext: CreatableExt
) {
  const existing = new Set(
    (await api.listDir(wsId, dir).catch(() => [])).map((f) => f.name)
  )
  let name = `untitled.${ext}`
  for (let i = 2; existing.has(name); i++) name = `untitled-${i}.${ext}`
  const rel = dir ? `${dir}/${name}` : name
  await api.writeFile(wsId, rel, "")
  await useExplorer.getState().refresh(wsId, dir).catch(() => {})
  await useWorkbench.getState().openFile(wsId, rel, { pinned: true })
}

/* pick the target the same way the explorer's quick-create rows do:
 * the focused/first workspace's creation dir when one exists, else the
 * re-seeded private workspace (adopted so it shows in the tree) */
export async function createAndOpen(ext: CreatableExt) {
  const st = useExplorer.getState()
  const first = st.workspaces[0]
  if (first) {
    const t = st.creationTarget(first.id)
    await createAndOpenIn(t.ws, t.dir, ext)
    return
  }
  const ws = await api.ensureDefaultWorkspace()
  await st.adoptWorkspace(ws)
  await createAndOpenIn(ws.id, ROOT, ext)
}
/* ready-made workflow install: fetch the spell's bundle (every
 * runbook the recipe carries + the markdown body — the backend decides
 * the file list), write it as a deduped folder in the same root-workspace
 * target the quick-creates use, refresh, open the first runbook.
 * The launcher never makes format decisions — it writes whatever
 * file list /api/spells/bundle returns. */
export type SpellInstallProgress =
  | { stage: "fetch" }
  | { stage: "write"; done: number; total: number; filename: string }
  | { stage: "finish" }

export async function downloadSpellAndOpen(
  id: string,
  onProgress?: (p: SpellInstallProgress) => void
) {
  onProgress?.({ stage: "fetch" })
  const bundle = await api.spellBundle(id)
  const st = useExplorer.getState()
  let wsId: string
  let dir = ""
  const first = st.workspaces[0]
  if (first) {
    const t = st.creationTarget(first.id)
    wsId = t.ws
    dir = t.dir
  } else {
    const ws = await api.ensureDefaultWorkspace()
    await st.adoptWorkspace(ws)
    wsId = ws.id
  }
  // one folder per spell, deduped untitled-style — reinstalling a recipe
  // never overwrites the copy you may have edited
  const existing = new Set(
    (await api.listDir(wsId, dir).catch(() => [])).map((f) => f.name)
  )
  let folder = bundle.folder
  for (let i = 2; existing.has(folder); i++) folder = `${bundle.folder}-${i}`
  const folderRel = dir ? `${dir}/${folder}` : folder
  await api.mkdir(wsId, folderRel)
  const total = bundle.files.length
  for (const [i, f] of bundle.files.entries()) {
    await api.writeFile(wsId, `${folderRel}/${f.filename}`, f.content)
    onProgress?.({
      stage: "write",
      done: i + 1,
      total,
      filename: f.filename,
    })
  }
  onProgress?.({ stage: "finish" })
  await useExplorer.getState().refresh(wsId, dir).catch(() => {})
  // open the first runbook — the runnable entrypoint — else the doc
  const firstRunbook = bundle.files.find((f) => f.kind === "runbook")
  const openTarget = firstRunbook ?? bundle.files[0]
  if (openTarget) {
    await useWorkbench
      .getState()
      .openFile(wsId, `${folderRel}/${openTarget.filename}`, { pinned: true })
  }
  // deliberately NOT auto-installing: pack installs provision conda
  // envs — minutes of compute the user must opt into. The download is
  // files only; the toast names whatever the workflow still needs so
  // the hub install is an informed choice, not a surprise.
  const missing = (bundle.packs ?? []).filter((p) => !p.installed)
  return {
    name: `${folder}/`,
    title: bundle.title,
    runbookCount: bundle.runbook_count,
    fileCount: bundle.files.length,
    packsMissing: missing.map((p) => p.id),
  }
}