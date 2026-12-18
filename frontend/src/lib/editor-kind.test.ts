/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { describe, expect, it } from "vitest"
import { editorKindFor, mediaFlavor } from "./editor-kind"

describe("editorKindFor", () => {
  it("runbooks stay on the canvas", () => {
    expect(editorKindFor("pipes/qc.runbook")).toBe("canvas")
    expect(editorKindFor("a.runbook")).toBe("canvas")
  })

  it("notebooks open the notebook editor", () => {
    expect(editorKindFor("lab/entry.nbk")).toBe("notebook")
    expect(editorKindFor("lab/entry.nbook")).toBe("notebook")
    expect(editorKindFor("a.NBK")).toBe("code") // exact-match ext only
  })

  it("raster images and svg open the media view", () => {
    for (const p of [
      "plot.png",
      "scan.JPEG",
      "gel.gif",
      "map.webp",
      "icon.ico",
      "icon.bmp",
      "photo.avif",
      "figure.svg",
    ]) {
      expect(editorKindFor(p)).toBe("media")
    }
  })

  it("audio and video open the media view", () => {
    for (const p of ["rec.mp3", "audio.wav", "clip.mp4", "movie.webm"]) {
      expect(editorKindFor(p)).toBe("media")
    }
  })

  it("delimited text opens the table view", () => {
    expect(editorKindFor("results.csv")).toBe("table")
    expect(editorKindFor("hits.tsv")).toBe("table")
    expect(editorKindFor("x.tab")).toBe("table")
    expect(editorKindFor("RESULTS.CSV")).toBe("table")
  })

  it("everything else is code", () => {
    for (const p of ["x.py", "x.R", "x.sh", "x.md", "x.json", "x.txt", "x.vcf"]) {
      expect(editorKindFor(p)).toBe("code")
    }
    expect(editorKindFor(undefined)).toBe("code")
    expect(editorKindFor("noext")).toBe("code")
  })
})

describe("mediaFlavor", () => {
  it("classifies by extension", () => {
    expect(mediaFlavor("a.png")).toBe("image")
    expect(mediaFlavor("a.svg")).toBe("image")
    expect(mediaFlavor("a.mp3")).toBe("audio")
    expect(mediaFlavor("a.mov")).toBe("video")
  })
})
