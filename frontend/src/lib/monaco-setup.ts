/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Monaco setup — bundled (no CDN; must work offline/Electron).
 *
 * Provides:
 *  - Vite web workers for the editor + ts/json/css/html language services
 *  - Language detection by extension (incl. .runbook → json, bio formats)
 *  - FASTA/FASTQ monarch tokenizers (headers, bases, quality scores)
 *  - A .runbook JSON schema → validation + autocomplete in the file itself
 *  - Python/R completion providers — keywords + bioinformatics snippets
 *    (real semantic intellisense lands with a Pyright LSP bridge later)
 *  - "sorcery-light"/"sorcery-dark" themes derived from the CSS vars
 */

import * as monaco from "monaco-editor"

import { SCHEMA_BASE } from "@/lib/config"
// exports map: monaco-editor/<x> → ./esm/vs/<x>.js — don't include esm/vs
import EditorWorker from "monaco-editor/editor/editor.worker.js?worker"
import JsonWorker from "monaco-editor/language/json/json.worker.js?worker"
import CssWorker from "monaco-editor/language/css/css.worker.js?worker"
import HtmlWorker from "monaco-editor/language/html/html.worker.js?worker"
import TsWorker from "monaco-editor/language/typescript/ts.worker.js?worker"

self.MonacoEnvironment = {
  getWorker(_id: string, label: string) {
    if (label === "json") return new JsonWorker()
    if (label === "css" || label === "scss" || label === "less") return new CssWorker()
    if (label === "html" || label === "handlebars" || label === "razor") return new HtmlWorker()
    if (label === "typescript" || label === "javascript") return new TsWorker()
    return new EditorWorker()
  },
}

// -- language detection (see ./languages — pure, tested separately) ---------

export { languageFor } from "./languages"

// -- bio file formats -------------------------------------------------------

monaco.languages.register({ id: "fasta", extensions: [".fasta", ".fa", ".fna"] })
monaco.languages.setMonarchTokensProvider("fasta", {
  tokenizer: {
    root: [
      [/^>.*$/, "keyword"],                 // header line
      [/^;.*$/, "comment"],                 // comment line
      [/[ACGTURYKMSWBDHVNacgturykmswbdhvn]/, "string"],  // IUPAC bases
      [/[-.*]/, "operator"],                // gap / unknown
    ],
  },
})

monaco.languages.register({ id: "fastq", extensions: [".fastq", ".fq"] })
monaco.languages.setMonarchTokensProvider("fastq", {
  tokenizer: {
    root: [
      [/^@.*$/, "keyword"],                 // read header
      [/^\+.*$/, "type"],                   // separator
      [/^;.*$/, "comment"],
      [/[ACGTNacgtn]/, "string"],
    ],
  },
})

