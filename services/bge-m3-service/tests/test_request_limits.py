"""Small, model-free request budget contracts."""

from __future__ import annotations

import pytest

from reliquary_tc_bge.request_limits import RequestBodyLimit, rerank_text_error


@pytest.mark.parametrize(
    ("headers", "chunks", "expected_status", "expected_reads"),
    [
        ([(b"content-length", b"3")], [b"abc"], 200, 1),
        ([], [b"ab", b"cd"], 200, 2),
        ([(b"content-length", b"5")], [], 413, 0),
        ([], [b"abc", b"de"], 413, 2),
        ([(b"content-length", b"invalid")], [], 400, 0),
    ],
)
async def test_body_budget(headers, chunks, expected_status, expected_reads):
    read_count = 0
    emitted = []
    downstream = []

    async def receive():
        nonlocal read_count
        chunk = chunks[read_count]
        read_count += 1
        return {"type": "http.request", "body": chunk, "more_body": read_count < len(chunks)}

    async def send(message):
        emitted.append(message)

    async def app(_scope, receive, send):
        downstream.append(await receive())
        await send({"type": "http.response.start", "status": 200, "headers": []})
        await send({"type": "http.response.body", "body": b""})

    middleware = RequestBodyLimit(app, max_bytes=lambda: 4)
    await middleware({"type": "http", "headers": headers}, receive, send)
    assert emitted[0]["status"] == expected_status
    assert read_count == expected_reads
    assert downstream == (
        [{"type": "http.request", "body": b"".join(chunks), "more_body": False}]
        if expected_status == 200
        else []
    )


@pytest.mark.parametrize(
    ("query", "documents", "expected"),
    [
        ("ab", ["cd", "ef"], None),
        ("abcde", ["a"], "query text too long"),
        ("a", ["abcde"], "document text too long"),
        ("abc", ["def", "gh"], "rerank text budget exceeded"),
    ],
)
def test_rerank_budget(query, documents, expected):
    assert rerank_text_error(query, documents, max_text_chars=4, max_total_chars=8) == expected
