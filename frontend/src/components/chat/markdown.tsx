/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useRef, useState } from "react"
import ReactMarkdown, { defaultUrlTransform } from "react-markdown"
import remarkBreaks from "remark-breaks"
import remarkGfm from "remark-gfm"
import { Check, Copy, Link as LinkIcon } from "lucide-react"
import {
  Table,
  TableHeader,
  TableBody,
  TableRow,
  TableHead,
  TableCell,
} from "@/components/ui/table"
import { cn } from "@/lib/utils"

/** Fenced code block — mono, scrollable, with a copy button that
 *  reads the rendered code text (react-markdown already decoded it). */
function Pre({ children }: { children?: React.ReactNode }) {
  const ref = useRef<HTMLPreElement>(null)
  const [copied, setCopied] = useState(false)
  const copy = async () => {
    const text = ref.current?.textContent ?? ""
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      setTimeout(() => setCopied(false), 1200)
    } catch {
      // clipboard unavailable (insecure ctx) — leave the button quiet
    }
  }
  return (
    <div className="group relative my-1.5">
      <pre
        ref={ref}
        className="overflow-x-auto rounded-md border border-border/60 bg-muted/60 p-2 font-mono text-micro leading-relaxed"
      >
        {children}
      </pre>
      <button
        aria-label="copy code"
        onClick={copy}
        className="absolute right-1 top-1 rounded bg-background/80 p-1 text-muted-foreground opacity-0 transition-opacity hover:text-foreground focus-visible:opacity-100 group-hover:opacity-100"
      >
        {copied ? (
          <Check className="h-3 w-3 text-emerald-500" />
        ) : (
          <Copy className="h-3 w-3" />
        )}
      </button>
    </div>
  )
}

/** Chat-tuned markdown — GFM (tables/strikethrough) + soft line
 *  breaks (single newline = newline, the chat convention). Element
 *  styles stay in the panel's micro/mono idiom; code inside pre is
 *  neutralized so the inline-code look doesn't double-apply. */
export function Markdown({
  text,
  className,
}: {
  text: string
  className?: string
}) {
  return (
    <div
      className={cn(
        "break-words [&_code]:rounded [&_code]:bg-muted/70 [&_code]:px-1 [&_code]:py-px [&_code]:font-mono [&_code]:text-[0.92em] [&_pre_code]:bg-transparent [&_pre_code]:p-0",
        className
      )}
    >
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkBreaks]}
        urlTransform={defaultUrlTransform}
        components={{
          pre: Pre,
          p: ({ children }) => <p className="my-1 first:mt-0 last:mb-0">{children}</p>,
          a: ({ children, href }) => (
            <a
              href={href}
              target="_blank"
              rel="noopener noreferrer"
              className="text-blue-400 underline decoration-blue-400/40 underline-offset-2 hover:decoration-blue-400"
            >
              {children}
            </a>
          ),
          ul: ({ children }) => (
            <ul className="my-1 list-disc space-y-0.5 pl-4">{children}</ul>
          ),
          ol: ({ children }) => (
            <ol className="my-1 list-decimal space-y-0.5 pl-4">{children}</ol>
          ),
          li: ({ children }) => <li className="pl-0.5">{children}</li>,
          h1: ({ children }) => <h1 className="mb-1 mt-2 text-sm font-semibold first:mt-0">{children}</h1>,
          h2: ({ children }) => <h2 className="mb-1 mt-2 text-[1.05em] font-semibold first:mt-0">{children}</h2>,
          h3: ({ children }) => <h3 className="mb-0.5 mt-1.5 font-semibold first:mt-0">{children}</h3>,
          h4: ({ children }) => <h4 className="mb-0.5 mt-1.5 font-semibold first:mt-0">{children}</h4>,
          blockquote: ({ children }) => (
            <blockquote className="my-1 border-l-2 border-border pl-2 text-muted-foreground">
              {children}
            </blockquote>
          ),
          hr: () => <hr className="my-2 border-border/60" />,
          table: ({ children }) => (
            <div className="my-1.5 overflow-x-auto">
              <table className="w-full border-collapse font-mono text-micro">{children}</table>
            </div>
          ),
          th: ({ children }) => (
            <th className="border border-border/60 bg-muted/40 px-1.5 py-0.5 text-left font-medium">
              {children}
            </th>
          ),
          td: ({ children }) => (
            <td className="border border-border/60 px-1.5 py-0.5">{children}</td>
          ),
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  )
}

