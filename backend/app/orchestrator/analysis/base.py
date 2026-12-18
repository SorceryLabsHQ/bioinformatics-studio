# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""AnalysisResult — what every language analyzer returns."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

from ..models import PortDecl


@dataclass
class AnalysisResult:
    language: str
    function_name: str = ""          # '' → script-style node (no @node)
    inputs: list[PortDecl] = field(default_factory=list)
    outputs: list[PortDecl] = field(default_factory=list)
    has_node_decorator: bool = False
    has_defs: bool = False           # any def/class present (validation)
    description: str = ""            # docstring / leading comment
    error: str | None = None         # analysis itself failed (syntax)

    @property
    def ok(self) -> bool:
        return self.error is None

    def to_dict(self) -> dict[str, Any]:
        return {
            "language": self.language,
            "function_name": self.function_name,
            "has_node_decorator": self.has_node_decorator,
            "description": self.description,
            "inputs": [p.to_dict() for p in self.inputs],
            "outputs": [p.to_dict() for p in self.outputs],
            "error": self.error,
        }
