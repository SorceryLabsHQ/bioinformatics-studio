# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""OrchestratorFlags — every tuning knob in one place (MODULES.md
§state/flags). Deployment-level, not per-run: loaded once from
config.json / admin policy; each run snapshots the flags it ran under
so a later config change never retroactively alters a run's behavior."""

from __future__ import annotations

import logging
from dataclasses import dataclass, field, asdict
from typing import Any

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class OrchestratorFlags:
    # scheduling
    max_parallel_nodes: int = 5          # dispatch semaphore across ALL runs
    default_policy: str = "fail_fast"    # fail_fast | continue | optional
    sequential_default: bool = False     # runbook schema_hints may override

    # lifecycle
    stop_grace_s: float = 5.0            # SIGTERM → SIGKILL delay
    interrupted_policy: str = "mark"     # auto_resume | mark | hold
    node_timeout_s: float | None = None  # default per-node timeout (None = none)
    cast_node_upstream: str = "reuse"    # reuse | rerun | require

    # compiler
    # strict contract for pack CI / deployments that want refusal;
    # the default is advisory — a mismatched edge warns and still wires
    strict_types: bool = False           # refuse dtype-mismatched edges
    max_nodes: int = 2000
    allow_unpinned_refs: bool = True     # blueprint refs may omit @version
    require_node_decorator: bool = True  # def/class without @node → invalid

    # artifacts / data plane
    artifact_dir: str | None = None      # default: <data_dir>/artifacts
    retention_days: int = 30
    dedup: bool = True                   # dedup identical checksums (CoW-safe)
    max_inline_bytes: int = 8192         # scalars inline; bigger → file
    max_sniff_bytes: int = 64 << 20      # format sniff reads at most this
    max_env_inline_bytes: int = 32768    # SORCERY_IN_* cap (E2BIG guard)

    # logging
    log_level: str = "info"
    log_chunk_bytes: int = 8192          # bound per 'log' run_event payload
    log_flush_ms: int = 400              # LogBuffer batch interval
    log_tail_lines: int = 200            # last_log excerpt bound
    log_events_max_per_node: int = 20000 # past this, stdout.log only

    # blueprint family — every unbounded surface gets a flag (§14)
    max_loop_items: int = 100_000        # items per Loop run
    max_scoped_node_runs_per_run: int = 500_000  # total scoped rows/run
    max_blueprint_depth: int = 8         # nested blueprint dispatch depth
    max_loop_nesting: int = 3            # loops inside loop bodies
    max_inflight_scopes: int = 64        # cap on xargs at dispatch
    max_runbook_bytes: int = 2_000_000   # blueprint body file size guard
    max_gate_comment_chars: int = 4_000  # reviewer comment bound
    gate_poll_s: float = 5.0             # durable fallback poll for wakes
    router_decide_timeout_s: float = 60  # per-attempt bound on decide_fn
    router_decide_retries: int = 1       # extra attempts on transient
                                       # failures (429/5xx/timeouts)
    notebook_order: str = "index"        # index | completion — section order
    max_notebook_block_bytes: int = 262_144  # truncate captured payloads

    # house-keeping
    run_history_limit: int = 1000
    prune_on_boot: bool = False          # OPT-IN: deletes runs past
                                         # retention_days / run_history_limit
    sqlite_synchronous: str = "normal"   # full | normal — WAL durability dial
    env_snapshot: dict[str, Any] = field(default_factory=dict)

    _POLICIES = ("fail_fast", "continue", "optional")
    _INTERRUPTED = ("auto_resume", "mark", "hold")
    _UPSTREAM = ("reuse", "rerun", "require")
    _NB_ORDER = ("index", "completion")
    _SYNC = ("full", "normal", "off")

    def __post_init__(self) -> None:
        # enum-typed knobs validate once — a typo'd config value must
        # fail at boot, not silently land on an else-branch mid-run
        for name, allowed in (
                ("default_policy", self._POLICIES),
                ("interrupted_policy", self._INTERRUPTED),
                ("cast_node_upstream", self._UPSTREAM),
                ("notebook_order", self._NB_ORDER),
                ("sqlite_synchronous", self._SYNC)):
            v = getattr(self, name)
            if v not in allowed:
                raise ValueError(
                    f"orchestrator flag {name}={v!r} — expected one of "
                    f"{allowed}")

    @classmethod
    def from_config(cls, cfg: dict[str, Any] | None) -> "OrchestratorFlags":
        """Load from a config dict (config.json's "orchestrator" section).
        Unknown keys are ignored — forward-compat for newer builds — but
        logged: a typo'd key used to die in silence."""
        if not cfg:
            return cls()
        known = {f for f in cls.__dataclass_fields__}  # type: ignore[attr-defined]
        unknown = set(cfg) - known
        if unknown:
            logger.warning("orchestrator config: ignoring unknown keys %s",
                           sorted(unknown))
        try:
            return cls(**{k: v for k, v in cfg.items() if k in known})
        except (ValueError, TypeError) as e:
            # service construction is lazy per request — raising here
            # would turn one bad config value into a 500 on every call
            logger.error("orchestrator config invalid (%s) — using "
                         "defaults", e)
            return cls()

    def snapshot(self) -> dict[str, Any]:
        return asdict(self)