monaco.languages.register({ id: "vcf", extensions: [".vcf"] })
monaco.languages.setMonarchTokensProvider("vcf", {
  tokenizer: {
    root: [
      [/^##.*$/, "comment"],                // meta lines
      [/^#.*$/, "keyword"],                 // column header
      [/\b(PASS|FAIL| LowQual)\b/, "type"],
      [/\d+/, "number"],
    ],
  },
})

// -- .runbook JSON schema ---------------------------------------------------

const runbookSchema = {
  type: "object",
  properties: {
    version: { type: "integer", description: "Schema version" },
    id: { type: "string", description: "Stable runbook id" },
    title: { type: "string" },
    nodes: {
      type: "array",
      items: {
        type: "object",
        required: ["id", "kind", "ref"],
        properties: {
          id: { type: "string", description: "Unique node id" },
          kind: { type: "string", description: "e.g. tool, environment, script" },
          ref: { type: "string", description: "Extension/node reference" },
          params: { type: "object", description: "Parameter values" },
          in: { type: "object", description: "Input port bindings" },
          out: { type: "object", description: "Output port names" },
          ui: {
            type: "object",
            description: "Canvas sandbox — position/size, not part of the graph",
          },
        },
      },
    },
    edges: {
      type: "array",
      items: {
        type: "object",
        required: ["from", "to"],
        properties: {
          from: { type: "string", description: '"nodeId.portName"' },
          to: { type: "string", description: '"nodeId.portName"' },
        },
      },
    },
    view: {
      type: "object",
      description: "Viewport state — canvas sandbox",
    },
  },
}

monaco.json.jsonDefaults.setDiagnosticsOptions({
  validate: true,
  allowComments: false,
  schemas: [
    {
      uri: `${SCHEMA_BASE}/runbook.json`,
      fileMatch: ["*.runbook"],
      schema: runbookSchema,
    },
  ],
})

// -- Python/R completions -----------------------------------------------------

function kwSuggestions(
  keywords: string[],
  kind: monaco.languages.CompletionItemKind
): monaco.languages.CompletionItem[] {
  return keywords.map((k) => ({
    label: k,
    kind,
    insertText: k,
    range: undefined as unknown as monaco.IRange, // filled by provider
  }))
}

const PY_KEYWORDS = [
  "and", "as", "assert", "async", "await", "break", "class", "continue",
  "def", "del", "elif", "else", "except", "finally", "for", "from",
  "global", "if", "import", "in", "is", "lambda", "nonlocal", "not",
  "or", "pass", "raise", "return", "try", "while", "with", "yield",
  "self", "None", "True", "False", "print", "len", "range", "str",
  "int", "float", "list", "dict", "set", "tuple", "open", "Path",
]

const PY_BIO_SNIPPETS: { label: string; insert: string; doc: string }[] = [
  { label: "import pandas", insert: "import pandas as pd", doc: "DataFrames" },
  { label: "import numpy", insert: "import numpy as np", doc: "Arrays" },
  { label: "import scanpy", insert: "import scanpy as sc", doc: "Single-cell analysis" },
  { label: "import biopython", insert: "from Bio import SeqIO", doc: "Sequence I/O" },
  { label: "import pysam", insert: "import pysam", doc: "SAM/BAM/CRAM access" },
  { label: "import pyranges", insert: "import pyranges as pr", doc: "Genomic ranges" },
  { label: "if __name__", insert: 'if __name__ == "__main__":\n\t$0', doc: "Main guard" },
  { label: "read fasta", insert: 'for record in SeqIO.parse("${1:file}.fasta", "fasta"):\n\t$0', doc: "SeqIO FASTA loop" },
]

const R_KEYWORDS = [
  "function", "if", "else", "for", "while", "repeat", "in", "next",
  "break", "return", "library", "require", "TRUE", "FALSE", "NULL",
  "NA", "c", "data.frame", "read.csv", "ggplot", "mutate", "filter",
  "summarise", "group_by", "select", "arrange", "readLines",
]

function makeProvider(
  keywords: string[],
  snippets: { label: string; insert: string; doc: string }[] = []
): monaco.languages.CompletionItemProvider {
  const kw = kwSuggestions(keywords, monaco.languages.CompletionItemKind.Keyword)
  const snips = snippets.map((s) => ({
    label: s.label,
    kind: monaco.languages.CompletionItemKind.Snippet,
    insertText: s.insert,
    insertTextRules: monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet,
    documentation: s.doc,
    range: undefined as unknown as monaco.IRange,
  }))
  return {
    provideCompletionItems(model, position) {
      const word = model.getWordUntilPosition(position)
      const range = new monaco.Range(
        position.lineNumber, word.startColumn,
        position.lineNumber, word.endColumn
      )
      return {
        suggestions: [...kw, ...snips].map((s) => ({ ...s, range })),
      }
    },
  }
}

monaco.languages.registerCompletionItemProvider("python", makeProvider(PY_KEYWORDS, PY_BIO_SNIPPETS))
monaco.languages.registerCompletionItemProvider("r", makeProvider(R_KEYWORDS))

// -- themes ------------------------------------------------------------------

/* Monaco wants #rrggbb — our theme vars are oklch(). Chrome's canvas
 * accepts CSS Color 4 but returns the value unnormalized, so instead
 * we rasterize 1px and read the sRGB bytes back. Works for every
 * color function the browser understands (oklch, lab, color(), …). */
let probe: CanvasRenderingContext2D | null | undefined
function cssVar(name: string, fallback: string): string {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim()
  if (!v) return fallback
  if (probe === undefined) {
    const c = document.createElement("canvas")
    c.width = c.height = 1
    probe = c.getContext("2d", { willReadFrequently: true })
  }
  if (!probe) return fallback
  try {
    probe.fillStyle = v
    probe.clearRect(0, 0, 1, 1)
    probe.fillRect(0, 0, 1, 1)
    const [r, g, b] = probe.getImageData(0, 0, 1, 1).data
    return `#${((1 << 24) | (r << 16) | (g << 8) | b).toString(16).slice(1)}`
  } catch {
    return fallback
  }
}

export function defineSorceryTheme(dark: boolean) {
  monaco.editor.defineTheme(dark ? "sorcery-dark" : "sorcery-light", {
    base: dark ? "vs-dark" : "vs",
    inherit: true,
    rules: [],
    colors: {
      "editor.background": cssVar("--background", dark ? "#0a0a0a" : "#ffffff"),
      "editor.foreground": cssVar("--foreground", dark ? "#fafafa" : "#0a0a0a"),
      // current line = top/bottom border only; a solid accent fill
      // buries the text and distracts while editing
      "editor.lineHighlightBackground": "#00000000",
      "editor.lineHighlightBorder": cssVar("--accent", dark ? "#404040" : "#e5e5e5"),
      "editorCursor.foreground": cssVar("--primary", dark ? "#fafafa" : "#171717"),
      "editor.selectionBackground": `${cssVar("--accent", dark ? "#404040" : "#e5e5e5")}55`,
      "editor.inactiveSelectionBackground": `${cssVar("--accent", dark ? "#404040" : "#e5e5e5")}33`,
      "editorLineNumber.foreground": cssVar("--muted-foreground", dark ? "#a3a3a3" : "#737373"),
      "editorWidget.background": cssVar("--popover", dark ? "#171717" : "#ffffff"),
      "editorWidget.border": cssVar("--border", dark ? "#262626" : "#e5e5e5"),
    },
  })
}

export function sorceryThemeName(dark: boolean) {
  return dark ? "sorcery-dark" : "sorcery-light"
}

export { monaco }
