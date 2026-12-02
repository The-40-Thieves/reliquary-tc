"""HTTP for setup probes and live rendering: a redirect is never followed.

urllib copies every request header, Authorization included, onto a redirected request, even when
the redirect points at another host or downgrades to plain http. Here a 3xx surfaces as an
``HTTPError`` instead, so a bearer key stays with the endpoint it was configured for.
"""

from __future__ import annotations

import asyncio
import urllib.request
from typing import Any

import httpx


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(
        self, req: Any, fp: Any, code: int, msg: str, headers: Any, newurl: str
    ) -> None:
        return None


_OPENER = urllib.request.build_opener(_NoRedirect)


def open_no_redirect(req: urllib.request.Request, timeout: float) -> Any:
    """``urlopen`` with redirects refused: a 3xx raises ``HTTPError`` carrying its Location."""
    return _OPENER.open(req, timeout=timeout)


async def read_bounded_response(
    response: httpx.Response, *, max_bytes: int
) -> bytes:
    """Read a bounded, uncompressed response before JSON parsing."""
    declared = response.headers.get("Content-Length")
    if declared is not None and int(declared) > max_bytes:
        raise RuntimeError("import response exceeds byte limit")
    if response.headers.get("Content-Encoding", "identity").lower() != "identity":
        raise RuntimeError("import response uses unsupported content encoding")
    body = bytearray()
    async for chunk in response.aiter_bytes():
        if len(chunk) > max_bytes - len(body):
            raise RuntimeError("import response exceeds byte limit")
        body.extend(chunk)
    return bytes(body)


async def post_bounded_response(
    url: str, payload: bytes, headers: dict[str, str], *, max_bytes: int, timeout: float
) -> bytes:
    """One non-redirecting POST with a deadline encompassing headers and body."""
    async with (
        asyncio.timeout(timeout),
        httpx.AsyncClient(follow_redirects=False, timeout=timeout) as client,
        client.stream(
            "POST", url, content=payload, headers={**headers, "Accept-Encoding": "identity"}
        ) as response,
    ):
        response.raise_for_status()
        return await read_bounded_response(response, max_bytes=max_bytes)
