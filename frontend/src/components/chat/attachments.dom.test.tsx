/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// @vitest-environment happy-dom
/* Chat attachments — the paperclip upload flow (pick → chip → send
   with meta.attachments) and the message-list rendering (chips from
   meta, the model-facing <attachments> block hidden). */

import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"

const api = vi.hoisted(() => ({
  /* UserAvatar on user rows pulls the profile seed once per mount */
  profile: vi.fn().mockResolvedValue({}),
  tree: vi.fn().mockResolvedValue({
    name: "", path: "", type: "dir", children: [],
  }),
  agentUploadUrl: vi.fn((p: string) => `/api/agent/uploads/raw?path=${p}`),
  agentUpload: vi.fn().mockResolvedValue({
    name: "paper.pdf",
    kind: "pdf",
    path: "/data/users/u1/agent/uploads/ab_paper.pdf/paper.pdf",
    extract_path: "/data/users/u1/agent/uploads/ab_paper.pdf/extract.txt",
    chars: 1200,
    size: 42,
    meta: { pages: 3 },
  }),
}))
vi.mock("@/lib/api", () => ({ api }))

import { ChatInput } from "./chat-input"
import { MessageList } from "./message-list"
import type { AgentMessage } from "@/lib/api"

beforeEach(cleanup)

const base = {
  draft: "",
  sending: false,
  onDraft: vi.fn(),
  onSend: vi.fn(),
}

const pickFile = (name = "paper.pdf") =>
  fireEvent.change(document.querySelector("input[type=file]")!, {
    target: {
      files: [new File(["x"], name, { type: "application/pdf" })],
    },
  })

