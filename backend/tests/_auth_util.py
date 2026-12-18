# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Test auth helper — password sign-in was removed product-wide, so
test fixtures mint sessions the exact way POST /api/auth/firebase does
after token verification: sessions.issue() on the user row. login_as()
answers the same r.status_code / r.json()["token"] shape the old
POST /api/auth/login fixture blocks were written against, so fixtures
stay readable without resurrecting the dead endpoint.
"""


class _SessionMint:
    def __init__(self, client, username):
        user = client.app.state.users.get_by_username(username)
        sess = client.app.state.sessions.issue(user["id"])
        self.status_code = 200
        self.text = ""
        self._body = {
            "token": sess["token"],
            "session_id": sess["session_id"],
            "user": user,
        }

    def json(self):
        return self._body


def login_as(client, username: str) -> _SessionMint:
    """Mint a session for an existing user row — same sessions.issue()
    call the firebase sign-in endpoint makes."""
    return _SessionMint(client, username)
