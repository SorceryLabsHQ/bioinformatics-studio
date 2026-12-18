/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Which editor hosts a file. The pane layer keeps kind "file" for every
 * document (dirty/close-guard/save all apply); the editor is picked by
 * extension so `.runbook` opens on the canvas while staying a file tab. */

export type EditorKind =
  | "code"
  | "canvas"
  | "media"
  | "table"
  | "notebook"
  | "spatial"
  | "slides"
  | "pdf"
  | "docx"
  | "trace"

/* media-preview's taxonomy (extensions/media-preview): raster + svg go
 * to the image viewer; audio/video get the native players. Everything
 * streams from the file buffer — binary reads arrive base64'd. */
const IMAGE_EXT = new Set([
  "png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "avif", "svg",
])
const AUDIO_EXT = new Set(["mp3", "wav", "ogg", "m4a", "flac", "aac"])
const VIDEO_EXT = new Set(["mp4", "webm", "mov", "m4v"])

/* delimited text + spreadsheets get the sheet view — a scientist
 * opening a result CSV wants the table, not the comma soup */
const TABLE_EXT = new Set(["csv", "tsv", "tab", "xlsx", "xls"])

export type MediaFlavor = "image" | "audio" | "video"

export function mediaFlavor(path?: string): MediaFlavor {
  const ext = path?.split(".").pop()?.toLowerCase() ?? ""
  if (AUDIO_EXT.has(ext)) return "audio"
  if (VIDEO_EXT.has(ext)) return "video"
  return "image"
}

export function editorKindFor(path?: string): EditorKind {
  if (path?.endsWith(".runbook")) return "canvas"
  if (path?.endsWith(".tracebook") || path?.endsWith(".minitrace"))
    return "trace"
  if (path?.endsWith(".nbk") || path?.endsWith(".nbook"))
    return "notebook"
  const ext = path?.split(".").pop()?.toLowerCase() ?? ""
  if (ext === "pptx" || ext === "ppt" || ext === "slides") return "slides"
  if (ext === "pdf") return "pdf"
  if (ext === "docx" || ext === "doc") return "docx"
  if (ext === "h5ad" || ext === "h5") return "spatial"
  if (IMAGE_EXT.has(ext) || AUDIO_EXT.has(ext) || VIDEO_EXT.has(ext))
    return "media"
  if (TABLE_EXT.has(ext)) return "table"
  return "code"
}