describe("attachments", () => {
  it("paperclip picks a file → chip → send carries meta.attachments", async () => {
    const onSend = vi.fn()
    render(<ChatInput {...base} draft="summarize" onSend={onSend} />)
    fireEvent.click(screen.getByLabelText("attach files"))
    await act(async () => pickFile())
    expect(api.agentUpload).toHaveBeenCalledOnce()
    // pdfs render an icon tile with the filename under it
    await waitFor(() =>
      expect(screen.getByLabelText("preview paper.pdf")).toBeTruthy()
    )
    expect(screen.getByText("paper.pdf")).toBeTruthy()

    fireEvent.click(screen.getByLabelText("send"))
    expect(onSend).toHaveBeenCalledWith("summarize", {
      attachments: [
        expect.objectContaining({ name: "paper.pdf", kind: "pdf" }),
      ],
    })
    // sent chips clear with the message
    await waitFor(() =>
      expect(screen.queryByLabelText("preview paper.pdf")).toBeNull()
    )
  })

  it("attachments alone can send — no draft required", async () => {
    const onSend = vi.fn()
    render(<ChatInput {...base} onSend={onSend} />)
    expect(
      (screen.getByLabelText("send") as HTMLButtonElement).disabled
    ).toBe(true)
    await act(async () => pickFile())
    await waitFor(() =>
      expect(screen.getByLabelText("preview paper.pdf")).toBeTruthy()
    )
    expect(
      (screen.getByLabelText("send") as HTMLButtonElement).disabled
    ).toBe(false)
    fireEvent.click(screen.getByLabelText("send"))
    expect(onSend).toHaveBeenCalledWith(
      "",
      expect.objectContaining({ attachments: expect.any(Array) })
    )
  })

  it("dropping a file onto the composer attaches it", async () => {
    const onSend = vi.fn()
    render(<ChatInput {...base} draft="see file" onSend={onSend} />)
    // the drop target is the composer box — the file input's
    // grandparent (input → bottom row → box)
    const dropZone =
      document.querySelector("input[type=file]")!.parentElement!
        .parentElement!
    fireEvent.drop(dropZone, {
      dataTransfer: {
        types: ["Files"],
        files: [new File(["# hi"], "notes.md", { type: "text/markdown" })],
        items: [
          {
            kind: "file",
            getAsFile: () =>
              new File(["# hi"], "notes.md", { type: "text/markdown" }),
          },
        ],
      },
    })
    // the drop pipeline (entry snapshot → walker → upload) is async —
    // the chip lands a microtask later
    await waitFor(() => expect(api.agentUpload).toHaveBeenCalled())
    // md is a text-ish file — tile, not a named badge
    await waitFor(() =>
      expect(screen.getByLabelText("preview notes.md")).toBeTruthy()
    )
  })

  it("image picks show a thumbnail, not a text badge", async () => {
    render(<ChatInput {...base} />)
    await act(async () =>
      fireEvent.change(document.querySelector("input[type=file]")!, {
        target: {
          files: [new File(["x"], "gel.png", { type: "image/png" })],
        },
      })
    )
    await waitFor(() =>
      expect(document.querySelector("img[alt='gel.png']")).toBeTruthy()
    )
    // the thumb is the chip — filename rides under it
    expect(screen.getByText("gel.png")).toBeTruthy()
    // clicking the thumb opens the full-size lightbox
    fireEvent.click(screen.getByLabelText("preview gel.png"))
    await waitFor(() =>
      expect(
        document.querySelector("[data-slot='dialog-content'] img[alt='gel.png']")
      ).toBeTruthy()
    )
  })

  it("pdf chips show live extraction % then open the viewer", async () => {
    // extraction phase: the stage callback reports page progress —
    // hold the upload open so the chip stays in its extracting state
    api.agentUpload.mockImplementationOnce(
      (_f: File, _p: unknown, onS?: (s: string, n: number) => void) =>
        new Promise(() => onS?.("extract", 42))
    )
    render(<ChatInput {...base} />)
    await act(async () => pickFile())
    await waitFor(() => expect(screen.getByText("42%")).toBeTruthy())

    // once it resolves, clicking the tile opens the pdf viewer
    api.agentUpload.mockResolvedValueOnce({
      name: "paper.pdf", kind: "pdf",
      path: "/data/uploads/paper.pdf",
      extract_path: "/x/extract.txt",
      chars: 10, size: 10, meta: { pages: 3 },
    })
    await act(async () => pickFile())
    await waitFor(() =>
      expect(screen.getAllByLabelText("preview paper.pdf").length)
        .toBeGreaterThan(0)
    )
    fireEvent.click(screen.getAllByLabelText("preview paper.pdf")[0])
    await waitFor(() =>
      expect(
        document.querySelector("[data-slot='dialog-content'] iframe")
      ).toBeTruthy()
    )
  })

  it("pdb picks render a molecule tile that opens the viewer", async () => {
    render(<ChatInput {...base} />)
    await act(async () =>
      fireEvent.change(document.querySelector("input[type=file]")!, {
        target: {
          files: [
            new File(["ATOM      1  N   ALA"], "1abc.pdb", {
              type: "chemical/x-pdb",
            }),
          ],
        },
      })
    )
    // molecule tile with the filename under it
    await waitFor(() =>
      expect(screen.getByLabelText("preview 1abc.pdb")).toBeTruthy()
    )
    expect(screen.getByText("1abc.pdb")).toBeTruthy()
    fireEvent.click(screen.getByLabelText("preview 1abc.pdb"))
    // the dialog mounts the NGL viewer (the 3D stage itself lazy-loads
    // the vendored ngl.umd — absent under happy-dom, mount is enough)
    await waitFor(() =>
      expect(
        document.querySelector("[data-slot='dialog-content']")
      ).toBeTruthy()
    )
  })

  it("pasting a file into the composer attaches it", async () => {
    render(<ChatInput {...base} />)
    fireEvent.paste(document.querySelector("input[type=file]")!, {
      clipboardData: {
        files: [new File(["x"], "shot.png", { type: "image/png" })],
      },
    })
    await waitFor(() => expect(api.agentUpload).toHaveBeenCalled())
    await waitFor(() =>
      expect(screen.getByLabelText("preview shot.png")).toBeTruthy()
    )
  })

  it("pasting plain text doesn't hijack the clipboard", async () => {
    render(<ChatInput {...base} draft="hi" />)
    fireEvent.paste(document.querySelector("input[type=file]")!, {
      clipboardData: { files: [] },
    })
    // no file → no chip, no upload call
    await act(async () => {})
    expect(api.agentUpload).not.toHaveBeenCalled()
  })

  it("a failed upload shows an error chip and sends nothing", async () => {
    api.agentUpload.mockRejectedValueOnce(new Error("413"))
    const onSend = vi.fn()
    render(<ChatInput {...base} draft="x" onSend={onSend} />)
    await act(async () => pickFile())
    await waitFor(() =>
      expect(screen.getByText(/paper\.pdf — 413/)).toBeTruthy()
    )
    fireEvent.click(screen.getByLabelText("send"))
    // failed chips don't ride the message — attachments key absent
    expect(onSend).toHaveBeenCalledWith("x", {})
  })
})

