/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* fs-drop — the OS drop → upload contract. What the tests pin down:
 * dropping a folder uploads every nested file under a rel path that
 * INCLUDES the dropped folder's name, and the transfer store lands
 * files inside the drop-target dir (dir node → inside it, root → root). */

import { describe, expect, it, vi } from "vitest"

import {
  collectDroppedFiles,
  hasOsFiles,
  snapshotDroppedEntries,
} from "./fs-drop"
import { joinRel } from "@/stores/explorer"

/* -- minimal FileSystemEntry stand-ins ------------------------------------ */

function fileEntry(name: string, fullPath: string, file?: File) {
  return {
    isFile: true,
    isDirectory: false,
    name,
    fullPath,
    file: (ok: (f: File) => void) => ok(file ?? new File(["x"], name)),
  } as unknown as FileSystemEntry
}

function dirEntry(name: string, fullPath: string, children: FileSystemEntry[]) {
  let served = false
  return {
    isFile: false,
    isDirectory: true,
    name,
    fullPath,
    createReader: () => ({
      readEntries: (ok: (e: FileSystemEntry[]) => void) => {
        if (served) return ok([])
        served = true
        ok(children)
      },
    }),
  } as unknown as FileSystemEntry
}

function dragEvent(types: string[]): React.DragEvent {
  return {
    dataTransfer: { types },
  } as unknown as React.DragEvent
}

/* -- tests ----------------------------------------------------------------- */

describe("snapshotDroppedEntries", () => {
  it("collects file-kind items via webkitGetAsEntry", () => {
    const entry = fileEntry("a.fastq", "/a.fastq")
    const dt = {
      items: [
        { kind: "file", webkitGetAsEntry: () => entry },
        { kind: "string", webkitGetAsEntry: () => null },
      ],
    } as unknown as DataTransfer
    expect(snapshotDroppedEntries(dt)).toEqual([entry])
  })
})

describe("hasOsFiles", () => {
  it("detects the OS 'Files' type, not the internal sorcery drag", () => {
    expect(hasOsFiles(dragEvent(["Files"]))).toBe(true)
    expect(hasOsFiles(dragEvent(["application/x-sorcery-file"]))).toBe(false)
  })
})

describe("collectDroppedFiles", () => {
  it("flattens a dropped folder tree, keeping the folder name", async () => {
    const tree = dirEntry("reads", "/reads", [
      dirEntry("lane1", "/reads/lane1", [
        fileEntry("run.fastq", "/reads/lane1/run.fastq"),
        fileEntry("qc.html", "/reads/lane1/qc.html"),
      ]),
      fileEntry("summary.txt", "/reads/summary.txt"),
    ])
    const out = await collectDroppedFiles([tree])
    expect(out.map((d) => d.rel).sort()).toEqual([
      "reads/lane1/qc.html",
      "reads/lane1/run.fastq",
      "reads/summary.txt",
    ])
  })

  it("handles a loose file dropped alone", async () => {
    const out = await collectDroppedFiles([
      fileEntry("genome.bam", "/genome.bam"),
    ])
    expect(out).toHaveLength(1)
    expect(out[0].rel).toBe("genome.bam")
  })
})

describe("drop-target mapping", () => {
  it("lands files inside the drop dir — folder node → inside it, root → root", () => {
    // the store joins target dir + dropped rel via joinRel — pin the
    // exact strings the backend will see on /upload?path=
    expect(joinRel("data", "reads/lane1/run.fastq")).toBe(
      "data/reads/lane1/run.fastq"
    )
    expect(joinRel("", "genome.bam")).toBe("genome.bam")
  })
})

describe("useTransfers.uploadDropped", () => {
  it("uploads each file to targetDir + rel and records progress", async () => {
    vi.resetModules()
    const uploadFile = vi.fn().mockResolvedValue({})
    const refresh = vi.fn().mockResolvedValue(undefined)
    vi.doMock("@/lib/api", () => ({ api: { uploadFile } }))
    vi.doMock("@/stores/explorer", () => ({
      joinRel: (d: string, n: string) => (d ? `${d}/${n}` : n),
      useExplorer: { getState: () => ({ refresh }) },
    }))
    const { useTransfers } = await import("@/stores/transfers")

    await useTransfers.getState().uploadDropped("ws1", "data", [
      { file: new File(["a"], "r1.fastq"), rel: "reads/r1.fastq" },
      { file: new File(["b"], "r2.fastq"), rel: "reads/r2.fastq" },
    ])

    expect(uploadFile.mock.calls.map((c) => c.slice(0, 2))).toEqual([
      ["ws1", "data/reads/r1.fastq"],
      ["ws1", "data/reads/r2.fastq"],
    ])
    expect(refresh).toHaveBeenCalledWith("ws1", "data")
    expect(useTransfers.getState().items[0].status).toBe("done")
  })
})
