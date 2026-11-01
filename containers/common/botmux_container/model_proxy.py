"""Local proxy to a customer's own model backend (URL + API key).

By default the CLIs call Bedrock with the runtime's IAM role. A deployment can
instead name its own backend (BOTMUX_MODEL_BACKEND_URL). Its API key lives in
AgentCore Identity and is held only by this service process: the CLI talks to
http://127.0.0.1:<port> with a placeholder key, and the proxy swaps in the real
one. Programs the model runs can use the proxy but never see the key.

The proxy is deliberately transparent so CLI upgrades never break on it: the
method, path, query, body and every header (anthropic-beta,
anthropic-version, openai-beta, ...) pass through untouched, and responses,
including SSE streams, are relayed chunk by chunk without decoding. It only
replaces the credential header, and fixes Host and hop-by-hop headers.
"""
from __future__ import annotations

import asyncio
import contextlib
import logging
import os
import time
from dataclasses import dataclass
from typing import Awaitable, Callable, Optional

log = logging.getLogger("botmux_container.model_proxy")

KINDS = ("anthropic", "openai-responses", "openai-chat")
# The credential header each API family expects; overridable per deployment.
DEFAULT_AUTH = {"anthropic": ("x-api-key", ""), "openai-responses": ("authorization", "Bearer "),
                "openai-chat": ("authorization", "Bearer ")}
# Credentials the CLI may send (placeholders) are always dropped.
CREDENTIAL_HEADERS = {"authorization", "x-api-key", "api-key"}
HOP_BY_HOP = {"connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer",
              "transfer-encoding", "upgrade", "host", "content-length"}
PLACEHOLDER_KEY = "botmux-model-proxy"
KEY_CACHE_S = 300


@dataclass(frozen=True)
class ModelBackend:
    url: str                 # e.g. https://llm.example.com (anthropic) or https://llm.example.com/v1 (openai)
    kind: str                # one of KINDS
    credential_provider: str  # AgentCore Identity API key credential provider name
    auth_header: str
    auth_prefix: str
    port: int

    @classmethod
    def from_env(cls, env=os.environ) -> Optional["ModelBackend"]:
        url = (env.get("BOTMUX_MODEL_BACKEND_URL") or "").rstrip("/")
        if not url:
            return None
        kind = env.get("BOTMUX_MODEL_BACKEND_KIND", "anthropic")
        if kind not in KINDS:
            raise ValueError(f"BOTMUX_MODEL_BACKEND_KIND must be one of {KINDS}, not {kind!r}")
        if not url.startswith("https://") and not url.startswith("http://"):
            raise ValueError("BOTMUX_MODEL_BACKEND_URL must be an http(s) URL")
        provider = env.get("BOTMUX_MODEL_BACKEND_CREDENTIAL", "")
        if not provider:
            raise ValueError("BOTMUX_MODEL_BACKEND_CREDENTIAL (Identity API key provider name) is required")
        header, prefix = DEFAULT_AUTH[kind]
        return cls(
            url=url, kind=kind, credential_provider=provider,
            auth_header=env.get("BOTMUX_MODEL_BACKEND_AUTH_HEADER", header).lower(),
            auth_prefix=env.get("BOTMUX_MODEL_BACKEND_AUTH_PREFIX", prefix),
            port=int(env.get("BOTMUX_MODEL_PROXY_PORT", "8765")),
        )

    @property
    def local_url(self) -> str:
        return f"http://127.0.0.1:{self.port}"


class ApiKeyCache:
    """The backend key, fetched from Identity at most every KEY_CACHE_S."""

    def __init__(self, fetch: Callable[[], Awaitable[str]], clock: Callable[[], float] = time.monotonic):
        self._fetch = fetch
        self._clock = clock
        self._value: Optional[str] = None
        self._at = 0.0
        self._lock = asyncio.Lock()

    async def get(self) -> str:
        async with self._lock:
            if self._value is None or self._clock() - self._at > KEY_CACHE_S:
                self._value = await self._fetch()
                self._at = self._clock()
            return self._value

    def invalidate(self) -> None:
        self._value = None


def upstream_headers(incoming: list[tuple[str, str]], backend: ModelBackend, key: str) -> list[tuple[str, str]]:
    out = [(k, v) for k, v in incoming if k.lower() not in HOP_BY_HOP and k.lower() not in CREDENTIAL_HEADERS]
    out.append((backend.auth_header, f"{backend.auth_prefix}{key}"))
    return out


def build_app(backend: ModelBackend, keys: ApiKeyCache, transport=None):
    import httpx
    from starlette.applications import Starlette
    from starlette.background import BackgroundTask
    from starlette.requests import Request
    from starlette.responses import PlainTextResponse, StreamingResponse
    from starlette.routing import Route

    client = httpx.AsyncClient(timeout=httpx.Timeout(connect=30, read=900, write=60, pool=30), transport=transport)

    async def forward(request: Request):
        try:
            key = await keys.get()
        except Exception as e:  # noqa: BLE001 - surfaced to the CLI as a 502
            log.warning("model backend key unavailable: %s", e)
            return PlainTextResponse(f"botmux model proxy: backend key unavailable ({type(e).__name__})", status_code=502)
        target = backend.url + request.url.path + (f"?{request.url.query}" if request.url.query else "")
        body = await request.body()
        upstream = client.build_request(request.method, target, content=body,
                                        headers=upstream_headers(request.headers.items(), backend, key))
        try:
            response = await client.send(upstream, stream=True)
        except httpx.HTTPError as e:
            return PlainTextResponse(f"botmux model proxy: backend unreachable ({type(e).__name__})", status_code=502)
        if response.status_code in (401, 403):
            keys.invalidate()  # a rotated key is picked up on the next request
        headers = [(k, v) for k, v in response.headers.multi_items() if k.lower() not in HOP_BY_HOP]
        # Raw bytes: content-encoding is passed through, so nothing is decoded here.
        return StreamingResponse(response.aiter_raw(), status_code=response.status_code, headers=dict(headers),
                                 background=BackgroundTask(response.aclose))

    methods = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]
    app = Starlette(routes=[Route("/{path:path}", forward, methods=methods)])
    app.state.client = client
    return app


class ModelProxy:
    """Runs the proxy on 127.0.0.1 inside the service's event loop."""

    def __init__(self, backend: ModelBackend, fetch_key: Callable[[], Awaitable[str]]):
        self.backend = backend
        self.keys = ApiKeyCache(fetch_key)
        self._server = None
        self._task: Optional[asyncio.Task] = None

    async def start(self) -> None:
        import uvicorn

        app = build_app(self.backend, self.keys)
        config = uvicorn.Config(app, host="127.0.0.1", port=self.backend.port, log_level="warning",
                                lifespan="off", access_log=False)
        self._server = uvicorn.Server(config)
        # The AgentCore app's own uvicorn owns SIGTERM / SIGINT; this server must not capture them.
        self._server.capture_signals = contextlib.nullcontext
        self._task = asyncio.create_task(self._server.serve())
        while not self._server.started and not self._task.done():
            await asyncio.sleep(0.05)
        log.info("model proxy on %s → %s (%s)", self.backend.local_url, self.backend.url, self.backend.kind)

    async def stop(self) -> None:
        if self._server:
            self._server.should_exit = True
        if self._task:
            await self._task
