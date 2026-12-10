"""Offline Harbor MCP mapping contracts; Harbor itself is not required."""
import importlib.util
import json
import unittest
from pathlib import Path
from types import SimpleNamespace


def server(name="tools", transport="stdio", command=None, args=None, url=None, headers=None, env=None):
    """Stand in for Harbor 0.24.0's validated MCPServerConfig fields."""
    fields = dict(
        name=name, transport=transport, command=command,
        args=[] if args is None else args, url=url,
    )
    if headers is not None:
        fields["headers"] = headers
    if env is not None:
        fields["env"] = env
    return SimpleNamespace(**fields)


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

    def test_sse_mapping(self):
        config = server(name="events", transport="sse", url="https://example.test/sse")
        self.assertEqual(self.convert([config]), [{
            "name": "events", "url": "https://example.test/sse", "transport": "sse",
            "trusted": False, "enabled": True,
        }])

    def test_optional_headers_and_env_forwarding(self):
        sse = server(
            name="events", transport="sse", url="https://example.test/sse",
            headers={"X-Tenant": "claims"},
        )
        http = server(
            name="remote", transport="streamable-http", url="https://example.test/mcp",
            headers={"X-Region": "us"},
        )
        stdio = server(
            name="local", transport="stdio", command="node", args=["srv.mjs"],
            env={"MODE": "readonly"},
        )
        empty_extras = server(
            name="clean", transport="sse", url="https://example.test/clean",
            headers={},
        )
        self.assertEqual(self.convert([sse, http, stdio, empty_extras]), [
            {"name": "events", "url": "https://example.test/sse", "transport": "sse",
             "headers": {"X-Tenant": "claims"}, "trusted": False, "enabled": True},
            {"name": "remote", "url": "https://example.test/mcp",
             "headers": {"X-Region": "us"}, "trusted": False, "enabled": True},
            {"name": "local", "command": "node", "args": ["srv.mjs"],
             "env": {"MODE": "readonly"}, "trusted": False, "enabled": True},
            {"name": "clean", "url": "https://example.test/clean", "transport": "sse",
             "trusted": False, "enabled": True},
        ])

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
            server(name="events", transport="sse", url="https://example.test/sse"),
            server(name="remote", transport="streamable-http", url="https://example.test/mcp"),
        ]
        converted = self.convert(configs)
        self.assertEqual(json.loads(json.dumps(converted)), converted)
        self.assertEqual([item["name"] for item in converted], ["local", "events", "remote"])


if __name__ == "__main__":
    unittest.main()
