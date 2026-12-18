/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Extension → editor language. Pure module — monaco-setup imports this,
 * tests can too (monaco-setup itself pulls in ?worker modules). */

const EXT_TO_LANG: Record<string, string> = {
  py: "python", pyw: "python", pyi: "python",
  r: "r", R: "r",
  js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "javascript",
  ts: "typescript", mts: "typescript", tsx: "typescript",
  json: "json", runbook: "json", blueprint: "json",
  yaml: "yaml", yml: "yaml", toml: "ini",
  md: "markdown", mdx: "markdown",
  sh: "shell", bash: "shell", zsh: "shell",
  css: "css", scss: "scss", less: "less",
  html: "html", htm: "html", svg: "html", xml: "xml",
  sql: "sql", csv: "csv", tsv: "csv",
  fasta: "fasta", fa: "fasta", fna: "fasta",
  fastq: "fastq", fq: "fastq",
  sam: "plaintext", vcf: "vcf", gff: "plaintext", gtf: "plaintext",
  bed: "plaintext",
  ipynb: "json", snb: "markdown",
  nbk: "json", nbook: "json",
}

export function languageFor(path: string): string {
  const ext = path.split(".").pop() ?? ""
  return EXT_TO_LANG[ext] ?? EXT_TO_LANG[ext.toLowerCase()] ?? "plaintext"
}

/** Languages that get the code toolbar — the scripts a runbook node
 * could run. Plain text/data files open without the strip. */
export const CODE_TOOLBAR_LANGS = new Set(["python", "r", "shell"])

export function codeToolbarFor(path?: string): boolean {
  return !!path && CODE_TOOLBAR_LANGS.has(languageFor(path))
}
