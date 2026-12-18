# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Admin CLI — operator-side user management without an HTTP surface.

Firebase is the only sign-in: users auto-provision on first login and
the first account on a fresh deployment becomes admin, so there is no
password machinery left here — what remains is operator user management.

Run from the backend dir:

    uv run python -m app.cli has-users
    uv run python -m app.cli reactivate priya
"""

from __future__ import annotations

import argparse
import sys

from .core.config import Config
from .hub.store import HubStore
from .hub.users import UserError, UserService


def _services() -> UserService:
    config = Config()
    return UserService(HubStore(config.data_dir))


def cmd_has_users(args: argparse.Namespace) -> int:
    users = _services()
    n = users.count()
    print(n)
    return 0 if n > 0 else 1


def cmd_reactivate(args: argparse.Namespace) -> int:
    users = _services()
    user = users.get_by_username(args.username)
    if not user:
        sys.exit(f"no such user: {args.username}")
    if user.get("is_active"):
        sys.exit(f"{args.username} is already active")
    users.reactivate(user["id"])
    print(f"reactivated {args.username}"
          + (" (admin)" if user.get("is_admin") else ""))
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(prog="sorcery-admin", description=__doc__)
    sub = ap.add_subparsers(dest="cmd", required=True)
    hu = sub.add_parser("has-users", help="print user count; exit 0 if any exist, 1 if none")
    hu.set_defaults(fn=cmd_has_users)
    ra = sub.add_parser("reactivate", help="reactivate a deactivated user")
    ra.add_argument("username")
    ra.set_defaults(fn=cmd_reactivate)
    args = ap.parse_args()
    return args.fn(args)


if __name__ == "__main__":
    sys.exit(main())
