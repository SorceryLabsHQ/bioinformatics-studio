/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import {
  Activity,
  File,
  FileCode,
  FileJson,
  FileText,
  FileImage,
  FileSpreadsheet,
  FileTerminal,
  FileLock,
  NotebookPen,
  Presentation,
  ScrollText,
  Database,
  type LucideIcon,
} from "lucide-react"

const BY_EXT: Record<string, LucideIcon> = {
  py: FileCode,
  r: FileCode,
  js: FileCode,
  ts: FileCode,
  tsx: FileCode,
  jsx: FileCode,
  sh: FileTerminal,
  bash: FileTerminal,
  json: FileJson,
  jsonl: FileJson,
  yaml: FileCode,
  yml: FileCode,
  toml: FileCode,
  md: FileText,
  txt: FileText,
  csv: FileSpreadsheet,
  tsv: FileSpreadsheet,
  png: FileImage,
  jpg: FileImage,
  jpeg: FileImage,
  gif: FileImage,
  svg: FileImage,
  sqlite: Database,
  db: Database,
  parquet: Database,
  fastq: Database,
  fq: Database,
  bam: Database,
  vcf: Database,
  runbook: ScrollText,
  tracebook: Activity,
  minitrace: Activity,
  nbk: NotebookPen,
  nbook: NotebookPen,
  notebook: FileText,
  snb: FileText,
  board: FileCode,
  blueprint: FileCode,
  lock: FileLock,
  pdf: FileText,
  ppt: Presentation,
  pptx: Presentation,
  slides: Presentation,
  doc: FileText,
  docx: FileText,
  xls: FileSpreadsheet,
  xlsx: FileSpreadsheet,
}

export function fileIcon(name: string, type: "file" | "directory" | "symlink"): LucideIcon {
  if (type === "symlink") return FileCode
  const ext = name.split(".").pop()?.toLowerCase() ?? ""
  return BY_EXT[ext] ?? File
}

/* Muted tonal color per file family — desaturated (via /opacity) so the
 * tree gets wayfinding without a rainbow. Families mirror BY_EXT. */
const TONE_BY_GROUP: [LucideIcon[], string][] = [
  [[FileCode], "text-blue-400/70"],
  [[FileTerminal], "text-emerald-400/70"],
  [[FileJson], "text-amber-400/70"],
  [[FileSpreadsheet, Database], "text-teal-400/70"],
  [[FileImage], "text-violet-400/70"],
  [[FileText], "text-zinc-400"],
]

/* per-extension tones for formats that share a generic icon family —
 * pdf is FileText like md/txt but should read red (the app's pdf
 * convention), Office documents keep their brand-adjacent hues */
const TONE_BY_EXT: Record<string, string> = {
  pdf: "text-red-400/70",
  doc: "text-sky-400/70",
  docx: "text-sky-400/70",
  ppt: "text-orange-400/70",
  pptx: "text-orange-400/70",
}

export function fileTone(name: string, type: "file" | "directory" | "symlink"): string {
  if (type === "directory") return "text-primary/80"
  const ext = name.split(".").pop()?.toLowerCase() ?? ""
  if (["runbook", "blueprint", "board", "slides", "tracebook", "minitrace"].includes(ext))
    return "text-primary" // product formats get the accent color
  if (TONE_BY_EXT[ext]) return TONE_BY_EXT[ext]
  const icon = fileIcon(name, type)
  for (const [icons, tone] of TONE_BY_GROUP)
    if (icons.includes(icon)) return tone
  return "text-muted-foreground"
}
