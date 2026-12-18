/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* text-ish files the chat attachment viewer previews as raw text or
 *  rendered markdown — the common cases of the backend extractor's
 *  text whitelist (mime sniffing alone misses .md etc. in browsers) */
const TEXT_EXTS = new Set([
  ".md", ".markdown", ".txt", ".log", ".rst", ".qmd", ".rmd",
  ".csv", ".tsv", ".json", ".jsonl", ".ndjson", ".xml",
  ".yaml", ".yml", ".toml", ".ini", ".cfg", ".env",
  ".py", ".js", ".jsx", ".ts", ".tsx", ".r", ".sh", ".bash", ".sql",
  ".html", ".htm", ".css", ".ipynb",
  ".fasta", ".fa", ".fna", ".faa", ".gb", ".gbk", ".gff", ".gtf",
  ".vcf", ".sam", ".bed", ".bib", ".ris",
  ".smi", ".smiles", ".svg", ".nbk", ".nbook", ".runbook", ".blueprint",
])

export function isTextish(name: string, mime = ""): boolean {
  if (mime.startsWith("text/") || mime === "application/json") return true
  const i = name.lastIndexOf(".")
  return i >= 0 && TEXT_EXTS.has(name.slice(i).toLowerCase())
}

/** Delimited-text → rows for the attachment table preview. Handles
 *  quoted fields (incl. escaped "" and embedded delimiters/newlines);
 *  the delimiter is sniffed from the header line (tab > comma >
 *  semicolon). First row is the caller's header. */
export function parseDelimited(text: string): string[][] {
  const firstLine = text.slice(0, text.indexOf("\n") + 1 || text.length)
  const delim = ["\t", ",", ";"].sort(
    (a, b) => firstLine.split(b).length - firstLine.split(a).length
  )[0]
  const rows: string[][] = []
  let cur: string[] = []
  let field = ""
  let inQ = false
  const pushField = () => {
    cur.push(field)
    field = ""
  }
  const pushRow = () => {
    pushField()
    rows.push(cur)
    cur = []
  }
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (inQ) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"'
          i++
        } else inQ = false
      } else field += c
    } else if (c === '"') inQ = true
    else if (c === delim) pushField()
    else if (c === "\n") pushRow()
    else if (c !== "\r") field += c
  }
  if (field !== "" || cur.length) pushRow()
  return rows
}
