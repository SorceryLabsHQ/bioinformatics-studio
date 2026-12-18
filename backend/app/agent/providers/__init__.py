# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Model providers — pluggable chat-model backends.

The agent loop speaks `ChatProvider.stream()` only; which daemon or
API answers is a provider detail. New providers (z.ai, anthropic,
openai-compatible) implement the same protocol and register here —
the loop, the prompt layers, and the tool surface don't change.
"""

from .base import ChatProvider, ModelInfo, StreamEvent, ToolCall
from .gateway import GatewayProvider
from .ollama import OllamaProvider
from .registry import ModelRegistry
from .vllm import VLLMProvider
from .zai import ZaiProvider

__all__ = [
    "ChatProvider",
    "ModelInfo",
    "StreamEvent",
    "ToolCall",
    "GatewayProvider",
    "OllamaProvider",
    "VLLMProvider",
    "ZaiProvider",
    "ModelRegistry",
]
