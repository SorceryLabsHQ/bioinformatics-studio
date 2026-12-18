# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Ollama + Z.ai providers — wire parsing and message conversion.

The daemons/APIs themselves aren't needed: the parsers are the
contract point — deltas, multi-call chunks, usage, error lines,
malformed input.
"""

import asyncio
import json

import httpx

from app.agent.providers.ollama import _parse_line, _wire_message
from app.agent.providers.zai import (
    ZaiProvider,
    _parse_line as zai_parse,
    _wire_message as zai_wire,
)


def chunk(**kw):
    return json.dumps(kw)


def test_gateway_openrouter_metadata_and_cache_options():
    from app.agent.providers.gateway import GatewayProvider
    from app.agent.providers.registry import ModelRegistry

    seen = []
    status = {"source": "cache", "fetched_at": 100, "refresh_at": 200, "expires_at": 300}
    prices = {"input_per_million": 1.2, "output_per_million": 2.4,
              "cached_input_per_million": 0.12, "cache_write_per_million": 1.5,
              "currency": "USD", "version": 1}

    def handle(request):
        if request.method == "GET":
            return httpx.Response(200, json={"pricing_status": status, "data": [{
                "id": "alias", "provider": "openrouter", "context_length": 10000,
                "supports_tools": False, "supports_vision": True,
                "pricing": prices,
            }]})
        seen.append(json.loads(request.content))
        return httpx.Response(200, text='data: ' + json.dumps({
            "choices": [], "usage": {"prompt_tokens": 100, "completion_tokens": 1,
                "prompt_tokens_details": {"cached_tokens": 80, "cache_write_tokens": 20}},
        }) + '\n\ndata: [DONE]\n\n')

    async def exercise():
        provider = GatewayProvider(base_url="https://gateway.test",
            key_resolver=lambda: "test-key", transport=httpx.MockTransport(handle))
        models = await ModelRegistry([provider]).list_models()
        assert models[0]["pricing"] == prices
        assert models[0]["pricing_status"] == status
        assert models[0]["supports_tools"] is False
        assert models[0]["supports_vision"] is True
        events = [event async for event in provider.stream(
            [{"role": "user", "content": [{"type": "text", "text": "stable",
                "cache_control": {"type": "ephemeral", "ttl": "1h"}}]}],
            model="gateway:alias", options={"prompt_cache_key": "prefix"})]
        assert events[0].usage["cache_write_tokens"] == 20
        assert seen[0]["prompt_cache_key"] == "prefix"
        assert seen[0]["messages"][0]["content"][0]["cache_control"]["ttl"] == "1h"

    asyncio.run(exercise())


class TestParseLine:
    def test_delta(self):
        evs = _parse_line(chunk(
            message={"role": "assistant", "content": "hello"}, done=False))
        assert len(evs) == 1
        assert evs[0].kind == "delta" and evs[0].text == "hello"

    def test_empty_and_malformed(self):
        assert _parse_line("") == []
        assert _parse_line("   ") == []
        evs = _parse_line("{not json")
        assert evs[0].kind == "error"

    def test_tool_calls_all_surface(self):
        evs = _parse_line(chunk(message={
            "role": "assistant",
            "tool_calls": [
                {"function": {"name": "file_op",
                              "arguments": {"action": "read"}}},
                {"function": {"name": "db_query",
                              "arguments": {"db": "state"}}},
            ]}))
        assert [e.call.name for e in evs] == ["file_op", "db_query"]
        assert evs[0].call.args == {"action": "read"}

    def test_tool_call_args_as_string(self):
        evs = _parse_line(chunk(message={
            "role": "assistant",
            "tool_calls": [{"function": {
                "name": "file_op",
                "arguments": '{"action": "ls"}'}}]}))
        assert evs[0].call.args == {"action": "ls"}

    def test_done_usage(self):
        evs = _parse_line(chunk(
            message={"role": "assistant"}, done=True,
            prompt_eval_count=10, eval_count=5, eval_duration=2_000_000))
        assert evs[0].kind == "usage"
        assert evs[0].usage["prompt_tokens"] == 10
        assert evs[0].usage["eval_tokens"] == 5
        assert evs[0].usage["eval_ms"] == 2

    def test_top_level_error(self):
        evs = _parse_line(chunk(error="model not found"))
        assert evs[0].kind == "error"
        assert "model not found" in evs[0].error


class TestWireMessage:
    def test_plain(self):
        m = _wire_message({"role": "user", "content": "hi"})
        assert m == {"role": "user", "content": "hi"}

    def test_tool_calls_pass_through(self):
        tc = [{"id": "c1", "type": "function",
               "function": {"name": "file_op", "arguments": {}}}]
        m = _wire_message({"role": "assistant", "content": "",
                           "tool_calls": tc})
        assert m["tool_calls"] == tc

    def test_tool_result_carries_name(self):
        m = _wire_message({"role": "tool", "content": "{}",
                           "name": "file_op"})
        assert m["name"] == "file_op"


class TestOllamaRequestBody:
    """num_ctx — the daemon defaults it to 4096, under any agent turn
    ("request exceeds the available context size"); the provider pins
    a floor and a caller-supplied value wins."""

    def _sent(self, *, options=None):
        import json as _json
        from app.agent.providers.ollama import OllamaProvider
        seen = {}

        def handler(request):
            seen["body"] = _json.loads(request.content)
            return httpx.Response(
                200, text='{"done": true}\n',
                headers={"content-type": "application/x-ndjson"})

        async def go():
            p = OllamaProvider(
                base_url="http://ollama.test",
                transport=httpx.MockTransport(handler))
            async for _ in p.stream(
                    [{"role": "user", "content": "hi"}],
                    model="qwen3:8b", options=options):
                pass
        asyncio.run(go())
        return seen["body"]

    def test_num_ctx_floor_when_unset(self):
        from app.agent.providers.ollama import DEFAULT_NUM_CTX
        b = self._sent()
        assert b["options"]["num_ctx"] == DEFAULT_NUM_CTX
        assert b["options"]["temperature"] == 0.2

    def test_caller_num_ctx_wins(self):
        b = self._sent(options={"num_ctx": 131072})
        assert b["options"]["num_ctx"] == 131072


# -- Z.ai (OpenAI-compatible SSE) -------------------------------------------------


def sse(obj) -> str:
    return "data: " + json.dumps(obj)


class TestZaiParse:
    def test_delta(self):
        evs = zai_parse(sse({"choices": [{"delta": {"content": "hi"},
                                         "finish_reason": None}]}), {})
        assert [e.kind for e in evs] == ["delta"] and evs[0].text == "hi"

    def test_reasoning_content_maps_to_thinking(self):
        evs = zai_parse(sse({"choices": [{"delta": {
            "reasoning_content": "hmm"}, "finish_reason": None}]}), {})
        assert evs[0].kind == "thinking" and evs[0].text == "hmm"

    def test_openrouter_reasoning_maps_to_thinking(self):
        """OpenRouter normalizes hidden reasoning into `delta.reasoning`
        — the gateway:OpenRouter path streamed the whole think phase
        silently until this field was read."""
        evs = zai_parse(sse({"choices": [{"delta": {
            "reasoning": "let me think"}, "finish_reason": None}]}), {})
        assert evs[0].kind == "thinking"
        assert evs[0].text == "let me think"

    def test_reasoning_details_fallback(self):
        """Providers that emit only a reasoning_details array still
        surface as thinking."""
        evs = zai_parse(sse({"choices": [{"delta": {
            "reasoning_details": [
                {"type": "reasoning.text", "text": "part one "},
                {"type": "reasoning.text", "text": "part two"},
                {"type": "other", "text": "ignored"},
            ]}, "finish_reason": None}]}), {})
        assert evs[0].kind == "thinking"
        assert evs[0].text == "part one part two"

    def test_finish_reason_emits_finish_event(self):
        evs = zai_parse(sse({"choices": [{"delta": {
            "content": "done"}, "finish_reason": "length"}]}), {})
        kinds = [e.kind for e in evs]
        assert kinds == ["delta", "finish"]
        assert evs[-1].text == "length"

    def test_tool_call_streams_fragments_flush_on_finish(self):
        pending: dict = {}
        # fragment 1: id + name, fragment 2: arguments pieces
        zai_parse(sse({"choices": [{"delta": {"tool_calls": [
            {"index": 0, "id": "call_1",
             "function": {"name": "file_op", "arguments": ""}}]},
            "finish_reason": None}]}), pending)
        zai_parse(sse({"choices": [{"delta": {"tool_calls": [
            {"index": 0,
             "function": {"arguments": '{"act'}},
            ]},
            "finish_reason": None}]}), pending)
        evs = zai_parse(sse({"choices": [{"delta": {"tool_calls": [
            {"index": 0,
             "function": {"arguments": 'ion":"read"}'}}]},
            "finish_reason": "tool_calls"}]}), pending)
        assert [e.kind for e in evs] == ["tool_call", "finish"]
        assert evs[0].call.name == "file_op"
        assert evs[0].call.args == {"action": "read"}
        assert evs[0].call.id == "call_1"
        assert evs[1].text == "tool_calls"
        assert pending == {}  # flushed

    def test_parallel_tool_calls_order_by_index(self):
        pending: dict = {}
        evs = zai_parse(sse({"choices": [{"delta": {"tool_calls": [
            {"index": 1, "id": "c2",
             "function": {"name": "b", "arguments": "{}"}},
            {"index": 0, "id": "c1",
             "function": {"name": "a", "arguments": "{}"}},
        ]}, "finish_reason": "tool_calls"}]}), pending)
        calls = [e for e in evs if e.kind == "tool_call"]
        assert [e.call.name for e in calls] == ["a", "b"]

    def test_done_line_flushes(self):
        pending = {0: {"id": "c", "name": "t", "args": '{"x":1}'}}
        evs = zai_parse("data: [DONE]", pending)
        assert evs[0].call.args == {"x": 1}

    def test_leaked_arg_key_serialization_salvaged(self):
        """glm leaks <arg_key>/<arg_value> markers into the JSON blob —
        rebuild the pair in place so the call still lands."""
        raw = (
            '{"action":"append","ws":"w1","path":"work.nbk",'
            '"payload":markdown</arg_key> <arg_value>## A Tale\n\n'
            'Once, there was a cow.}'
        )
        pending = {0: {"id": "c", "name": "notebook_op", "args": raw}}
        evs = zai_parse("data: [DONE]", pending)
        args = evs[0].call.args
        assert args["action"] == "append"
        assert args["path"] == "work.nbk"
        assert args["payload"] == {"markdown": "## A Tale\n\nOnce, there was a cow."}

    def test_unsalvageable_args_stay_raw(self):
        pending = {0: {"id": "c", "name": "t", "args": "not json at all{"}}
        evs = zai_parse("data: [DONE]", pending)
        assert evs[0].call.args == {"_raw": "not json at all{"}

    def test_non_dict_args_wrapped_as_raw(self):
        """arguments that parse to a scalar/array aren't a dict — wrap
        the raw text so downstream .get() calls never crash."""
        pending = {0: {"id": "c", "name": "t", "args": '"read"'},
                   1: {"id": "d", "name": "u", "args": "[1,2]"}}
        evs = zai_parse("data: [DONE]", pending)
        assert evs[0].call.args == {"_raw": '"read"'}
        assert evs[1].call.args == {"_raw": "[1,2]"}

    def test_usage_chunk(self):
        evs = zai_parse(sse({
            "choices": [], "usage": {"prompt_tokens": 9,
                                     "completion_tokens": 4}}), {})
        assert evs[0].kind == "usage"
        assert evs[0].usage == {"prompt_tokens": 9, "eval_tokens": 4,
                                "cached_tokens": 0}

    def test_usage_chunk_cache_hit(self):
        """prompt_tokens_details.cached_tokens is the prompt subset
        z.ai's implicit cache served — flows to meta.usage."""
        evs = zai_parse(sse({
            "choices": [],
            "usage": {"prompt_tokens": 1200, "completion_tokens": 40,
                      "prompt_tokens_details": {"cached_tokens": 800},
                      "total_tokens": 1240}}), {})
        assert evs[0].kind == "usage"
        assert evs[0].usage == {"prompt_tokens": 1200, "eval_tokens": 40,
                                "cached_tokens": 800}

    def test_openrouter_cache_write_and_delta_in_same_chunk(self):
        evs = zai_parse(sse({
            "choices": [{"delta": {"content": "last token"}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 100, "completion_tokens": 5,
                      "prompt_tokens_details": {"cached_tokens": 40,
                                               "cache_write_tokens": 20}},
        }), {})
        assert evs[0].usage["cache_write_tokens"] == 20
        assert evs[1].kind == "delta" and evs[1].text == "last token"

    def test_usage_chunk_deepseek_shape(self):
        """Some OpenAI-compat frontends report the same count as
        prompt_cache_hit_tokens instead — read either."""
        evs = zai_parse(sse({
            "choices": [],
            "usage": {"prompt_tokens": 100, "completion_tokens": 5,
                      "prompt_cache_hit_tokens": 60}}), {})
        assert evs[0].usage["cached_tokens"] == 60

    def test_usage_chunk_gateway_charged_mc(self):
        """The gateway's terminal synthetic chunk carries the settled
        charge — flows to meta.usage.charged_mc → the turn's Credits
        stat. Direct z.ai/ollama never send it."""
        evs = zai_parse(sse({
            "choices": [],
            "usage": {"prompt_tokens": 100, "completion_tokens": 5,
                      "prompt_tokens_details": {"cached_tokens": 40},
                      "charged_mc": 12345}}), {})
        assert evs[0].kind == "usage"
        assert evs[0].usage == {"prompt_tokens": 100, "eval_tokens": 5,
                                "cached_tokens": 40, "charged_mc": 12345}

    def test_error_objects(self):
        evs = zai_parse(sse({"error": {"message": "bad key"}}), {})
        assert evs[0].kind == "error" and "bad key" in evs[0].error

    def test_non_data_and_malformed(self):
        assert zai_parse("event: ping", {}) == []
        assert zai_parse("", {}) == []
        evs = zai_parse("data: {not json", {})
        assert evs[0].kind == "error"


class TestZaiWireMessage:
    def test_tool_call_args_dumped_to_string(self):
        m = zai_wire({"role": "assistant", "content": "",
                      "tool_calls": [{
                          "id": "c1", "type": "function",
                          "function": {"name": "file_op",
                                       "arguments": {"action": "read"}}}]})
        fn = m["tool_calls"][0]["function"]
        assert fn["name"] == "file_op"
        assert json.loads(fn["arguments"]) == {"action": "read"}

    def test_tool_row_carries_call_id_and_name(self):
        m = zai_wire({"role": "tool", "content": "{}",
                      "name": "file_op", "tool_call_id": "call_9"})
        assert m["role"] == "tool"
        assert m["tool_call_id"] == "call_9"
        assert m["name"] == "file_op"


class TestZaiProvider:
    def test_resolve_strips_prefix(self):
        p = ZaiProvider(key_resolver=lambda: "k")
        assert p.resolve("zai:glm-4.5-flash") == "glm-4.5-flash"
        assert p.resolve("glm-4.5-flash") == "glm-4.5-flash"

    def test_info_table(self):
        p = ZaiProvider(key_resolver=lambda: "k")
        mi = p.info("zai:glm-5.2")
        assert mi.context_length == 1_048_576
        assert mi.supports_tools and mi.family == "glm"

    def test_resolver_beats_env(self, monkeypatch):
        monkeypatch.setenv("ZAI_API_KEY", "env-key")
        p = ZaiProvider(key_resolver=lambda: "store-key")
        assert p._api_key() == "store-key"

    def test_env_fallback(self, monkeypatch):
        monkeypatch.setenv("ZAI_API_KEY", "env-key")
        assert ZaiProvider()._api_key() == "env-key"

    def test_resolver_exception_falls_through_to_env(self, monkeypatch):
        monkeypatch.setenv("ZAI_API_KEY", "env-key")

        def boom():
            raise RuntimeError("locked")

        assert ZaiProvider(key_resolver=boom)._api_key() == "env-key"

    def test_missing_key_is_error_event(self, monkeypatch):
        monkeypatch.delenv("ZAI_API_KEY", raising=False)
        monkeypatch.delenv("SORCERY_ZAI_API_KEY", raising=False)
        p = ZaiProvider()

        async def collect():
            return [e async for e in p.stream([], model="zai:glm-5")]

        evs = asyncio.run(collect())
        assert evs[0].kind == "error" and "api key" in evs[0].error

    def test_list_models_empty_without_key(self, monkeypatch):
        monkeypatch.delenv("ZAI_API_KEY", raising=False)
        monkeypatch.delenv("SORCERY_ZAI_API_KEY", raising=False)
        p = ZaiProvider()
        assert asyncio.run(p.list_models()) == []

    def test_free_tier_marks_only_flash_not_flashx(self):
        p = ZaiProvider()
        assert p._info_for("glm-4.7-flash").free is True
        assert p._info_for("glm-4.5-flash").free is True
        assert p._info_for("glm-4.6v-flash").free is True
        # flashx is the paid faster variant — must NOT read as free
        assert p._info_for("glm-4.7-flashx").free is False
        assert p._info_for("glm-4.6").free is False


class TestZaiRequestBody:
    """What actually goes on the wire — glm-5.3 always reasons and
    answers `thinking:disabled` with a hard 400, so its only knob is
    `reasoning_effort`."""

    TOOLS = [{"type": "function", "function": {"name": "x",
                                               "parameters": {"type": "object"}}}]

    def _sent(self, model, *, tools=None, options=None):
        import json as _json
        seen = {}

        def handler(request):
            seen["body"] = _json.loads(request.content)
            return httpx.Response(
                200, text="data: [DONE]\n\n",
                headers={"content-type": "text/event-stream"})

        async def go():
            p = ZaiProvider(key_resolver=lambda: "k",
                            transport=httpx.MockTransport(handler))
            async for _ in p.stream([{"role": "user", "content": "hi"}],
                                    tools=tools, model=model,
                                    options=options):
                pass
        asyncio.run(go())
        return seen["body"]

    def test_glm53_with_tools_defaults_to_high_effort(self):
        b = self._sent("zai:glm-5.3-flash", tools=self.TOOLS)
        assert b["reasoning_effort"] == "high"
        assert "thinking" not in b

    def test_glm53_without_tools_leaves_reasoning_alone(self):
        b = self._sent("zai:glm-5.3-flash")
        assert "reasoning_effort" not in b and "thinking" not in b

    def test_explicit_effort_wins_over_the_tool_default(self):
        b = self._sent("zai:glm-5.3-flash", tools=self.TOOLS,
                       options={"reasoning_effort": "high"})
        assert b["reasoning_effort"] == "high"

    def test_invalid_effort_is_dropped_not_sent(self):
        b = self._sent("zai:glm-5.3-flash", tools=self.TOOLS,
                       options={"reasoning_effort": "ludicrous"})
        assert "reasoning_effort" not in b

    def test_default_effort_is_unset_not_sent(self):
        """the settings UI stores the literal "default" for the cleared
        state — it must behave like no override (tool default kicks in),
        not go on the wire as an invalid effort."""
        b = self._sent("zai:glm-5.3-flash", tools=self.TOOLS,
                       options={"reasoning_effort": "default"})
        assert b["reasoning_effort"] == "high"
        b2 = self._sent("zai:glm-5.3-flash",
                        options={"reasoning_effort": "default"})
        assert "reasoning_effort" not in b2

    def test_think_false_never_becomes_thinking_disabled_on_glm53(self):
        """the 400 'cannot be disabled' trap"""
        b = self._sent("zai:glm-5.3-flash", tools=self.TOOLS,
                       options={"think": False})
        assert "thinking" not in b

    def test_older_models_keep_the_thinking_toggle_and_no_effort(self):
        b = self._sent("zai:glm-4.5-flash", tools=self.TOOLS,
                       options={"think": False})
        assert b["thinking"] == {"type": "disabled"}
        assert "reasoning_effort" not in b


# -- vLLM (OpenAI-compatible, self-hosted) --------------------------------------


class TestVLLMProvider:
    def test_resolve_strips_prefix(self):
        from app.agent.providers.vllm import VLLMProvider

        p = VLLMProvider(base_url="http://vllm.test")
        assert p.resolve("vllm:org/model-7b") == "org/model-7b"
        assert p.resolve("org/model-7b") == "org/model-7b"

    def test_v1_suffix_not_doubled(self):
        """an OpenAI-style base already ending /v1 keeps its mount —
        doubling it would 404 every call."""
        from app.agent.providers.vllm import VLLMProvider

        assert VLLMProvider(base_url="http://h:8000")._api == \
            "http://h:8000/v1"
        assert VLLMProvider(base_url="http://h:8000/v1")._api == \
            "http://h:8000/v1"
        assert VLLMProvider(base_url="http://h:8000/v1/")._api == \
            "http://h:8000/v1"

    def test_stream_posts_to_v1_and_reports_usage(self):
        import json as _json
        from app.agent.providers.vllm import VLLMProvider

        seen = {}

        def handler(request):
            seen["url"] = str(request.url)
            seen["body"] = _json.loads(request.content)
            seen["auth"] = request.headers.get("authorization")
            return httpx.Response(
                200,
                text="data: " + _json.dumps({
                    "choices": [{"delta": {"content": "hi"},
                                 "finish_reason": "stop"}],
                    "usage": {"prompt_tokens": 3,
                              "completion_tokens": 2},
                }) + "\n\ndata: [DONE]\n\n",
                headers={"content-type": "text/event-stream"})

        async def go():
            p = VLLMProvider(base_url="http://vllm.test",
                             transport=httpx.MockTransport(handler))
            return [e async for e in p.stream(
                [{"role": "user", "content": "hey"}],
                model="vllm:org/m", options={"max_tokens": 5})]

        evs = asyncio.run(go())
        assert seen["url"] == "http://vllm.test/v1/chat/completions"
        assert seen["body"]["model"] == "org/m"
        assert seen["body"]["max_tokens"] == 5
        assert seen["body"]["stream_options"] == {"include_usage": True}
        assert seen["auth"] is None  # no key configured → no header
        kinds = [e.kind for e in evs]
        assert "delta" in kinds and "usage" in kinds
        delta = next(e for e in evs if e.kind == "delta")
        assert delta.text == "hi"

    def test_api_key_env_sends_bearer(self, monkeypatch):
        from app.agent.providers.vllm import VLLMProvider

        monkeypatch.setenv("VLLM_API_KEY", "local-key")
        seen = {}

        def handler(request):
            seen["auth"] = request.headers.get("authorization")
            return httpx.Response(200, text="data: [DONE]\n\n")

        async def go():
            p = VLLMProvider(base_url="http://vllm.test",
                             transport=httpx.MockTransport(handler))
            async for _ in p.stream([{"role": "user", "content": "x"}],
                                    model="m"):
                pass

        asyncio.run(go())
        assert seen["auth"] == "Bearer local-key"

    def test_list_models_maps_max_model_len_and_free(self):
        from app.agent.providers.vllm import VLLMProvider

        def handler(request):
            return httpx.Response(200, json={"data": [
                {"id": "org/big-70b", "max_model_len": 131072},
                {"id": "org/tiny"},
            ]})

        p = VLLMProvider(base_url="http://vllm.test",
                         transport=httpx.MockTransport(handler))
        models = asyncio.run(p.list_models())
        assert [m.name for m in models] == ["org/big-70b", "org/tiny"]
        assert models[0].context_length == 131072
        assert models[1].context_length is None
        assert all(m.free and m.provider == "vllm" for m in models)
        # the list sighting fills info()'s sync ctx lookup
        assert p.info("vllm:org/big-70b").context_length == 131072

    def test_unreachable_is_error_event_not_raise(self):
        from app.agent.providers.vllm import VLLMProvider

        async def go():
            p = VLLMProvider(base_url="http://127.0.0.1:1")  # nothing
            return [e async for e in p.stream(
                [{"role": "user", "content": "x"}], model="m")]

        evs = asyncio.run(go())
        assert evs[0].kind == "error"
        assert "unreachable" in evs[0].error

    def test_no_tool_parser_400_retries_without_tools(self):
        """a serve without --enable-auto-tool-choice 400s on tools —
        the provider retries the turn without them and remembers."""
        import json as _json
        from app.agent.providers.vllm import VLLMProvider

        calls = []

        def handler(request):
            body = _json.loads(request.content)
            calls.append("tools" in body)
            if "tools" in body:
                return httpx.Response(400, json={"error": {
                    "message": "'auto' tool choice requires "
                               "--enable-auto-tool-choice and "
                               "--tool-call-parser to be set"}})
            return httpx.Response(
                200, text="data: " + _json.dumps({
                    "choices": [{"delta": {"content": "hi"},
                                 "finish_reason": "stop"}]})
            + "\n\ndata: [DONE]\n\n",
                headers={"content-type": "text/event-stream"})

        TOOLS = [{"type": "function", "function": {
            "name": "t", "description": "d",
            "parameters": {"type": "object"}}}]

        async def go(p):
            return [e async for e in p.stream(
                [{"role": "user", "content": "hey"}],
                tools=TOOLS, model="vllm:org/m")]

        p = VLLMProvider(base_url="http://vllm.test",
                         transport=httpx.MockTransport(handler))
        evs = asyncio.run(go(p))
        assert calls == [True, False]        # 400 → retry stripped
        assert not any(e.kind == "error" for e in evs)
        assert any(e.kind == "delta" and e.text == "hi" for e in evs)
        assert p._no_tools is True
        assert p.info("vllm:org/m").supports_tools is False

        # a second turn never sends tools again — one API call total
        calls.clear()
        evs = asyncio.run(go(p))
        assert calls == [False]
        assert not any(e.kind == "error" for e in evs)


class TestRegistryProviderSwap:
    """Settings → Integrations hot-swaps providers on the live
    registry — a removed provider must lose its listing attributions
    too, or old specs keep routing to a detached backend."""

    def test_remove_drops_listing_attribution(self):
        from app.agent.providers.base import ModelInfo
        from app.agent.providers.registry import ModelRegistry

        class Fake:
            name = "fake"

            async def list_models(self):
                return [ModelInfo(name="m1", provider="fake")]

            def resolve(self, spec):
                return spec

        reg = ModelRegistry([Fake()])
        asyncio.run(reg.list_models())
        assert reg.provider_for("fake:m1").name == "fake"
        reg.remove_provider("fake")
        assert "fake" not in reg.providers
        assert reg._listed.get("fake:m1") is None

    def test_add_replaces_same_name(self):
        from app.agent.providers.registry import ModelRegistry

        class Fake:
            def __init__(self, tag):
                self.tag = tag
                self.name = "fake"

            def resolve(self, spec):
                return spec

        reg = ModelRegistry([Fake("a")])
        reg.add_provider(Fake("b"))
        assert reg.providers["fake"].tag == "b"


class TestGatewayReasoningEffort:
    """The gateway path bypasses ZaiProvider's tool-effort default —
    the provider injects reasoning_effort=low itself or glm-5.3 burns
    every tool step on hidden chain-of-thought."""

    TOOLS = [{"type": "function", "function": {"name": "x",
                                               "parameters": {"type": "object"}}}]

    def _sent(self, model, *, tools=None, options=None):
        import json as _json
        seen = {}

        def handler(request):
            seen["body"] = _json.loads(request.content)
            return httpx.Response(
                200, text="data: [DONE]\n\n",
                headers={"content-type": "text/event-stream"})

        async def go():
            from app.agent.providers.gateway import GatewayProvider
            p = GatewayProvider(
                base_url="https://gateway.test",
                key_resolver=lambda: "k",
                transport=httpx.MockTransport(handler))
            async for _ in p.stream([{"role": "user", "content": "hi"}],
                                    tools=tools, model=model,
                                    options=options):
                pass
        asyncio.run(go())
        return seen["body"]

    def test_glm53_with_tools_defaults_to_high_effort(self):
        b = self._sent("gateway:zai/glm-5.3-flash", tools=self.TOOLS)
        assert b["reasoning_effort"] == "high"
        assert b["model"] == "zai/glm-5.3-flash"

    def test_glm53_without_tools_leaves_reasoning_alone(self):
        b = self._sent("gateway:zai/glm-5.3-flash")
        assert "reasoning_effort" not in b

    def test_explicit_effort_wins_over_the_tool_default(self):
        b = self._sent("gateway:zai/glm-5.3-flash", tools=self.TOOLS,
                       options={"reasoning_effort": "high"})
        assert b["reasoning_effort"] == "high"

    def test_other_models_get_no_injected_effort(self):
        b = self._sent("gateway:zai/glm-4.5-flash", tools=self.TOOLS)
        assert "reasoning_effort" not in b

    def test_deepseek_gets_the_tool_effort_too(self):
        """deepseek-v4.1 reasons unconditionally (measured: 8k+ chunks
        on a tool prompt) — same effort policy as glm."""
        b = self._sent("gateway:deepseek-v4.1-flash", tools=self.TOOLS)
        assert b["reasoning_effort"] == "high"

    def test_claude_gets_no_injected_effort(self):
        """sonnet's extended thinking is opt-in — the tool default
        must NOT turn it on for every step."""
        b = self._sent("gateway:claude-sonnet-5.5", tools=self.TOOLS)
        assert "reasoning_effort" not in b

    def test_default_sentinel_becomes_the_tool_default(self):
        b = self._sent("gateway:zai/glm-5.3-flash", tools=self.TOOLS,
                       options={"reasoning_effort": "default"})
        assert b["reasoning_effort"] == "high"

    def test_invalid_effort_is_dropped_not_sent(self):
        b = self._sent("gateway:zai/glm-5.3-flash", tools=self.TOOLS,
                       options={"reasoning_effort": "ludicrous"})
        assert "reasoning_effort" not in b

    def test_explicit_effort_forwards_on_non_reasoning_models(self):
        """non-glm-5.3 upstreams (OpenRouter etc.) keep caller effort —
        only the DEFAULT injection is glm-5.3-scoped."""
        b = self._sent("gateway:openrouter/x", tools=self.TOOLS,
                       options={"reasoning_effort": "high"})
        assert b["reasoning_effort"] == "high"

    def test_temperature_is_pinned_like_the_direct_provider(self):
        """ZaiProvider/OllamaProvider both send 0.2 — the gateway path
        sent nothing, so the upstream default applied and tool-call
        arguments drifted."""
        b = self._sent("gateway:zai/glm-5.3-flash", tools=self.TOOLS)
        assert b["temperature"] == 0.2

    def test_explicit_temperature_wins_over_the_pin(self):
        b = self._sent("gateway:zai/glm-5.3-flash", tools=self.TOOLS,
                       options={"temperature": 0.9})
        assert b["temperature"] == 0.9


class _Stub:
    """Minimal ChatProvider for registry routing tests."""

    def __init__(self, name, model_names):
        self.name = name
        self._names = model_names

    async def stream(self, messages, **kw):  # pragma: no cover
        yield

    async def list_models(self):
        from app.agent.providers.base import ModelInfo
        return [ModelInfo(name=n, provider=self.name)
                for n in self._names]

    def resolve(self, spec):
        p = f"{self.name}:"
        return spec[len(p):] if spec.startswith(p) else spec


class TestRegistryRouting:
    def test_listed_ollama_tags_route_to_ollama_not_gateway(self):
        """'qwen3.5:4b' splits on ':' like a provider spec — the
        catalog listing, not the prefix, decides who serves it."""
        from app.agent.providers.registry import ModelRegistry
        gw = _Stub("gateway", ["glm-5.3-flash"])
        ol = _Stub("ollama", ["qwen3.5:4b"])
        reg = ModelRegistry([gw, ol])
        asyncio.run(reg.list_models())
        assert reg.provider_for("qwen3.5:4b") is ol
        assert reg.provider_for("gateway:glm-5.3-flash") is gw
        assert reg.provider_for("ollama:qwen3.5:4b") is ol

    def test_unlisted_specs_fall_to_gateway(self):
        """anything the listing didn't attribute stays on the metered
        path — ollama only claims names it actually reported."""
        from app.agent.providers.registry import ModelRegistry
        gw = _Stub("gateway", [])
        ol = _Stub("ollama", [])
        reg = ModelRegistry([gw, ol])
        asyncio.run(reg.list_models())
        assert reg.provider_for("glm-5.3-flash") is gw
        assert reg.provider_for("unlisted:tag") is gw
