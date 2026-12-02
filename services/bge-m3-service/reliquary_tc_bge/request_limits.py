"""Bound request bodies before parsing and rerank text before model work."""

from __future__ import annotations

from collections.abc import Callable

from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Receive, Scope, Send


class RequestBodyLimit:
    def __init__(self, app: ASGIApp, max_bytes: Callable[[], int]):
        self.app = app
        self.max_bytes = max_bytes

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        limit = self.max_bytes()
        lengths = [value for name, value in scope["headers"] if name == b"content-length"]
        if lengths:
            try:
                if len(lengths) != 1 or not lengths[0].isdigit():
                    raise ValueError
                declared = int(lengths[0])
            except ValueError:
                await JSONResponse({"detail": "invalid content length"}, 400)(scope, receive, send)
                return
            if declared > limit:
                await self._refuse(scope, receive, send)
                return

        # Buffer at most the configured byte budget before handing any body to FastAPI.
        # This also counts bodies that have no declared length.
        body = bytearray()
        while True:
            message = await receive()
            if message["type"] == "http.disconnect":
                return
            chunk = message.get("body", b"")
            if len(chunk) > limit - len(body):
                await self._refuse(scope, receive, send)
                return
            body.extend(chunk)
            if not message.get("more_body", False):
                break

        payload = bytes(body)
        del body

        async def bounded_receive():
            nonlocal payload
            if payload is not None:
                message = {"type": "http.request", "body": payload, "more_body": False}
                payload = None
                return message
            return await receive()

        await self.app(scope, bounded_receive, send)

    @staticmethod
    async def _refuse(scope: Scope, receive: Receive, send: Send) -> None:
        await JSONResponse({"detail": "request body too large"}, 413)(scope, receive, send)


def rerank_text_error(
    query: str, documents: list[str], *, max_text_chars: int, max_total_chars: int
) -> str | None:
    if len(query) > max_text_chars:
        return "query text too long"
    # The cross-encoder pairs the query with every document.
    total = len(query) * len(documents)
    for document in documents:
        if len(document) > max_text_chars:
            return "document text too long"
        total += len(document)
    if total > max_total_chars:
        return "rerank text budget exceeded"
    return None
