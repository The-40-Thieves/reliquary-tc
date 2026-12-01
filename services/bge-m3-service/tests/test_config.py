"""load_settings: defaults + environment overrides (no model deps)."""

from __future__ import annotations

import importlib
import re

import pytest


def _reload_config():
    import reliquary_tc_bge.config as cfg

    return importlib.reload(cfg)


def test_defaults(monkeypatch):
    for k in list(__import__("os").environ):
        if k.startswith("BGE_"):
            monkeypatch.delenv(k, raising=False)
    cfg = _reload_config()
    s = cfg.load_settings()
    assert s.model_id == "BAAI/bge-m3"
    assert re.fullmatch(r"[0-9a-f]{40}", s.model_revision)
    assert s.host == "127.0.0.1"
    assert s.port == 8002
    assert s.auth_token == ""
    assert s.device == "auto"
    assert s.max_request_items == 256
    assert s.reranker_model_id == "BAAI/bge-reranker-v2-m3"
    assert re.fullmatch(r"[0-9a-f]{40}", s.reranker_revision)
    assert s.reranker_max_length == 512
    assert s.max_rerank_documents == 512
    assert s.max_request_body_bytes == 16 * 1024 * 1024
    assert s.max_rerank_chars == 2_000_000


def test_env_overrides(monkeypatch):
    monkeypatch.setenv("BGE_MODEL_ID", "BAAI/other")
    monkeypatch.setenv("BGE_MODEL_REVISION", "a" * 40)
    monkeypatch.setenv("BGE_PORT", "9100")
    monkeypatch.setenv("BGE_AUTH_TOKEN", "secret")
    monkeypatch.setenv("BGE_FP16", "0")
    monkeypatch.setenv("BGE_RERANKER_REVISION", "b" * 40)
    monkeypatch.setenv("BGE_MAX_RERANK_DOCUMENTS", "16")
    monkeypatch.setenv("BGE_MAX_REQUEST_BODY_BYTES", "2048")
    monkeypatch.setenv("BGE_MAX_RERANK_CHARS", "512")
    cfg = _reload_config()
    s = cfg.load_settings()
    assert s.model_id == "BAAI/other"
    assert s.port == 9100
    assert s.auth_token == "secret"
    assert s.use_fp16 is False
    assert s.reranker_revision == "b" * 40
    assert s.max_rerank_documents == 16
    assert s.max_request_body_bytes == 2048
    assert s.max_rerank_chars == 512


@pytest.mark.parametrize("setting", ["BGE_MODEL_REVISION", "BGE_RERANKER_REVISION"])
def test_mutable_revision_needs_explicit_development_opt_in(monkeypatch, setting):
    monkeypatch.delenv("BGE_ALLOW_MUTABLE_REVISIONS", raising=False)
    monkeypatch.setenv(setting, "main")
    cfg = _reload_config()
    with pytest.raises(ValueError, match=setting):
        cfg.load_settings()
    monkeypatch.setenv("BGE_ALLOW_MUTABLE_REVISIONS", "1")
    cfg.load_settings()


def test_local_model_directory_needs_no_remote_pin(monkeypatch, tmp_path):
    monkeypatch.setenv("BGE_MODEL_ID", str(tmp_path))
    monkeypatch.delenv("BGE_MODEL_REVISION", raising=False)
    cfg = _reload_config()
    settings = cfg.load_settings()
    assert settings.model_id == str(tmp_path)
    assert settings.model_revision == "local"


@pytest.mark.parametrize(
    ("model_setting", "revision_setting"),
    [
        ("BGE_MODEL_ID", "BGE_MODEL_REVISION"),
        ("BGE_RERANKER_MODEL_ID", "BGE_RERANKER_REVISION"),
    ],
)
def test_custom_remote_model_needs_its_own_revision(monkeypatch, model_setting, revision_setting):
    monkeypatch.setenv(model_setting, "example/model")
    monkeypatch.delenv(revision_setting, raising=False)
    monkeypatch.delenv("BGE_ALLOW_MUTABLE_REVISIONS", raising=False)
    with pytest.raises(ValueError, match=revision_setting):
        _reload_config().load_settings()


@pytest.mark.parametrize("key", ["BGE_MAX_REQUEST_BODY_BYTES", "BGE_MAX_RERANK_CHARS"])
def test_budget_must_be_positive(monkeypatch, key):
    monkeypatch.setenv(key, "0")
    with pytest.raises(ValueError, match="must be positive"):
        _reload_config().load_settings()
