"""Offline Harbor MCP mapping contracts; Harbor itself is not required."""
import importlib.util
import json
import unittest
from pathlib import Path
from types import SimpleNamespace


def server(name="tools", transport="stdio", command=None, args=None, url=None):
    """Stand in for Harbor 0.24.0's validated MCPServerConfig fields."""
    return SimpleNamespace(
        name=name, transport=transport, command=command,
        args=[] if args is None else args, url=url,
    )


class HarborMcpTests(unittest.TestCase):
    def setUp(self):
        # Load per test so the tests-only revision reports every missing contract.
        spec = importlib.util.spec_from_file_location(
            "omega_mcp", Path(__file__).with_name("omega_mcp.py")
        )
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        self.convert = module.harbor_mcp_to_omega

    def test_stdio_mapping(self):
        config = server(command="node", args=["server.mjs", "--read-only"])
        self.assertEqual(self.convert([config]), [{
            "name": "tools", "command": "node",
            "args": ["server.mjs", "--read-only"],
            "trusted": False, "enabled": True,
        }])

    def test_sse_transport_is_rejected(self):
        config = server(name="events", transport="sse", url="https://example.test/sse")
        with self.assertRaisesRegex(
            ValueError, "^legacy SSE MCP transport is not supported by Omega's connector$"
        ):
            self.convert([config])

    def test_streamable_http_mapping(self):
        config = server(
            name="remote", transport="streamable-http", url="https://example.test/mcp"
        )
        self.assertEqual(self.convert([config]), [{
            "name": "remote", "url": "https://example.test/mcp",
            "trusted": False, "enabled": True,
        }])

    def test_empty_list_returns_none(self):
        self.assertIsNone(self.convert([]))

    def test_none_returns_none(self):
        self.assertIsNone(self.convert(None))

    def test_unknown_transport_raises(self):
        config = server(transport="websocket", url="https://example.test/mcp")
        with self.assertRaisesRegex(ValueError, "transport"):
            self.convert([config])

    def test_json_round_trip(self):
        configs = [
            server(name="local", command="node", args=["server.mjs", "café"]),
            server(name="remote", transport="streamable-http", url="https://example.test/mcp"),
        ]
        converted = self.convert(configs)
        self.assertEqual(json.loads(json.dumps(converted)), converted)
        self.assertEqual([item["name"] for item in converted], ["local", "remote"])


if __name__ == "__main__":
    unittest.main()
