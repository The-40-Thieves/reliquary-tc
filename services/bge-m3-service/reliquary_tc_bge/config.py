"""Runtime configuration, resolved once from the environment (no secrets in code)."""

from __future__ import annotations

import os
import re
from dataclasses import dataclass
from pathlib import Path

DEFAULT_MODEL_ID = "BAAI/bge-m3"
DEFAULT_MODEL_REVISION = "5617a9f61b028005a4858fdac845db406aefb181"
DEFAULT_RERANKER_ID = "BAAI/bge-reranker-v2-m3"
DEFAULT_RERANKER_REVISION = "953dc6f6f85a1b2dbfca4c34a2796e7dde08d41e"


def validate_model_revision(model_id: str, revision: str, setting: str) -> str:
    if Path(model_id).is_dir():
        return revision
    if re.fullmatch(r"[0-9a-f]{40}", revision):
        return revision
    if revision and os.environ.get("BGE_ALLOW_MUTABLE_REVISIONS") == "1":
        return revision
    raise ValueError(f"{setting} must be a full 40-hex model commit for a remote model")


def _model_revision(model_id: str, default_id: str, default_revision: str, setting: str) -> str:
    if Path(model_id).is_dir():
        fallback = "local"
    elif model_id == default_id:
        fallback = default_revision
    else:
        fallback = "main" if os.environ.get("BGE_ALLOW_MUTABLE_REVISIONS") == "1" else ""
    return validate_model_revision(model_id, os.environ.get(setting, fallback), setting)


@dataclass(frozen=True)
class Settings:
    model_id: str
    model_revision: str
    host: str
    port: int
    auth_token: str
    device: str
    use_fp16: bool
    max_length: int
    max_concurrent: int
    max_request_items: int
    max_text_chars: int
    reranker_model_id: str
    reranker_revision: str
    reranker_max_length: int
    max_rerank_documents: int
    max_request_body_bytes: int = 16 * 1024 * 1024
    max_rerank_chars: int = 2_000_000


def _env_int(name: str, default: int) -> int:
    raw = os.environ.get(name)
    return int(raw) if raw else default


def _positive_env_int(name: str, default: int) -> int:
    value = _env_int(name, default)
    if value <= 0:
        raise ValueError(f"{name} must be positive")
    return value


def load_settings() -> Settings:
    model_id = os.environ.get("BGE_MODEL_ID", DEFAULT_MODEL_ID)
    reranker_id = os.environ.get("BGE_RERANKER_MODEL_ID", DEFAULT_RERANKER_ID)
    return Settings(
        model_id=model_id,
        model_revision=_model_revision(
            model_id, DEFAULT_MODEL_ID, DEFAULT_MODEL_REVISION, "BGE_MODEL_REVISION"
        ),
        host=os.environ.get("BGE_HOST", "127.0.0.1"),
        port=_env_int("BGE_PORT", 8002),
        auth_token=os.environ.get("BGE_AUTH_TOKEN", ""),
        device=os.environ.get("BGE_DEVICE", "auto"),
        use_fp16=os.environ.get("BGE_FP16", "1") == "1",
        max_length=_env_int("BGE_MAX_LENGTH", 8192),
        max_concurrent=_env_int("BGE_MAX_CONCURRENT", 32),
        max_request_items=_env_int("BGE_MAX_REQUEST_ITEMS", 256),
        max_text_chars=_env_int("BGE_MAX_TEXT_CHARS", 100000),
        reranker_model_id=reranker_id,
        reranker_revision=_model_revision(
            reranker_id, DEFAULT_RERANKER_ID, DEFAULT_RERANKER_REVISION, "BGE_RERANKER_REVISION"
        ),
        reranker_max_length=_env_int("BGE_RERANKER_MAX_LENGTH", 512),
        max_rerank_documents=_env_int("BGE_MAX_RERANK_DOCUMENTS", 512),
        max_request_body_bytes=_positive_env_int("BGE_MAX_REQUEST_BODY_BYTES", 16 * 1024 * 1024),
        max_rerank_chars=_positive_env_int("BGE_MAX_RERANK_CHARS", 2_000_000),
    )
