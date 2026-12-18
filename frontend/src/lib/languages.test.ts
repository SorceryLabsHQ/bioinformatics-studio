/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { describe, expect, it } from "vitest"
import { languageFor } from "./languages"

describe("languageFor", () => {
  it("maps known extensions", () => {
    expect(languageFor("x.py")).toBe("python")
    expect(languageFor("dir/scan.R")).toBe("r")
    expect(languageFor("pipe.runbook")).toBe("json")
    expect(languageFor("reads.fastq")).toBe("fastq")
    expect(languageFor("ref.fasta")).toBe("fasta")
    expect(languageFor("call.vcf")).toBe("vcf")
    expect(languageFor("nb.snb")).toBe("markdown")
    expect(languageFor("unknown.xyz")).toBe("plaintext")
  })
})
