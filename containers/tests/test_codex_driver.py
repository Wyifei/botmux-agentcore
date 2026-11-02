import asyncio
import json
import sys
import textwrap
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
FIXTURES = Path(__file__).parent / "fixtures" / "codex"
sys.path.insert(0, str(ROOT / "common"))
sys.path.insert(0, str(ROOT / "codex"))

from botmux_container import TurnRequest  # noqa: E402
from codex_driver import CodexDriver, EventMapper, UsageStore, render_config  # noqa: E402


def replay(name):
    events = []
    mapper = EventMapper(events.append)
    for line in (FIXTURES / name).read_text().splitlines():
        mapper.feed(json.loads(line))
    return mapper, events


def test_shell_turn_maps_to_thread_progress_tool_and_result():
    mapper, events = replay("turn1_shell.jsonl")
    assert events[0] == {"type": "thread", "threadId": "01a19626-9664-7642-8097-fdbca22301aa"}
    tool = next(e for e in events if e["type"] == "tool")
    assert tool["name"] == "shell" and "flamingo" in tool["input"]
    result = next(e for e in events if e["type"] == "tool_result")
    assert result["toolUseId"] == tool["toolUseId"] and result["isError"] is False
    assert mapper.last_message == "Created `e2e.txt` containing `flamingo`."
    assert mapper.totals["input_tokens"] == 22862 and mapper.failed is None


def test_mcp_tool_call_is_named_after_server_and_tool():
    _, events = replay("mcp_tool.jsonl")
    tool = next(e for e in events if e["type"] == "tool")
    assert tool["name"] == "mcp__agentcore__github___echo"
    assert next(e for e in events if e["type"] == "tool_result")["output"] == "echo: hello"


def test_failed_turn_and_interrupted_run():
    mapper, _ = replay("model_not_found.jsonl")
    assert "does not exist" in mapper.failed and mapper.totals is None
    mapper, _ = replay("interrupted.jsonl")
    assert mapper.failed is None and mapper.totals is None  # SIGINT: no terminal event at all


def test_usage_is_the_difference_between_running_totals(tmp_path):
    store = UsageStore(tmp_path / "usage.json")
    turn1 = replay("turn1_shell.jsonl")[0].totals
    turn2 = replay("turn2_resumed.jsonl")[0].totals
    thread = "01a19626-9664-7642-8097-fdbca22301aa"
    assert store.turn_usage(thread, turn1)["input_tokens"] == 22862
    second = store.turn_usage(thread, turn2)
    assert second == {"input_tokens": 34389 - 22862, "cached_input_tokens": 22778 - 11330,
                      "cache_write_input_tokens": 11485 - 11448, "output_tokens": 98 - 91}
    # Totals that went backwards (a new thread) are taken as the turn's own.
    assert store.turn_usage(thread, turn1)["input_tokens"] == 22862


def test_config_is_valid_toml_with_bedrock_mcp_and_instructions():
    text = render_config(model="openai.gpt-6.1-sol", model_region="us-east-1",
                         gateway_url="https://gw.example/mcp", region="ap-northeast-1")
    cfg = tomllib.loads(text)
    assert cfg["model_provider"] == "amazon-bedrock" and cfg["model"] == "openai.gpt-6.1-sol"
    assert cfg["model_providers"]["amazon-bedrock"]["aws"]["region"] == "us-east-1"
    assert "botmux send" in cfg["developer_instructions"]
    assert cfg["otel"]["trace_exporter"] == "none" and cfg["otel"]["exporter"] == "none"
    mcp = cfg["mcp_servers"]["agentcore"]
    assert mcp["args"] == ["https://gw.example/mcp", "--service", "bedrock-agentcore", "--region", "ap-northeast-1"]
    assert mcp["env"]["PYTHONPATH"] == ""
    # AWS credentials reach the SigV4 proxy by name only.
    assert "AWS_CONTAINER_CREDENTIALS_FULL_URI" in mcp["env_vars"] and "AWS_REGION" in mcp["env_vars"]
    assert "AWS_SECRET_ACCESS_KEY" not in mcp["env"]
    assert "mcp_servers" not in tomllib.loads(render_config(model="m", model_region="r", gateway_url="", region="x"))