/** Document-tuned markdown — READMEs and long-form docs, mirroring
 *  Sorcery Studio's Markdown component: font-sans body at
 *  text-sm, font-serif headings (Archivo — the editorial display face),
 *  primary-tinted inline code, link icons, shadcn tables. Code inside
 *  `pre` is neutralized so blocks keep their own look. */
export function DocMarkdown({
  text,
  className,
}: {
  text: string
  className?: string
}) {
  return (
    <div
      className={cn(
        "break-words text-sm leading-normal [&_code]:mx-0.5 [&_code]:px-1.5 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-[0.92em] [&_code]:text-primary [&_pre_code]:m-0 [&_pre_code]:p-0 [&_pre_code]:text-foreground",
        className
      )}
    >
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkBreaks]}
        urlTransform={defaultUrlTransform}
        components={{
          pre: Pre,
          p: ({ children }) => (
            <p className="my-1 break-words first:mt-0 last:mb-0">{children}</p>
          ),
          a: ({ children, href }) => (
            <a
              href={href}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 text-sm font-medium text-blue-600 hover:underline dark:text-blue-400"
            >
              <LinkIcon className="size-3.5 shrink-0" />
              {children}
            </a>
          ),
          ul: ({ children }) => (
            <ul className="my-1 list-disc list-outside space-y-0.5 pl-5">
              {children}
            </ul>
          ),
          ol: ({ children }) => (
            <ol className="my-1 list-decimal list-outside space-y-0.5 pl-5">
              {children}
            </ol>
          ),
          li: ({ children }) => (
            <li className="break-words py-0.5">{children}</li>
          ),
          strong: ({ children }) => (
            <span className="font-semibold">{children}</span>
          ),
          h1: ({ children }) => (
            <h1 className="mb-1 mt-3 border-b border-border/50 pb-1 font-serif text-base font-semibold first:mt-0">
              {children}
            </h1>
          ),
          h2: ({ children }) => (
            <h2 className="mb-1 mt-2.5 font-serif text-base font-semibold first:mt-0">
              {children}
            </h2>
          ),
          h3: ({ children }) => (
            <h3 className="mb-0.5 mt-2 font-serif text-sm font-semibold first:mt-0">
              {children}
            </h3>
          ),
          h4: ({ children }) => (
            <h4 className="mb-0.5 mt-2 font-serif text-sm font-semibold first:mt-0">
              {children}
            </h4>
          ),
          h5: ({ children }) => (
            <h5 className="mb-0.5 mt-1.5 font-serif text-xs font-semibold first:mt-0">
              {children}
            </h5>
          ),
          h6: ({ children }) => (
            <h6 className="mb-0.5 mt-1.5 font-serif text-xs font-semibold first:mt-0">
              {children}
            </h6>
          ),
          blockquote: ({ children }) => (
            <div className="px-1">
              <blockquote className="relative my-1 overflow-hidden border-l-2 border-primary/40 p-2">
                {children}
              </blockquote>
            </div>
          ),
          hr: () => <hr className="my-2 border-border/60" />,
          img: ({ src, alt }) =>
            src ? (
              <img className="mx-auto my-1.5 max-w-full" src={src} alt={alt} />
            ) : null,
          table: ({ children }) => (
            <div className="my-2 w-full">
              <Table>{children}</Table>
            </div>
          ),
          thead: ({ children }) => <TableHeader>{children}</TableHeader>,
          tbody: ({ children }) => <TableBody>{children}</TableBody>,
          tr: ({ children }) => <TableRow>{children}</TableRow>,
          th: ({ children }) => <TableHead>{children}</TableHead>,
          td: ({ children }) => <TableCell>{children}</TableCell>,
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  )
}
