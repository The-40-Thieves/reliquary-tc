"""Small in-memory reader contracts, without network or parser work."""

from __future__ import annotations

import asyncio

import httpx
import pytest

from reliquary_tc_docs_ingest.transport import post_bounded_response, read_bounded_response


def test_body_at_the_byte_limit_is_preserved():
    response = httpx.Response(200, content=b"hello")
    assert asyncio.run(read_bounded_response(response, max_bytes=5)) == b"hello"


def test_body_over_byte_limit_is_refused():
    response = httpx.Response(200, content=b"hello")
    with pytest.raises(RuntimeError, match="response exceeds"):
        asyncio.run(read_bounded_response(response, max_bytes=4))


def test_post_deadline_cancels_pending_work(monkeypatch: pytest.MonkeyPatch):
    async def handle(request: httpx.Request) -> httpx.Response:
        await asyncio.sleep(0.05)
        return httpx.Response(200, content=b"hello")

    client = httpx.AsyncClient(transport=httpx.MockTransport(handle))
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kwargs: client)
    with pytest.raises(TimeoutError):
        asyncio.run(
            post_bounded_response(
                "https://example.invalid/import", b"{}", {}, max_bytes=5, timeout=0.001
            )
        )
    assert client.is_closed
