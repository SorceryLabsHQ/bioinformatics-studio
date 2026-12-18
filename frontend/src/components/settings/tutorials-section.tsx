/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Settings → Tutorials — replayable guided walkthroughs. Each card
 * comes from the TUTORIALS catalog; "Start tour" closes the dialog
 * and fires the launcher the tutorial registered with the workbench. */

import { Check, Play, RotateCcw } from "lucide-react"
import { Button } from "@/components/ui/button"
import { BLogoIcon } from "@/components/b-logo-icon"
import {
  TUTORIALS,
  startTutorial,
  useTutorialDone,
  type Tutorial,
} from "@/components/tour/tutorials"

function TutorialCard({ id, title, blurb, icon: Icon, art }: Tutorial) {
  const [done] = useTutorialDone(id)
  return (
    <div className="group border-border hover:border-primary/40 overflow-hidden rounded-lg border transition-colors hover:shadow-sm">
      {/* art band — the tutorial's doodle scene masked through accent
          ink; the B mark floats on it like the tour card's header */}
      <div className="border-border/60 from-primary/15 relative h-16 border-b bg-gradient-to-b to-transparent">
        <span
          aria-hidden
          className="bg-primary/60 group-hover:bg-primary/80 pointer-events-none absolute inset-0 transition-colors"
          style={{
            WebkitMaskImage: `url(${art})`,
            maskImage: `url(${art})`,
            WebkitMaskSize: "auto 95%",
            maskSize: "auto 95%",
            WebkitMaskPosition: "bottom center",
            maskPosition: "bottom center",
            WebkitMaskRepeat: "no-repeat",
            maskRepeat: "no-repeat",
          }}
        />
        <BLogoIcon className="absolute left-3 top-2.5 h-5 w-5" />
        {done ? (
          <span className="bg-background/70 text-primary ring-foreground/10 absolute right-2 top-2 flex h-6 items-center gap-1 rounded-full px-2 ring-1 backdrop-blur-sm">
            <Check className="h-3 w-3" />
            <span className="text-micro font-medium">Done</span>
          </span>
        ) : (
          <span className="bg-background/70 ring-foreground/10 absolute right-2 top-2 flex h-6 w-6 items-center justify-center rounded-full ring-1 backdrop-blur-sm">
            <Icon className="text-muted-foreground h-3 w-3" />
          </span>
        )}
      </div>
      <div className="p-4">
        <div className="text-sm font-medium">{title}</div>
        <p className="text-muted-foreground mt-0.5 min-h-8 text-xs">{blurb}</p>
        <Button
          size="sm"
          variant={done ? "ghost" : "outline"}
          className="mt-3 w-full justify-center"
          data-track={done ? "tutorial-replay" : "tutorial-start"}
          onClick={() => startTutorial(id)}
        >
          {done ? (
            <RotateCcw className="mr-1.5 h-3.5 w-3.5" />
          ) : (
            <Play className="mr-1.5 h-3.5 w-3.5" />
          )}
          {done ? "Replay tour" : "Start tour"}
        </Button>
      </div>
    </div>
  )
}

export function TutorialsSection() {
  return (
    <div className="space-y-8">
      <section>
        <h3 className="mb-3 text-sm font-medium">Tutorials</h3>
        <p className="text-muted-foreground mb-4 text-xs">
          Guided walkthroughs of the workbench — replay any of them,
          anytime.
        </p>
        <div className="grid max-w-2xl gap-3 sm:grid-cols-2">
          {TUTORIALS.map((t) => (
            <TutorialCard key={t.id} {...t} />
          ))}
        </div>
      </section>
    </div>
  )
}
