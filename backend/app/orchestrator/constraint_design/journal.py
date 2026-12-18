# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Journal — the loop's tracebook vocabulary over ``tbk.Tbk``.

Span kinds the iteration engine emits (the index file; each
iteration's body eval still writes its own ``itNNNN.minitrace``):

- ``proposal``  — what was bound and by whom (bindings + proposed_by)
- ``iteration`` — the verdict record: scores, energy, outcome,
  ``rejected_by`` for cheap-rejected candidates
- ``decision``  — a rule gate firing (reject veto / stop vote)
- ``select``    — keep-rank at loop end (the ``best`` artifact rows)

Span ids share the loop node's vocabulary: ``sp_<node>`` is the
campaign span, ``sp_<node>[<i>]`` one iteration, and proposal/decision
hang off the iteration span.

``trace_every`` gates the ``iteration`` span cadence; ``results``
always records every candidate — data ≠ trace.
"""

from __future__ import annotations

from typing import Any

from ..tbk import Tbk


class LoopJournal:
    """Thin vocabulary layer — one instance per loop run."""

    def __init__(self, tbk: Tbk, run_id: str, node_id: str) -> None:
        self.tbk = tbk
        self.run_id = run_id
        self.node_id = node_id

    def loop_span(self) -> str:
        return f"sp_{self.node_id}"

    def iter_span(self, i: int) -> str:
        return f"sp_{self.node_id}[{i}]"

    def proposal(self, i: int, cand: Any,
                 ai: dict | None = None) -> None:
        attrs = {"bindings": cand.bindings,
                 "proposed_by": cand.proposed_by}
        if ai:
            # the decide_fn exchange itself — the audit trail needs
            # the contract the routine saw AND the answer it gave,
            # not just the bindings that survived validation
            attrs["prompt"] = ai.get("req")
            attrs["reply"] = ai.get("reply")
        self.tbk.span(f"{self.iter_span(i)}/propose", "proposal",
                      f"propose {i}", parent=self.iter_span(i),
                      run_id=self.run_id,
                      input=cand.proposal_id,
                      attrs=attrs)

    def plan(self, ai: dict) -> None:
        """The source=plan exchange — one call expanded the whole
        item list. Journal the request + reply so the plan is
        replayable, not just the items it yielded."""
        self.tbk.span(f"{self.loop_span()}/plan", "proposal", "plan",
                      parent=self.loop_span(), run_id=self.run_id,
                      attrs={"prompt": ai.get("req"),
                             "reply": ai.get("reply")})

    def decision(self, i: int, label: str, action: str,
                 detail: dict | None = None) -> None:
        self.tbk.span(f"{self.iter_span(i)}/decide", "decision",
                      f"{action}: {label}", parent=self.iter_span(i),
                      run_id=self.run_id, status="ok",
                      attrs=detail or {})

    def iteration(self, i: int, ev: Any, *, scope: str = "",
                  started: str | None = None,
                  latency_ms: int | None = None,
                  input: Any = None) -> None:
        outcome = str(getattr(ev.outcome, "value", ev.outcome))
        status = ("ok" if outcome == "accepted"
                  else "failed" if outcome == "failed"
                  else "skipped")
        self.tbk.span(self.iter_span(i), "iteration",
                      f"iter {i}", parent=self.loop_span(),
                      run_id=self.run_id, seq=i, scope=scope,
                      started=started, status=status,
                      latency_ms=latency_ms,
                      level="error" if outcome == "failed"
                      else "default",
                      input=input,
                      attrs={"energy": ev.energy,
                             "scores": ev.scores,
                             "outcome": outcome,
                             "rejected_by": ev.rejected_by or None,
                             "proposed_by": ev.proposed_by or None})
        for name, v in (ev.scores or {}).items():
            self.tbk.score(self.iter_span(i), name, v,
                           run_id=self.run_id)

    def select(self, kept: list[dict]) -> None:
        self.tbk.span(f"{self.loop_span()}:select", "select",
                      f"keep {len(kept)}", parent=self.loop_span(),
                      run_id=self.run_id,
                      status="ok",
                      attrs={"kept": [k.get("proposal_id")
                                      for k in kept]})
