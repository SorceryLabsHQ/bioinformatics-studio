# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Nuitka entry script — compiles to the `sorcery-worker` sidecar binary.

Kept at the package root with absolute imports so Nuitka's --standalone
follows `app` as a plain package (compiling app/__main__.py directly
breaks its relative imports). `python -m app` and this file converge on
the same main().
"""

from app.__main__ import main

if __name__ == "__main__":
    raise SystemExit(main())
