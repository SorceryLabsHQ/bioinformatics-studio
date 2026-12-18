/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* OS drag-and-drop intake for the file explorer.
 *
 * Browsers expose dropped folders through DataTransferItem.webkitGetAsEntry
 * — a FileSystemEntry tree we walk recursively. The entries MUST be
 * snapshotted synchronously inside the drop handler: `dataTransfer.items`
 * is invalidated once the event finishes dispatching, so any async work
 * (walking, uploading) happens afterwards on the snapshot.
 */

export interface DroppedFile {
  file: File
  /** path relative to the drop target, including the dropped folder's
   *  own name — dropping "reads/" onto "data" uploads to
   *  "data/reads/<file>" */
  rel: string
}

export function hasOsFiles(e: React.DragEvent): boolean {
  return e.dataTransfer.types.includes("Files")
}

/** Call synchronously inside onDrop — captures FileSystemEntry objects
 *  for every kind:"file" item before the transfer list dies. */
export function snapshotDroppedEntries(dt: DataTransfer): FileSystemEntry[] {
  const out: FileSystemEntry[] = []
  for (const item of Array.from(dt.items)) {
    if (item.kind !== "file") continue
    const entry = item.webkitGetAsEntry?.()
    if (entry) out.push(entry)
    else {
      /* no entry API (rare): synthesize a file-shaped entry so plain
       * files still upload under their own name */
      const file = item.getAsFile()
      if (file) out.push(flatFileEntry(file))
    }
  }
  return out
}

function flatFileEntry(file: File): FileSystemEntry {
  return {
    isFile: true,
    isDirectory: false,
    name: file.name,
    fullPath: "/" + file.name,
    filesystem: undefined as never,
    // walk() reads via .file() — the synthesized entry must expose the
    // File it wraps or the fallback path dies in fileOf()
    file: (cb: (f: File) => void) => cb(file),
    getParent: () => {
      throw new DOMException("no parent")
    },
  } as FileSystemEntry
}

async function fileOf(entry: FileSystemEntry): Promise<File> {
  return new Promise((resolve, reject) =>
    (entry as FileSystemFileEntry).file(resolve, reject)
  )
}

async function* iterDir(dir: FileSystemDirectoryEntry): AsyncGenerator<FileSystemEntry> {
  // readEntries returns ≤100 entries per call — loop until drained
  const reader = dir.createReader()
  for (;;) {
    const batch = await new Promise<FileSystemEntry[]>((resolve, reject) =>
      reader.readEntries(resolve, reject)
    )
    if (!batch.length) return
    yield* batch
  }
}

async function walk(entry: FileSystemEntry, out: DroppedFile[]): Promise<void> {
  if (entry.isFile) {
    out.push({ file: await fileOf(entry), rel: entry.fullPath.replace(/^\/+/, "") })
    return
  }
  if (entry.isDirectory) {
    for await (const child of iterDir(entry as FileSystemDirectoryEntry)) {
      await walk(child, out)
    }
  }
}

/** Flatten the entry snapshot to {file, rel} pairs — empty dirs are
 *  dropped silently (no file inside them means nothing to upload). */
export async function collectDroppedFiles(
  entries: FileSystemEntry[]
): Promise<DroppedFile[]> {
  const out: DroppedFile[] = []
  for (const e of entries) await walk(e, out)
  return out
}