def test_command_resumes_and_reads_the_prompt_from_stdin(tmp_path):
    d = CodexDriver(tmp_path, codex_bin="codex")
    first = d.command(TurnRequest(turn_id="t", prompt="p", reasoning_effort="max"), tmp_path / "project", "m")
    assert first[:2] == ["codex", "exec"] and first[-1] == "-" and "resume" not in first
    assert "--dangerously-bypass-approvals-and-sandbox" in first and 'model_reasoning_effort="xhigh"' in first
    later = d.command(TurnRequest(turn_id="t", prompt="p", resume_thread_id="th-1"), tmp_path / "project", "m")
    assert later[-3:] == ["resume", "th-1", "-"]


FAKE_CODEX = textwrap.dedent("""\
    #!{python}
    import os, signal, sys, time
    prompt = sys.stdin.read()
    open(os.environ["FAKE_LOG"], "w").write(repr(sys.argv) + "\\n" + prompt + "\\n" + os.environ.get("BOTMUX_TURN_ID", "")
                                          + "\\n" + os.environ.get("PYTHONPATH", "<unset>"))
    for line in open(os.environ["FAKE_SCRIPT"]):
        if line.strip() == "SLEEP":
            signal.signal(signal.SIGINT, lambda *a: sys.exit(130))
            time.sleep(30)
        print(line.rstrip(), flush=True)
""")


def run_fake(tmp_path, monkeypatch, script, *, interrupt_after=None, resume=None):
    fake = tmp_path / "codex"
    fake.write_text(FAKE_CODEX.format(python=sys.executable))
    fake.chmod(0o755)
    monkeypatch.setenv("FAKE_SCRIPT", str(script))
    monkeypatch.setenv("FAKE_LOG", str(tmp_path / "fake.log"))
    monkeypatch.setenv("CODEX_HOME", str(tmp_path / "codex-home"))
    monkeypatch.setenv("BOTMUX_REGISTRY_ID", "")
    driver = CodexDriver(tmp_path / "ws", codex_bin=str(fake))
    events = []

    async def main():
        task = asyncio.create_task(driver.run(TurnRequest(turn_id="turn-1", prompt="do it", resume_thread_id=resume),
                                              events.append))
        if interrupt_after is not None:
            await asyncio.sleep(interrupt_after)
            assert await driver.interrupt("turn-1")
        await task

    asyncio.run(main())
    return driver, events, (tmp_path / "fake.log").read_text().split("\n")


def test_full_turn_through_a_codex_process(tmp_path, monkeypatch):
    driver, events, log = run_fake(tmp_path, monkeypatch, FIXTURES / "turn1_shell.jsonl")
    final = events[-1]
    assert final["type"] == "final" and final["content"] == "Created `e2e.txt` containing `flamingo`."
    assert final["usage"] == {"in": 22862, "out": 91, "cacheReadTokens": 11330, "cacheCreateTokens": 11448,
                              "model": "openai.gpt-6.1-sol"}
    assert "context" not in final["usage"]  # Codex reports no context-window usage
    assert log[1] == "do it" and log[2] == "turn-1" and log[3] == ""
    assert tomllib.loads((tmp_path / "codex-home" / "config.toml").read_text())["model_provider"] == "amazon-bedrock"


def test_failed_turn_through_a_codex_process(tmp_path, monkeypatch):
    _, events, _ = run_fake(tmp_path, monkeypatch, FIXTURES / "model_not_found.jsonl")
    assert events[-1]["type"] == "failure" and events[-1]["code"] == "codex_turn_failed"
    assert "does not exist" in events[-1]["message"]


def test_interrupt_sends_sigint_and_ends_cancelled(tmp_path, monkeypatch):
    script = tmp_path / "script.jsonl"
    lines = (FIXTURES / "interrupted.jsonl").read_text().splitlines()
    script.write_text("\n".join(lines[:2] + ["SLEEP"] + lines[2:]) + "\n")
    _, events, _ = run_fake(tmp_path, monkeypatch, script, interrupt_after=1.0)
    assert events[-1]["type"] == "failure" and events[-1]["status"] == "cancelled"


