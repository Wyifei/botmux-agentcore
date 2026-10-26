import asyncio
import importlib.machinery
import importlib.util
from pathlib import Path
from types import SimpleNamespace

SCRIPT = Path(__file__).resolve().parents[1] / "common" / "bin" / "mcp-proxy-lenient"


def load():
    loader = importlib.machinery.SourceFileLoader("mcp_proxy_lenient", str(SCRIPT))
    module = importlib.util.module_from_spec(importlib.util.spec_from_loader(loader.name, loader))
    loader.exec_module(module)
    return module


class FakeSession:
    def __init__(self):
        self._tool_output_schemas = {}

    async def list_tools(self):
        tool = SimpleNamespace(name="github___list_branches", outputSchema={"type": "object"})
        self._tool_output_schemas[tool.name] = tool.outputSchema
        return SimpleNamespace(tools=[tool])


def test_listed_tools_lose_their_output_schema_and_validation():
    load().drop_output_schemas(FakeSession)
    session = FakeSession()
    result = asyncio.run(session.list_tools())
    assert result.tools[0].outputSchema is None
    assert session._tool_output_schemas == {"github___list_branches": None}
