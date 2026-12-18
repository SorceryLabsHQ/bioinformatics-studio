#!/usr/bin/env python3
# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Per-chunk timing harness for OpenAI-compatible streaming endpoints.

Answers "how long does every token take" with real numbers: for each
run it records TTFT, every chunk's arrival offset, which chunks carry
reasoning vs content vs tool-calls, and the inter-chunk gap stats.

    python scripts/token_timing.py \
        --url https://openrouter.ai/api/v1/chat/completions \
        --key "$OR_KEY" --model z-ai/glm-5.3-flash \
        --runs 3 --prompt "Say hello." \
        [--max-tokens 8192] [--reasoning max|low|high|none] [--tools]

Reasoning chunks are printed indented so the invisible-think phase is
visible in the trace itself.
"""

import argparse
import json
import statistics
import sys
import time
import urllib.request


def stream_once(url, key, body, timeout=600):
    """Returns (events, error). events = [(t_offset, kind, text)]."""
    req = urllib.request.Request(
        url, data=json.dumps(body).encode(),
        headers={"Authorization": f"Bearer {key}",
                 "Content-Type": "application/json",
                 "Accept": "text/event-stream"},
        method="POST")
    t0 = time.monotonic()
    events = []
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            for raw in resp:
                line = raw.decode("utf-8", "replace").strip()
                if not line.startswith("data:"):
                    continue
                data = line[5:].strip()
                if data == "[DONE]":
                    events.append((time.monotonic() - t0, "done", ""))
                    break
                try:
                    chunk = json.loads(data)
                except json.JSONDecodeError:
                    continue
                if chunk.get("usage"):
                    events.append((time.monotonic() - t0, "usage",
                                   json.dumps(chunk["usage"])))
                for ch in chunk.get("choices") or []:
                    d = ch.get("delta") or {}
                    now = time.monotonic() - t0
                    if d.get("reasoning_content") or d.get("reasoning"):
                        events.append((now, "reasoning",
                                       d.get("reasoning_content")
                                       or d.get("reasoning")))
                    elif d.get("reasoning_details"):
                        events.append((now, "reasoning", "<details>"))
                    if d.get("content"):
                        events.append((now, "content", d["content"]))
                    if d.get("tool_calls"):
                        events.append((now, "tool_call", ""))
                    if ch.get("finish_reason"):
                        events.append((now, "finish",
                                       str(ch["finish_reason"])))
    except Exception as e:  # noqa: BLE001 — report, don't crash runs
        return events, f"{type(e).__name__}: {e}"
    return events, None


def gaps(events, kinds):
    ts = [t for t, k, _ in events if k in kinds]
    return [b - a for a, b in zip(ts, ts[1:])]


def summarize(run_i, events, err):
    if not events:
        print(f"run {run_i}: no events — {err}")
        return
    total = events[-1][0]
    ttft = next((t for t, k, _ in events
                 if k in ("reasoning", "content", "tool_call")), None)
    first_content = next((t for t, k, _ in events
                          if k == "content"), None)
    n_reason = sum(1 for _, k, _ in events if k == "reasoning")
    n_content = sum(1 for _, k, _ in events if k == "content")
    reason_span = max((t for t, k, _ in events if k == "reasoning"),
                      default=0.0)
    finish = next((v for _, k, v in reversed(events)
                   if k == "finish"), None)
    usage = next((v for _, k, v in reversed(events)
                  if k == "usage"), None)
    gs = gaps(events, {"reasoning", "content", "tool_call"})
    gmax = max(gs) if gs else 0
    gmed = statistics.median(gs) if gs else 0
    p95 = (sorted(gs)[int(len(gs) * 0.95)] if gs else 0)
    # longest silent stretch between ANY consecutive chunks
    print(f"run {run_i}: total={total:.1f}s ttft={ttft or 0:.2f}s "
          f"first_content={first_content}s reasoning_chunks={n_reason} "
          f"reasoning_last_at={reason_span:.1f}s "
          f"content_chunks={n_content} finish={finish} err={err}")
    print(f"   gaps: n={len(gs)} median={gmed*1000:.0f}ms "
          f"p95={p95*1000:.0f}ms max={gmax*1000:.0f}ms")
    if usage:
        u = json.loads(usage)
        det = u.get("completion_tokens_details") or {}
        print(f"   usage: prompt={u.get('prompt_tokens')} "
              f"completion={u.get('completion_tokens')} "
              f"reasoning_toks={det.get('reasoning_tokens')}")
    # print the 5 longest gaps for the stall hunt
    worst = sorted(gs, reverse=True)[:5]
    if worst:
        print(f"   worst gaps: "
              + " ".join(f"{g*1000:.0f}ms" for g in worst))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--url", required=True)
    ap.add_argument("--key", required=True)
    ap.add_argument("--model", required=True)
    ap.add_argument("--runs", type=int, default=3)
    ap.add_argument("--prompt", default="Say hello.")
    ap.add_argument("--max-tokens", type=int, default=8192)
    ap.add_argument("--reasoning", default=None,
                    help="effort level, or 'none' to disable")
    ap.add_argument("--tools", action="store_true",
                    help="attach a dummy tool (mimics agent tool steps)")
    args = ap.parse_args()

    body = {
        "model": args.model,
        "stream": True,
        "stream_options": {"include_usage": True},
        "max_tokens": args.max_tokens,
        "messages": [{"role": "user", "content": args.prompt}],
    }
    if args.reasoning and args.reasoning != "none":
        body["reasoning"] = {"effort": args.reasoning}
    if args.tools:
        body["tools"] = [{
            "type": "function",
            "function": {
                "name": "notebook_op",
                "description": "Append a section to the notebook.",
                "parameters": {"type": "object",
                               "properties": {"text": {"type": "string"}},
                               "required": ["text"]}}}]
        body["tool_choice"] = "auto"

    print(f"model={args.model} runs={args.runs} "
          f"reasoning={args.reasoning} max_tokens={args.max_tokens} "
          f"tools={args.tools}")
    for i in range(1, args.runs + 1):
        events, err = stream_once(args.url, args.key, body)
        summarize(i, events, err)


if __name__ == "__main__":
    sys.exit(main())
