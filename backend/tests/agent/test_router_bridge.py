# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""RouterDecider — router decisions as persisted conversations.

One session per router node in the same agent_sessions/messages
tables the chat agent uses; bounded history replays into each call;
the decider records verbatim and never parses the verdict."""

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from app.agent.router_bridge import RouterDecider, router_session_id
from app.agent.providers import ModelRegistry
from app.agent.providers.base import StreamEvent


class FakeProvider:
    name = "zai"

    def __init__(self, reply='{"action":"route","route":"accept"}'):
        self.reply = reply
        self.calls: list[dict] = []

    async def stream(self, messages, *, model="", options=None,
                     tools=None):
        self.calls.append({"messages": list(messages),
                           "model": model, "options": options})
        yield StreamEvent(kind="delta", text=self.reply)


class ErrProvider(FakeProvider):
    async def stream(self, messages, *, model="", options=None,
                     tools=None):
        yield StreamEvent(kind="error", error="z.ai 429: rate limit")


@pytest.fixture()
def store(tmp_path):
    from app.core.store import Store
    return Store(tmp_path / "data")


def decider(store, provider=None):
    prov = provider or FakeProvider()
    reg = ModelRegistry(providers=[prov])
    return RouterDecider(store, reg), prov


REQ = {"model": "glm-4.5-flash", "prompt": '{"task":"decide"}',
       "node": "qc_router", "expects": "json",
       "run_id": "run1", "runbook": "/ws/exp.runbook"}


def test_session_created_per_router(store):
    d, _ = decider(store)
    d(REQ)
    sid = router_session_id("/ws/exp.runbook", "qc_router")
    sess = store.get_agent_session(sid)
    assert sess is not None
    assert "qc_router" in sess["title"]
    assert "exp.runbook" in sess["title"]


def test_exchange_persisted_as_messages(store):
    d, _ = decider(store)
    d(REQ)
    sid = router_session_id("/ws/exp.runbook", "qc_router")
    msgs = store.list_agent_messages(sid)
    assert [m["role"] for m in msgs] == ["user", "assistant"]
    assert msgs[0]["content"] == REQ["prompt"]
    assert '"route"' in msgs[1]["content"]
    assert msgs[0]["meta"]["kind"] == "router"
    assert msgs[0]["meta"]["node"] == "qc_router"
    assert msgs[0]["meta"]["run_id"] == "run1"


def test_history_replays_into_next_call(store):
    d, prov = decider(store)
    d(REQ)
    d({**REQ, "run_id": "run2"})
    assert len(prov.calls) == 2
    sent = prov.calls[1]["messages"]
    roles = [m["role"] for m in sent]
    # system + prior (user, assistant) + new user
    assert roles == ["system", "user", "assistant", "user"]
    assert sent[1]["content"] == REQ["prompt"]


def test_one_conversation_per_node(store):
    d, _ = decider(store)
    d(REQ)
    d({**REQ, "node": "other_router"})
    a = router_session_id("/ws/exp.runbook", "qc_router")
    b = router_session_id("/ws/exp.runbook", "other_router")
    assert store.get_agent_session(a) is not None
    assert store.get_agent_session(b) is not None
    assert len(store.list_agent_messages(a)) == 2
    assert len(store.list_agent_messages(b)) == 2


def test_glm_model_routes_to_zai(store):
    d, prov = decider(store)
    d(REQ)
    assert prov.calls[0]["model"] == "zai:glm-4.5-flash"


def test_prefixed_model_passes_through(store):
    d, prov = decider(store)
    d({**REQ, "model": "zai:glm-4.7-flash"})
    assert prov.calls[0]["model"] == "zai:glm-4.7-flash"


def test_provider_error_raises(store):
    d, _ = decider(store, ErrProvider())
    with pytest.raises(RuntimeError, match="429"):
        d(REQ)


def test_empty_reply_raises(store):
    d, _ = decider(store, FakeProvider(reply="   "))
    with pytest.raises(RuntimeError, match="empty"):
        d(REQ)


def test_sessions_appear_in_history_listing(store):
    """The chat history reads list_agent_sessions — a router session
    must show up there like any other."""
    d, _ = decider(store)
    d(REQ)
    listed = store.list_agent_sessions()
    assert any(s["id"].startswith("router:")
               for s in listed)
    assert listed[0]["message_count"] >= 2


# -- named routines (the campaign proposer path) ----------------------------

def test_routine_resolves_by_name_and_gets_own_session(store):
    """req['routine'] names an agent routine — the call runs under
    its instructions in its own one-chat session (agent:{rid}:{node}),
    NOT the router session and NOT the generic system prompt."""
    from app.agent import routines as R
    rt = R.create_routine(
        store, {"name": "scout-test",
                "instructions": "reply with only JSON",
                "model": "glm-9-air"})
    d, prov = decider(store)
    d({**REQ, "routine": "scout-test", "node": "bp:propose"})
    sess = store.get_agent_session(f"agent:{rt['id']}:bp:propose")
    assert sess is not None
    # the routine's own instructions + model drive the call
    sent = prov.calls[0]["messages"]
    assert sent[0]["role"] == "system"
    assert "reply with only JSON" in sent[0]["content"]
    assert prov.calls[0]["model"] == "zai:glm-9-air"
    msgs = store.list_agent_messages(sess["id"])
    assert msgs[0]["meta"]["routine"] == rt["id"]
    # router session never created
    assert store.get_agent_session(
        router_session_id("/ws/exp.runbook", "bp:propose")) is None


def test_routine_resolves_by_id(store):
    from app.agent import routines as R
    rt = R.create_routine(
        store, {"name": "whatever",
                "instructions": "json only"})
    d, prov = decider(store)
    d({**REQ, "routine": rt["id"]})
    sent = prov.calls[0]["messages"]
    assert "json only" in sent[0]["content"]


def test_routine_requests_share_one_chat(store):
    """Repeated propose calls on the same node reuse the agent's
    session — the conversation IS its search memory."""
    from app.agent import routines as R
    rt = R.create_routine(
        store, {"name": "scout-test", "instructions": "json only"})
    d, _ = decider(store)
    d({**REQ, "routine": "scout-test", "node": "bp:propose"})
    d({**REQ, "routine": "scout-test", "node": "bp:propose",
       "run_id": "run2"})
    msgs = store.list_agent_messages(f"agent:{rt['id']}:bp:propose")
    assert [m["role"] for m in msgs] == \
        ["user", "assistant", "user", "assistant"]


def test_unknown_routine_fails_loud(store):
    d, _ = decider(store)
    with pytest.raises(RuntimeError, match="not found"):
        d({**REQ, "routine": "nope-agent"})


def test_session_id_is_url_safe():
    """The id rides in a /sessions/{id} URL — a raw runbook path
    carries '/', which broke routing and left router tabs un-closable.
    The runbook goes through a digest instead."""
    sid = router_session_id("/Users/x/dir with space/exp.runbook", "n_x")
    assert "/" not in sid
    assert sid.startswith("router:")
    assert sid.endswith("n_x")
    # stable for the same (runbook, node), unique across runbooks
    assert sid == router_session_id(
        "/Users/x/dir with space/exp.runbook", "n_x")
    assert sid != router_session_id("/Users/x/other.runbook", "n_x")
    assert sid != router_session_id(
        "/Users/x/dir with space/exp.runbook", "n_y")
