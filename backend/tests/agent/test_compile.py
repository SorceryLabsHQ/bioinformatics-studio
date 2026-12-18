# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Routine compile — the one-shot model call behind POST
/api/agent/routines/compile. The proposal must normalize junk into the
validated shapes and never smuggle un-asked-for structure — the create
endpoint re-validates, but compile's own normalization keeps the UI's
review card honest."""

import asyncio

import pytest

from app.agent.compile import compile_routine, CompileError, _parse_json
from app.agent.providers.base import StreamEvent


class FakeProvider:
    name = "fake"

    def __init__(self, text: str = "", error: str = ""):
        self.text = text
        self.error = error
        self.last_msgs = None
        self.last_model = None

    async def stream(self, messages, *, tools=None, model="", options=None):
        self.last_msgs = messages
        self.last_model = model
        if self.error:
            yield StreamEvent(kind="error", error=self.error)
            return
        yield StreamEvent(kind="delta", text=self.text)

    async def list_models(self):
        return []

    def resolve(self, spec):
        return spec


class FakeRegistry:
    def __init__(self, provider):
        self._p = provider

    def provider_for(self, spec):
        return self._p


GOOD = """```json
{"trigger_kind":"schedule",
 "trigger_detail":{"kind":"weekly_interval","interval_s":3600,
                   "weekdays":[0,1],"tz":"America/Los_Angeles"},
 "hooks":[{"kind":"chat_mention"},{"kind":"bogus_hook"},42],
 "context":["data/results"],
 "mode":"hitl","cooldown_s":0,
 "description":"Summarizes PubMed hits for the targets.",
 "questions":[{"id":"targets","question":"Which targets?",
               "placeholder":"EGFR, ALK","required":false},
              {"question":"","id":"empty"},
              "not-a-dict"],
 "resolved":[{"item":"which folder","value":"data/samples"},
             {"item":"missing value"},
             "junk"]}
```"""


def test_compile_parses_and_normalizes():
    prov = FakeProvider(GOOD)
    out = asyncio.run(compile_routine(FakeRegistry(prov), "watch pubmed hourly on mon+tue", "fake:m", "UTC"))
    spec = out["spec"]
    assert spec["trigger_kind"] == "schedule"
    assert spec["trigger_detail"]["kind"] == "weekly_interval"
    # bogus hook kinds and non-dicts dropped
    assert spec["hooks"] == [{"kind": "chat_mention"}]
    assert spec["context"] == ["data/results"]
    # an explicit hitl choice survives compile normalization
    assert spec["mode"] == "hitl"
    qs = out["questions"]
    # empty-question and non-dict rows dropped, shape normalized
    assert qs == [{"id": "targets", "question": "Which targets?",
                   "placeholder": "EGFR, ALK", "required": False}]
    # resolved items normalize to {item,value} pairs only
    assert out["resolved"] == [
        {"item": "which folder", "value": "data/samples"}]
    # the chosen model + instructions reached the provider
    assert prov.last_model == "fake:m"
    assert "User timezone: UTC" in prov.last_msgs[1]["content"]


def test_compile_bad_enum_falls_back():
    prov = FakeProvider('{"trigger_kind":"mind_reading","hooks":"x"}')
    out = asyncio.run(compile_routine(FakeRegistry(prov), "x", "fake:m"))
    assert out["spec"]["trigger_kind"] == "manual"
    assert out["spec"]["hooks"] == []


def test_compile_non_json_raises():
    prov = FakeProvider("sorry, I can't help with that")
    with pytest.raises(CompileError):
        asyncio.run(compile_routine(FakeRegistry(prov), "x", "fake:m"))


def test_compile_provider_error_raises():
    prov = FakeProvider(error="z.ai api key not configured")
    with pytest.raises(CompileError, match="api key"):
        asyncio.run(compile_routine(FakeRegistry(prov), "x", "fake:m"))


def test_workspace_block_reaches_prompt():
    prov = FakeProvider('{}')
    asyncio.run(compile_routine(
        FakeRegistry(prov), "check my samples", "fake:m", "",
        workspace="/home/u/ws/\n  data\n  notes"))
    assert "<workspace>" in prov.last_msgs[1]["content"]
    assert "data" in prov.last_msgs[1]["content"]


def test_parse_json_tolerates_prose_and_fences():
    assert _parse_json('sure! {"a": 1}') == {"a": 1}
    assert _parse_json('```json\n{"a": 2}\n```') == {"a": 2}
    assert _parse_json("no json here") is None
    assert _parse_json("[1,2]") is None


def _q(prov_json):
    return asyncio.run(compile_routine(
        FakeRegistry(FakeProvider(prov_json)), "x", "fake:m"))["questions"]


def test_questions_capped_at_two():
    qs = _q('{"questions":[{"id":"a","question":"A?"},'
            '{"id":"b","question":"B?"},{"id":"c","question":"C?"}]}')
    assert [q["id"] for q in qs] == ["a", "b"]


def test_question_trimmed_to_first_sentence():
    qs = _q('{"questions":[{"id":"t","question":"Which targets? '
            'The schedule format cannot restrict hours, so tell me more."}]}')
    assert qs[0]["question"] == "Which targets?"


def test_placeholder_strips_eg_prefix():
    qs = _q('{"questions":[{"id":"t","question":"Which targets?",'
            '"placeholder":"e.g., EGFR, ALK"}]}')
    assert qs[0]["placeholder"] == "EGFR, ALK"


def test_id_normalized_to_snake():
    qs = _q('{"questions":[{"id":"Research Topic!","question":"Topic?"}]}')
    assert qs[0]["id"] == "research_topic"


def test_required_only_for_watch_without_path():
    # model over-claims required on a non-path question
    qs = _q('{"trigger_kind":"manual","questions":'
            '[{"id":"t","question":"Which targets?","required":true}]}')
    assert qs[0]["required"] is False
    # watch with no path + folder question -> stays required
    qs = _q('{"trigger_kind":"watch","trigger_detail":{},"questions":'
            '[{"id":"folder","question":"Which folder to watch?",'
            '"required":true}]}')
    assert qs[0]["required"] is True
    # watch WITH a path -> nothing required
    qs = _q('{"trigger_kind":"watch","trigger_detail":{"path":"d"},'
            '"questions":[{"id":"folder","question":"Which folder?",'
            '"required":true}]}')
    assert qs[0]["required"] is False


def test_placeholder_keeps_words_starting_with_eg():
    qs = _q('{"questions":[{"id":"t","question":"Which?",'
            '"placeholder":"EGFR"},{"id":"u","question":"Which?",'
            '"placeholder":"for example: qc.nf"}]}')
    assert qs[0]["placeholder"] == "EGFR"
    assert qs[1]["placeholder"] == "qc.nf"


def test_prompt_teaches_answer_judging():
    from app.agent.prompts import utility
    p = utility("compile")
    assert "JUDGE" in p and "same id" in p
    assert 'return "questions": []' in p


def test_reasked_question_keeps_id_and_stays_optional():
    # follow-up pass: model re-asks the vague topic with the same id
    qs = _q('{"trigger_kind":"schedule","trigger_detail":'
            '{"kind":"interval","interval_s":3600},"questions":'
            '[{"id":"topic","question":"Which research topic exactly?",'
            '"placeholder":"CRISPR off-target prediction"}]}')
    assert qs == [{"id": "topic", "question": "Which research topic exactly?",
                   "placeholder": "CRISPR off-target prediction",
                   "required": False}]


def test_prompt_knows_agent_capabilities_and_asks_for_deliverable():
    from app.agent.prompts import utility
    p = utility("compile")
    assert "full Sorcery assistant" in p
    assert "what each run should PRODUCE" in p
    assert '"rna seq"' in p          # a bare field is not a topic


def test_routine_preface_prompt_exists_and_is_unattended():
    from app.agent.prompts import utility
    p = utility("routine")
    assert "ask_user is unavailable" in p
    assert "approval" in p


def test_resolved_drops_echo_of_users_own_words():
    out = asyncio.run(compile_routine(
        FakeRegistry(FakeProvider(
            '{"resolved":[{"item":"research topic","value":"RNA-seq"},'
            '{"item":"folder","value":"data/samples"}]}')),
        "deep research every hour — topic: rna seq", "fake:m"))
    assert out["resolved"] == [{"item": "folder", "value": "data/samples"}]


# -- chat transcript ----------------------------------------------------

def test_transcript_becomes_chat_turns():
    prov = FakeProvider('{}')
    asyncio.run(compile_routine(
        FakeRegistry(prov), "research hourly", "fake:m", "UTC",
        transcript=[
            {"role": "assistant", "text": "Which angle?"},
            {"role": "user", "text": "rna seq"},
            {"role": "assistant", "text": "That's a whole field."},
            {"role": "user", "text": "single-cell methods"}]))
    roles = [m["role"] for m in prov.last_msgs]
    assert roles == ["system", "user", "assistant", "user",
                     "assistant", "user"]
    assert prov.last_msgs[1]["content"].startswith("research hourly")
    assert prov.last_msgs[-1]["content"] == "single-cell methods"


def test_transcript_drops_blank_turns_and_caps_length():
    prov = FakeProvider('{}')
    asyncio.run(compile_routine(
        FakeRegistry(prov), "x", "fake:m",
        transcript=[{"role": "user", "text": "   "},
                    {"role": "user", "text": "y" * 5000}]))
    assert len(prov.last_msgs) == 3
    assert len(prov.last_msgs[2]["content"]) == 1200


def test_message_is_tidied_and_returned():
    out = asyncio.run(compile_routine(
        FakeRegistry(FakeProvider(
            '{"message":"  “rna seq” is a whole\\n field — pick an angle. "}')),
        "x", "fake:m"))
    assert out["message"] == "“rna seq” is a whole field — pick an angle."


def test_refined_instructions_trusted_on_any_turn():
    """The brief strips the cadence into the trigger — dropping it on
    the first turn left 'every 5 second' in the run task and the agent
    tried to schedule itself. Drift stays reviewable: the review card
    shows the task before create."""
    raw = '{"instructions":"Research single-cell RNA-seq methods."}'
    first = asyncio.run(compile_routine(
        FakeRegistry(FakeProvider(raw)), "x", "fake:m"))
    assert first["instructions"] == \
        "Research single-cell RNA-seq methods."
    after = asyncio.run(compile_routine(
        FakeRegistry(FakeProvider(raw)), "x", "fake:m",
        transcript=[{"role": "user", "text": "single-cell"}]))
    assert after["instructions"] == \
        "Research single-cell RNA-seq methods."


def test_prompt_has_chat_rules():
    from app.agent.prompts import utility
    p = utility("compile")
    assert "This is a chat" in p
    assert "name the SPECIFIC part" in p
    assert '"message"' in p and '"instructions"' in p


# -- prose drift: replay as JSON, retry once ----------------------------

class SeqProvider:
    name = "fake"

    def __init__(self, *outs):
        self.outs = list(outs)
        self.calls = []

    async def stream(self, messages, *, tools=None, model="", options=None):
        self.calls.append(list(messages))
        yield StreamEvent(kind="delta", text=self.outs.pop(0))


def test_assistant_turns_replayed_as_json_not_prose():
    import json as _json
    prov = FakeProvider("{}")
    asyncio.run(compile_routine(
        FakeRegistry(prov), "research hourly", "fake:m",
        transcript=[
            {"role": "assistant", "text": "Which angle?",
             "questions": [{"id": "angle", "question": "Which angle?",
                            "placeholder": "x", "required": False}]},
            {"role": "user", "text": "rna seq"}]))
    asst = prov.last_msgs[2]
    assert asst["role"] == "assistant"
    body = _json.loads(asst["content"])          # parses → it's JSON
    assert body["message"] == "Which angle?"
    assert body["questions"] == [{"id": "angle", "question": "Which angle?"}]


def test_prose_reply_gets_one_corrective_retry():
    prov = SeqProvider("Sure! Happy to help with that.",
                       '{"message":"ok","trigger_kind":"manual"}')
    out = asyncio.run(compile_routine(FakeRegistry(prov), "x", "fake:m"))
    assert out["message"] == "ok"
    assert len(prov.calls) == 2
    retry = prov.calls[1]
    assert retry[-2] == {"role": "assistant",
                         "content": "Sure! Happy to help with that."}
    assert "ONLY the JSON" in retry[-1]["content"]


def test_two_prose_replies_still_raise():
    prov = SeqProvider("nope", "still no")
    with pytest.raises(CompileError, match="JSON"):
        asyncio.run(compile_routine(FakeRegistry(prov), "x", "fake:m"))
    assert len(prov.calls) == 2


def test_empty_reply_retries_too():
    prov = SeqProvider("", '{"trigger_kind":"watch"}')
    out = asyncio.run(compile_routine(FakeRegistry(prov), "x", "fake:m"))
    assert out["spec"]["trigger_kind"] == "watch"
    assert prov.calls[1][-2]["content"] == "(empty)"


def test_prompt_demands_json_every_turn():
    from app.agent.prompts import utility
    assert "ONLY the JSON object" in utility("compile")


# -- current settings ride along so the model edits, not redoes ---------

def test_current_settings_ride_on_the_latest_user_turn():
    import json as _json
    prov = FakeProvider("{}")
    cur = {"trigger_kind": "watch", "context": ["data/rnaseq"]}
    asyncio.run(compile_routine(
        FakeRegistry(prov), "analyze rna-seq", "fake:m",
        transcript=[
            {"role": "assistant", "text": "Which folder?"},
            {"role": "user", "text": "data/rnaseq"}],
        current=cur))
    last = prov.last_msgs[-1]
    assert last["role"] == "user"
    assert last["content"].startswith("data/rnaseq")
    inner = last["content"].split("<current_settings>\n")[1].split(
        "\n</current_settings>")[0]
    assert _json.loads(inner) == cur
    # not smeared onto earlier turns
    assert all("<current_settings>" not in m["content"]
               for m in prov.last_msgs[1:-1])      # skip the system prompt


def test_current_settings_capped():
    prov = FakeProvider("{}")
    asyncio.run(compile_routine(
        FakeRegistry(prov), "x", "fake:m",
        transcript=[{"role": "user", "text": "y"}],
        current={"blob": "z" * 20000}))
    assert len(prov.last_msgs[-1]["content"]) < 4300


def test_no_current_means_no_block():
    prov = FakeProvider("{}")
    asyncio.run(compile_routine(FakeRegistry(prov), "x", "fake:m"))
    assert "<current_settings>" not in prov.last_msgs[-1]["content"]


def test_prompt_requires_brief_and_editing():
    from app.agent.prompts import utility
    p = utility("compile")
    assert "REQUIRED once the user has replied" in p
    assert "Start from it" in p                 # edit <current_settings>
    assert "Do not treat a question as an answer" in p
    assert "Say what you changed" in p
