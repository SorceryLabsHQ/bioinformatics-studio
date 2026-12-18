# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""tool=review_op — the file-review queue for agent writes.

file_op snapshots a file before the agent's first write to it in a
session; review_op is how the agent audits the queue — list pending
diffs, diff shows before/after. accept/reject are USER actions (the
reviewer approves, never the author) — they live on the sessions
REST surface, not in this tool.
"""

from __future__ import annotations

from typing import Any

from .. import review as _review
from .base import ToolContext, ToolError, err, ok


def handle(ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
    action = str(args.get("action") or "")
    rid = str(args.get("review_id") or "")
    if action == "list":
        return ok({"pending": _review.list_pending(
            ctx.store, ctx.session_id)})
    if action == "diff":
        return ok(_review.diff(ctx.store, ctx.session_id, rid,
                               ctx.files))
    if action in ("accept", "reject"):
        # the agent wrote these files — letting it approve its own
        # changes makes the review decorative. The user's buttons call
        # POST /sessions/{id}/reviews/{rid}/{accept,reject} directly.
        return err("user_only",
                   "accept/reject is the user's call — list the pending "
                   "changes and tell them what to look at instead")
    raise ToolError("bad_args",
                    "review_op needs action in list|diff|accept|reject")


from .base import register  # noqa: E402

register("review_op", handle, classes={
    "list": "read", "diff": "read",
    "accept": "mutate", "reject": "destructive",
})
