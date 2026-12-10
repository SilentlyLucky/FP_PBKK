#!/usr/bin/env python3
"""Local-only tokenizer worker. Reads one bounded request from stdin; emits metadata only."""

from __future__ import annotations

import hashlib
import json
import pathlib
import re
import sys

MAX_INPUT_BYTES = 2 * 1024 * 1024
MAX_TOKENIZER_FILE_BYTES = 32 * 1024 * 1024
MAX_TOKENS = 1_000_000


def write_result(value: dict[str, object]) -> None:
    sys.stdout.write(json.dumps(value, separators=(",", ":"), ensure_ascii=True))
    sys.stdout.write("\n")


def failed(reason: str) -> None:
    write_result({"status": "unavailable", "reasonCode": reason})


def safe_model_id(value: object) -> str:
    if not isinstance(value, str) or not value or len(value) > 180:
        return "unknown"
    if value.startswith(("/", "\\")) or re.match(r"^[A-Za-z]:[\\/]", value):
        return "unknown"
    if not re.fullmatch(r"[A-Za-z0-9._-]+/[A-Za-z0-9._-]+", value):
        return "unknown"
    return value


def infer_model_id(model_path: pathlib.Path, tokenizer: object) -> str:
    init_kwargs = getattr(tokenizer, "init_kwargs", {})
    if isinstance(init_kwargs, dict):
        configured = safe_model_id(init_kwargs.get("name_or_path"))
        if configured != "unknown":
            return configured
    for parent in (model_path, *model_path.parents):
        if parent.name.startswith("models--"):
            parts = parent.name[len("models--") :].split("--", 1)
            if len(parts) == 2:
                return safe_model_id(parts[0] + "/" + parts[1])
    return "unknown"


def infer_revision(model_path: pathlib.Path, tokenizer: object) -> str:
    init_kwargs = getattr(tokenizer, "init_kwargs", {})
    if isinstance(init_kwargs, dict):
        revision = init_kwargs.get("_commit_hash")
        if isinstance(revision, str) and re.fullmatch(r"[0-9a-fA-F]{40,64}", revision):
            return revision.lower()
    for parent in (model_path, *model_path.parents):
        if parent.name == "snapshots" and parent.parent.name.startswith("models--"):
            candidate = model_path
            while candidate.parent != parent and candidate.parent != candidate:
                candidate = candidate.parent
            revision = candidate.name if candidate.parent == parent else ""
            if re.fullmatch(r"[0-9a-fA-F]{40,64}", revision):
                return revision.lower()
    return "unknown"


def main() -> None:
    raw = sys.stdin.buffer.read(MAX_INPUT_BYTES + 1)
    if len(raw) > MAX_INPUT_BYTES:
        failed("TOKENIZER_INPUT_TOO_LARGE")
        return
    try:
        request = json.loads(raw)
    except Exception:
        failed("TOKENIZER_INPUT_INVALID")
        return
    if not isinstance(request, dict):
        failed("TOKENIZER_INPUT_INVALID")
        return
    model_path_value = request.get("tokenizerPath")
    if not isinstance(model_path_value, str) or len(model_path_value) > 2048:
        failed("TOKENIZER_PATH_INVALID")
        return
    model_path = pathlib.Path(model_path_value)
    if not model_path.is_absolute() or not model_path.is_dir():
        failed("TOKENIZER_PATH_INVALID")
        return
    tokenizer_json = model_path / "tokenizer.json"
    try:
        if tokenizer_json.stat().st_size > MAX_TOKENIZER_FILE_BYTES:
            failed("TOKENIZER_ASSET_TOO_LARGE")
            return
        tokenizer_digest = hashlib.sha256(tokenizer_json.read_bytes()).hexdigest()
    except Exception:
        failed("TOKENIZER_ASSET_MISSING")
        return

    try:
        from transformers import AutoTokenizer, __version__ as transformers_version
        import tokenizers

        tokenizer = AutoTokenizer.from_pretrained(
            str(model_path), local_files_only=True, trust_remote_code=False, use_fast=True
        )
    except Exception:
        failed("TOKENIZER_BACKEND_UNAVAILABLE")
        return
    if not getattr(tokenizer, "is_fast", False):
        failed("TOKENIZER_FAST_BACKEND_UNAVAILABLE")
        return

    chat_template = getattr(tokenizer, "chat_template", None)
    if isinstance(chat_template, dict):
        chat_template = chat_template.get("default")
    if not isinstance(chat_template, str) or not chat_template:
        failed("TOKENIZER_CHAT_TEMPLATE_MISSING")
        return
    template_digest = hashlib.sha256(chat_template.encode("utf-8")).hexdigest()

    model_id = infer_model_id(model_path, tokenizer)
    configured_model_id = request.get("tokenizerId")
    if isinstance(configured_model_id, str) and configured_model_id:
        if model_id != "unknown" and model_id != configured_model_id:
            failed("TOKENIZER_MODEL_MISMATCH")
            return
        if model_id == "unknown" and request.get("requireAttestation") is True:
            failed("TOKENIZER_MODEL_ID_UNVERIFIED")
            return
        model_id = configured_model_id if model_id == "unknown" else model_id
    revision = infer_revision(model_path, tokenizer)

    messages = request.get("messages")
    if not isinstance(messages, list) or not messages:
        failed("TOKENIZER_MESSAGES_INVALID")
        return
    tools = request.get("tools")
    if tools is not None and not isinstance(tools, list):
        failed("TOKENIZER_TOOLS_INVALID")
        return

    try:
        template_arguments: dict[str, object] = {
            "add_generation_prompt": True,
            "tokenize": True,
        }
        if request.get("think") is False:
            template_arguments["enable_thinking"] = False
        if tools:
            template_arguments["tools"] = tools
        token_ids = tokenizer.apply_chat_template(messages, **template_arguments)
        encoded_ids = getattr(token_ids, "input_ids", None)
        if encoded_ids is not None:
            token_ids = encoded_ids
        if hasattr(token_ids, "tolist"):
            token_ids = token_ids.tolist()
        if (
            isinstance(token_ids, list)
            and token_ids
            and isinstance(token_ids[0], list)
        ):
            if len(token_ids) != 1:
                failed("TOKENIZER_BATCH_INVALID")
                return
            token_ids = token_ids[0]
        if not isinstance(token_ids, list) or len(token_ids) > MAX_TOKENS:
            failed("TOKENIZER_COUNT_INVALID")
            return
        schema_count: int | None = None
        response_format = request.get("response_format")
        if response_format is not None:
            schema_text = json.dumps(
                response_format,
                ensure_ascii=False,
                sort_keys=True,
                separators=(",", ":"),
            )
            schema_count = len(tokenizer.encode(schema_text, add_special_tokens=False))
        write_result(
            {
                "status": "counted",
                "renderedPromptTokens": len(token_ids),
                "requestSchemaTokens": schema_count,
                "tokenizerId": model_id,
                "revision": revision,
                "tokenizerSha256": tokenizer_digest,
                "templateSha256": template_digest,
                "backendVersion": f"transformers/{transformers_version};tokenizers/{tokenizers.__version__}",
            }
        )
    except Exception:
        failed("TOKENIZER_TEMPLATE_FAILED")


if __name__ == "__main__":
    try:
        main()
    except Exception:
        failed("TOKENIZER_BACKEND_FAILED")