describe("message rendering", () => {
  const msg = (over: Partial<AgentMessage> = {}): AgentMessage => ({
    id: 1,
    session_id: "s",
    role: "user",
    content: "",
    tool_calls: null,
    meta: null,
    created_at: "t",
    ...over,
  })

  it("shows attachment chips and hides the model-facing block", () => {
    render(
      <MessageList
        messages={[
          msg({
            content:
              "check this\n\n<attachments>\n<attachment name=\"paper.pdf\">EXTRACT BODY</attachment>\n</attachments>",
            meta: {
              attachments: [
                {
                  name: "paper.pdf",
                  kind: "pdf",
                  path: "/x/paper.pdf",
                  chars: 10,
                  size: 10,
                },
              ],
            },
          }),
        ]}
      />
    )
    expect(screen.getByText("check this")).toBeTruthy()
    // pdf renders a tile — the filename shows under it
    expect(screen.getByTitle("paper.pdf")).toBeTruthy()
    expect(screen.getByText("paper.pdf")).toBeTruthy()
    expect(screen.queryByText(/EXTRACT BODY/)).toBeNull()
    expect(screen.queryByText(/<attachments>/)).toBeNull()
  })

  it("pdf attachment tiles open the built-in viewer on click", async () => {
    render(
      <MessageList
        messages={[
          msg({
            content: "look",
            meta: {
              attachments: [
                {
                  name: "paper.pdf",
                  kind: "pdf",
                  path: "/x/paper.pdf",
                  chars: 10,
                  size: 10,
                },
                {
                  name: "notes.txt",
                  kind: "text",
                  path: "/x/notes.txt",
                  chars: 5,
                  size: 5,
                },
              ],
            },
          }),
        ]}
      />
    )
    // text attachments are tiles too — filename under the tile
    expect(screen.getByTitle("notes.txt")).toBeTruthy()
    expect(screen.getByText("notes.txt")).toBeTruthy()
    fireEvent.click(screen.getByTitle("paper.pdf"))
    await waitFor(() => {
      const f = document.querySelector(
        "[data-slot='dialog-content'] iframe"
      ) as HTMLIFrameElement | null
      expect(f?.src ?? "").toContain("/api/agent/uploads/raw?path=")
    })
  })

  it("text attachment tiles open a preview that renders markdown", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("# Hello world\n\nsome body"))
    try {
      render(
        <MessageList
          messages={[
            msg({
              content: "read this",
              meta: {
                attachments: [
                  {
                    name: "notes.md",
                    kind: "text",
                    path: "/x/notes.md",
                    chars: 20,
                    size: 20,
                  },
                ],
              },
            }),
          ]}
        />
      )
      fireEvent.click(screen.getByTitle("notes.md"))
      await waitFor(() =>
        expect(screen.getByText("Hello world")).toBeTruthy()
      )
      expect(fetchSpy).toHaveBeenCalledWith(
        expect.stringContaining("/api/agent/uploads/raw?path=")
      )
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it("csv attachments preview as a table, not raw text", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(
        new Response('gene,score\nBRCA1,0.98\n"TP53, quoted",0.71')
      )
    try {
      render(
        <MessageList
          messages={[
            msg({
              content: "check",
              meta: {
                attachments: [
                  {
                    name: "hits.csv",
                    kind: "text",
                    path: "/x/hits.csv",
                    chars: 40,
                    size: 40,
                  },
                ],
              },
            }),
          ]}
        />
      )
      fireEvent.click(screen.getByTitle("hits.csv"))
      await waitFor(() => {
        expect(screen.getByText("gene")).toBeTruthy()   // header cell
        expect(screen.getByText("BRCA1")).toBeTruthy()  // body cell
        expect(screen.getByText("TP53, quoted")).toBeTruthy() // quoted field
        expect(screen.getByText("2 rows × 2 columns")).toBeTruthy()
      })
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it("molecular attachments render a tile that opens the NGL viewer", async () => {
    render(
      <MessageList
        messages={[
          msg({
            content: "check this structure",
            meta: {
              attachments: [
                {
                  name: "1abc.pdb",
                  kind: "text",
                  path: "/x/1abc.pdb",
                  chars: 500,
                  size: 500,
                },
              ],
            },
          }),
        ]}
      />
    )
    fireEvent.click(screen.getByTitle("1abc.pdb"))
    await waitFor(() =>
      expect(
        document.querySelector("[data-slot='dialog-content']")
      ).toBeTruthy()
    )
  })

  it("attachment-only messages still render their chips", async () => {
    render(
      <MessageList
        messages={[
          msg({
            content:
              "<attachments>\n<attachment name=\"gel.png\">PNG image 4×4</attachment>\n</attachments>",
            meta: {
              attachments: [
                {
                  name: "gel.png",
                  kind: "image",
                  path: "/x/gel.png",
                  chars: 0,
                  size: 5,
                },
              ],
            },
          }),
        ]}
      />
    )
    // image attachments render the thumbnail, not a text chip —
    // the file is fetched from the tokened raw endpoint
    const img = screen.getByAltText("gel.png") as HTMLImageElement
    expect(img.src).toContain("/api/agent/uploads/raw?path=")
    expect(screen.queryByText(/PNG image 4×4/)).toBeNull()
    // clicking the thumbnail opens the lightbox at full size
    fireEvent.click(screen.getByTitle("gel.png"))
    await waitFor(() => {
      const big = document.querySelector(
        "[data-slot='dialog-content'] img"
      ) as HTMLImageElement | null
      expect(big?.src ?? "").toContain("/api/agent/uploads/raw?path=")
    })
  })
})

describe("tool snapshot images", () => {
  it("renders meta.images as in-sequence thumbnails that click to full view", async () => {
    const { ToolMessage } = await import("./tool-message")
    render(
      <ToolMessage
        message={{
          id: 9,
          session_id: "s",
          role: "tool",
          content: '{"ok":true}',
          tool_calls: null,
          meta: {
            name: "studio_control",
            call_id: "c1",
            images: [{
              path: "/up/snap1.png",
              caption: "scene snapshot — node n7",
              what: "scene",
            }],
          },
          created_at: "t",
        }}
      />
    )
    const img = screen.getByAltText(
      "scene snapshot — node n7") as HTMLImageElement
    expect(img.src).toContain("/api/agent/uploads/raw?path=")
    expect(screen.getByText("scene snapshot — node n7")).toBeTruthy()
    fireEvent.click(screen.getByLabelText(
      /preview scene snapshot/))
    await waitFor(() => {
      const big = document.querySelector(
        "[data-slot='dialog-content'] img") as HTMLImageElement | null
      expect(big?.src ?? "").toContain("/api/agent/uploads/raw?path=")
    })
  })
})
