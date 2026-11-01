import asyncio
import signal
import sys
from pathlib import Path

import httpx
import pytest
from starlette.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "common"))

from botmux_container.model_proxy import ApiKeyCache, ModelBackend, ModelProxy, build_app  # noqa: E402


def resp(status=200, payload=None, headers=None):
    """A streamed (not pre-read) response, as a real transport returns."""
    import json
    body = json.dumps(payload if payload is not None else {}).encode()
    return httpx.Response(status, headers={"content-type": "application/json", **(headers or {})},
                          stream=httpx.ByteStream(body))


def backend(kind="anthropic", url="https://llm.example.com/base"):
    return ModelBackend.from_env({"BOTMUX_MODEL_BACKEND_URL": url, "BOTMUX_MODEL_BACKEND_KIND": kind,
                                  "BOTMUX_MODEL_BACKEND_CREDENTIAL": "customer-llm-key"})


def proxy_client(b, upstream, key="real-key", fetches=None):
    async def fetch():
        if fetches is not None:
            fetches.append(1)
        if isinstance(key, Exception):
            raise key
        return key
    keys = ApiKeyCache(fetch)
    return TestClient(build_app(b, keys, transport=httpx.MockTransport(upstream))), keys


def test_request_passes_through_untouched_except_the_credential():
    seen = {}

    def upstream(request):
        seen.update(url=str(request.url), headers=dict(request.headers), body=request.content, method=request.method)
        return resp(200, {"ok": True}, {"x-request-id": "r1"})

    client, _ = proxy_client(backend(), upstream)
    body = b'{"model":"m","messages":[{"role":"user","content":"hi"}],"future_field":{"x":1}}'
    r = client.post("/v1/messages?beta=true", content=body, headers={
        "x-api-key": "botmux-model-proxy", "anthropic-version": "2023-06-01",
        "anthropic-beta": "interleaved-thinking-2025-05-14,some-new-beta-2027-01-01",
        "content-type": "application/json", "x-custom": "kept"})
    assert r.status_code == 200 and r.json() == {"ok": True} and r.headers["x-request-id"] == "r1"
    assert seen["url"] == "https://llm.example.com/base/v1/messages?beta=true"
    assert seen["body"] == body and seen["method"] == "POST"
    h = seen["headers"]
    assert h["x-api-key"] == "real-key"
    assert h["anthropic-beta"] == "interleaved-thinking-2025-05-14,some-new-beta-2027-01-01"
    assert h["anthropic-version"] == "2023-06-01" and h["x-custom"] == "kept"
    assert h["host"] == "llm.example.com"


def test_openai_kinds_use_a_bearer_token_and_drop_the_placeholder():
    seen = {}

    def upstream(request):
        seen.update(headers=dict(request.headers), url=str(request.url))
        return resp()

    client, _ = proxy_client(backend("openai-responses", "https://llm.example.com/v1"), upstream)
    client.post("/responses", json={"model": "m"}, headers={"authorization": "Bearer botmux-model-proxy",
                                                            "openai-beta": "responses=v1"})
    assert seen["headers"]["authorization"] == "Bearer real-key"
    assert seen["headers"]["openai-beta"] == "responses=v1"
    assert seen["url"] == "https://llm.example.com/v1/responses"


def test_streaming_responses_are_relayed_unchanged():
    chunks = [b"event: message_start\ndata: {}\n\n", b"event: content_block_delta\ndata: {\"d\":1}\n\n"]

    def upstream(request):
        return httpx.Response(200, headers={"content-type": "text/event-stream"},
                              stream=httpx.ByteStream(b"".join(chunks)))

    client, _ = proxy_client(backend(), upstream)
    r = client.post("/v1/messages", json={"stream": True})
    assert r.headers["content-type"].startswith("text/event-stream")
    assert r.content == b"".join(chunks)


def test_upstream_errors_pass_through_and_a_rejected_key_is_refetched():
    fetches = []
    client, _ = proxy_client(backend(), lambda req: resp(401, {"error": "bad key"}), fetches=fetches)
    assert client.post("/v1/messages", json={}).status_code == 401
    assert client.post("/v1/messages", json={}).status_code == 401
    assert len(fetches) == 2, "a 401 invalidates the cached key"


def test_key_unavailable_is_a_502_without_calling_the_backend():
    called = []
    client, _ = proxy_client(backend(), lambda req: called.append(1) or resp(), key=RuntimeError("no WAT"))
    r = client.post("/v1/messages", json={})
    assert r.status_code == 502 and not called and "no WAT" not in r.text


def test_key_is_cached_between_requests():
    fetches = []
    client, _ = proxy_client(backend(), lambda req: resp(), fetches=fetches)
    for _ in range(3):
        client.post("/v1/messages", json={})
    assert len(fetches) == 1


def test_backend_config_from_env():
    assert ModelBackend.from_env({}) is None
    b = backend("openai-chat", "https://x/v1/")
    assert b.url == "https://x/v1" and b.auth_header == "authorization" and b.auth_prefix == "Bearer "
    assert b.local_url == "http://127.0.0.1:8765"
    custom = ModelBackend.from_env({"BOTMUX_MODEL_BACKEND_URL": "https://x", "BOTMUX_MODEL_BACKEND_CREDENTIAL": "k",
                                    "BOTMUX_MODEL_BACKEND_AUTH_HEADER": "Api-Key", "BOTMUX_MODEL_BACKEND_AUTH_PREFIX": ""})
    assert custom.kind == "anthropic" and custom.auth_header == "api-key"
    with pytest.raises(ValueError):
        ModelBackend.from_env({"BOTMUX_MODEL_BACKEND_URL": "https://x", "BOTMUX_MODEL_BACKEND_KIND": "gemini",
                               "BOTMUX_MODEL_BACKEND_CREDENTIAL": "k"})
    with pytest.raises(ValueError):
        ModelBackend.from_env({"BOTMUX_MODEL_BACKEND_URL": "https://x"})


def test_proxy_server_listens_on_localhost_and_leaves_signals_alone(unused_port=18799):
    b = ModelBackend.from_env({"BOTMUX_MODEL_BACKEND_URL": "http://127.0.0.1:1", "BOTMUX_MODEL_BACKEND_CREDENTIAL": "k",
                               "BOTMUX_MODEL_PROXY_PORT": str(unused_port)})

    async def main():
        before = signal.getsignal(signal.SIGTERM)
        proxy = ModelProxy(b, lambda: asyncio.sleep(0, result="k"))
        await proxy.start()
        during = signal.getsignal(signal.SIGTERM)
        async with httpx.AsyncClient() as c:
            r = await c.get(f"http://127.0.0.1:{unused_port}/v1/models")
        await proxy.stop()
        return before, during, r.status_code

    before, during, status = asyncio.run(main())
    assert during is before, "the proxy must not take over SIGTERM from the AgentCore app"
    assert status == 502  # backend at port 1 is unreachable: a clean proxy error, not a crash
