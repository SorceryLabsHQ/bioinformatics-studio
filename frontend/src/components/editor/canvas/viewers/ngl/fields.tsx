/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import * as React from "react"
import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import type { Option } from "./constants"

/* Small presentational pieces shared across the panel tabs. All sizes
 * follow one dense-tool scale: 28px controls, 12px control text, 11px
 * helper text. */

/** labelled form control: helper-sized label above the control */
export function Field({
  label,
  htmlFor,
  hint,
  className,
  children,
}: {
  label: string
  htmlFor?: string
  hint?: string
  className?: string
  children: React.ReactNode
}) {
  return (
    <div className={cn("flex min-w-0 flex-col gap-1", className)}>
      <label
        htmlFor={htmlFor}
        className="text-caption font-medium text-muted-foreground"
      >
        {label}
      </label>
      {children}
      {hint && <p className="text-caption text-muted-foreground">{hint}</p>}
    </div>
  )
}

/** titled group of controls — the unit of hierarchy inside a tab */
export function Section({
  title,
  description,
  action,
  children,
}: {
  title: string
  description?: string
  action?: React.ReactNode
  children: React.ReactNode
}) {
  return (
    <section className="space-y-2">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-xs font-semibold text-foreground">{title}</h3>
          {description && (
            <p className="text-caption text-muted-foreground">{description}</p>
          )}
        </div>
        {action}
      </div>
      {children}
    </section>
  )
}

/** shadcn Select over a flat option list. The trigger is a compact
 *  28px control; `ariaLabel` names it for assistive tech. */
export function OptionSelect({
  value,
  onChange,
  options,
  ariaLabel,
  placeholder,
  id,
  disabled,
  className,
}: {
  value: string
  onChange: (v: string) => void
  options: Option[]
  ariaLabel: string
  placeholder?: string
  id?: string
  disabled?: boolean
  className?: string
}) {
  return (
    <Select value={value} onValueChange={onChange} disabled={disabled}>
      <SelectTrigger
        id={id}
        size="sm"
        aria-label={ariaLabel}
        className={cn("h-7 w-full min-w-0 px-2 text-xs", className)}
      >
        <SelectValue placeholder={placeholder} />
      </SelectTrigger>
      <SelectContent position="popper" className="nodrag nowheel">
        {options.map((o) => (
          <SelectItem key={o.value} value={o.value} className="text-xs">
            {o.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

/** icon-only button with a real tooltip + accessible name */
export const IconButton = React.forwardRef<
  HTMLButtonElement,
  {
    label: string
    side?: "top" | "bottom" | "left" | "right"
  } & React.ComponentProps<typeof Button>
>(function IconButton(
  { label, side = "bottom", className, children, ...props },
  ref,
) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          ref={ref}
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={label}
          className={cn("nodrag", className)}
          {...props}
        >
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent side={side}>{label}</TooltipContent>
    </Tooltip>
  )
})
