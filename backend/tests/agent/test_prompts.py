# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Prompt loader — prompts are versioned data loaded by name; failures
are loud, never silent empty sections."""

import pytest

from app.agent.prompts import (
    PromptError, clear_cache, prompt, prompt_json, render)


class TestLoad:
    def test_system_loads(self):
        text = prompt("suite/system/base")
        assert "Sorcery" in text
        assert "tools" in text

    def test_mode_prompts_load(self):
        for mode in ("apprentice", "adept", "scribe", "archmage"):
            text = prompt(f"suite/modes/{mode}")
            assert mode.capitalize() in text or mode.title() in text \
                or mode in text

    def test_missing_prompt_raises(self):
        with pytest.raises(PromptError, match="not found"):
            prompt("does/not/exist")

    def test_tools_json_is_the_schema_source(self):
        tools = prompt_json("tools")["tools"]
        names = {t["function"]["name"] for t in tools}
        assert {"file_op", "terminal_op", "runbook_op", "canvas_apply",
                "canvas_read", "db_query", "studio_control", "agent_op",
                "ask_user"} <= names
        for t in tools:
            fn = t["function"]
            assert fn["description"], f"{fn['name']} has no description"
            assert fn["parameters"]["type"] == "object"

    def test_schemas_use_suite_docs(self):
        from app.agent.tools import tool_schemas
        descs = {t["function"]["name"]: t["function"]["description"]
                 for t in tool_schemas()}
        assert "Ops per db" in descs["db_query"] or \
            "Databases" in descs["db_query"]
        assert "canvas_apply" in descs["canvas_apply"]
        assert "todo" in descs["agent_op"]

    def test_malformed_placeholder(self):
        with pytest.raises(PromptError, match="placeholders"):
            render("session", mode="x")  # missing the rest

    def test_render_session(self):
        text = render(
            "session", mode="adept", model="q:test",
            workspaces="w1=root", mentions="none", skills="none")
        assert "adept" in text and "q:test" in text


    def test_suite_tool_docs_exist(self):
        for doc in ("graph", "file_op", "terminal_op", "runbook_op",
                    "db_query", "studio_control", "agent_op",
                    "ask_user"):
            assert prompt(f"suite/tools/{doc}").strip(), doc

    def test_suite_structure_intact(self):
        for p in ("README", "agents/graph", "agents/control",
                  "agents/explore", "agents/utility", "skills/README",
                  "catalog/README"):
            assert prompt(f"suite/{p}").strip(), p


class TestCaching:
    def test_cache_roundtrip(self):
        a = prompt("suite/system/base")
        clear_cache()
        b = prompt("suite/system/base")
        assert a == b