def test_process_that_dies_without_events_is_a_failure(tmp_path, monkeypatch):
    script = tmp_path / "empty.jsonl"
    script.write_text("")
    _, events, _ = run_fake(tmp_path, monkeypatch, script)
    assert events[-1]["type"] == "failure" and events[-1]["code"] == "codex_exited"


def test_customer_backend_goes_through_the_local_proxy_with_a_placeholder_key(tmp_path, monkeypatch):
    import pytest
    from botmux_container.model_proxy import PLACEHOLDER_KEY, ModelBackend

    b = ModelBackend.from_env({"BOTMUX_MODEL_BACKEND_URL": "https://llm.example.com/v1",
                               "BOTMUX_MODEL_BACKEND_KIND": "openai-responses",
                               "BOTMUX_MODEL_BACKEND_CREDENTIAL": "customer-llm-key"})
    cfg = tomllib.loads(render_config(model="their-model", model_region="us-east-1", gateway_url="", region="r", backend=b))
    assert cfg["model_provider"] == "botmux-backend"
    provider = cfg["model_providers"]["botmux-backend"]
    assert provider["base_url"] == "http://127.0.0.1:8765" and provider["wire_api"] == "responses"
    assert provider["env_key"] == "BOTMUX_MODEL_PROXY_KEY" and "amazon-bedrock" not in cfg["model_providers"]

    monkeypatch.setenv("BOTMUX_MODEL_BACKEND_URL", "https://llm.example.com/v1")
    monkeypatch.setenv("BOTMUX_MODEL_BACKEND_KIND", "openai-responses")
    monkeypatch.setenv("BOTMUX_MODEL_BACKEND_CREDENTIAL", "customer-llm-key")
    env = CodexDriver(tmp_path)._env(TurnRequest(turn_id="t", prompt="p"))
    assert env["BOTMUX_MODEL_PROXY_KEY"] == PLACEHOLDER_KEY

    monkeypatch.setenv("BOTMUX_MODEL_BACKEND_KIND", "anthropic")
    with pytest.raises(ValueError):
        CodexDriver(tmp_path)


def test_unreadable_usage_totals_make_the_turn_usage_unknown(tmp_path, caplog):
    store = UsageStore(tmp_path / "usage.json")
    (tmp_path / "usage.json").write_text("{not json")
    totals = replay("turn2_resumed.jsonl")[0].totals
    assert store.turn_usage("thread-1", totals) is None, "a running total must not pass for one turn's usage"
    assert "unreadable" in caplog.text
    # The file is rewritten, so the next turn is measured again.
    assert store.turn_usage("thread-1", {**totals, "input_tokens": totals["input_tokens"] + 5})["input_tokens"] == 5


def test_codex_exit_message_keeps_stderr_out_of_chat(tmp_path, monkeypatch):
    script = tmp_path / "empty.jsonl"
    script.write_text("not json at all\n")
    _, events, _ = run_fake(tmp_path, monkeypatch, script)
    assert events[-1]["code"] == "codex_exited" and "runtime log" in events[-1]["message"]


def test_model_and_thread_id_must_be_plain_identifiers(tmp_path):
    import pytest
    d = CodexDriver(tmp_path, codex_bin="codex")
    project = tmp_path / "project"
    for ok in ["openai.gpt-6.1-sol", "gpt-6.1-terra", "global.anthropic.claude-sonnet-5-5[1m]"]:
        assert ok in d.command(TurnRequest(turn_id="t", prompt="p"), project, ok)
    for bad in ["--config=x", "-c", "m; rm -rf /", ""]:
        with pytest.raises(ValueError):
            d.command(TurnRequest(turn_id="t", prompt="p"), project, bad)
    with pytest.raises(ValueError):
        d.command(TurnRequest(turn_id="t", prompt="p", resume_thread_id="--last"), project, "m")
