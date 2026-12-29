import hashlib
import hmac
import json
import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from omega_client.connectors import (  # noqa: E402
    ConnectorSecurityError,
    ConnectorValidationError,
    create_connector_client,
)


class TestEnterpriseConnectorsSdk(unittest.TestCase):
    def test_catalog_scale_and_flagships(self) -> None:
        client = create_connector_client()
        stats = client.stats()
        self.assertEqual(stats["connectorCount"], 400)
        self.assertEqual(stats["nativeApiConnectorCount"], 171)
        self.assertEqual(stats["mcpRemoteConnectorCount"], 227)
        self.assertEqual(stats["mcpLocalConnectorCount"], 2)
        self.assertEqual(stats["toolCount"], 2235)
        self.assertEqual(len(stats["verticalCounts"]), 8)
        self.assertIsNone(client.catalog.get("amazon-seller"))
        self.assertEqual(client.catalog.get("bannerbear")["adapterKind"], "mcp-remote")
        self.assertEqual(len(client.catalog.get("bannerbear")["tools"]), 0)
        for slug in ("github", "stripe", "slack", "salesforce", "snowflake", "openai", "okta", "vercel"):
            conn = client.catalog.get(slug)
            self.assertIsNotNone(conn)
            self.assertGreaterEqual(len(conn["tools"]), 4)
            self.assertTrue(conn["iconSvg"].startswith("<svg"))

    def test_bm25_idf_routing_and_token_reduction(self) -> None:
        client = create_connector_client()
        queries = [
            ("create pull request in github repo", "github"),
            ("refund stripe invoice payment", "stripe"),
            ("post slack channel message", "slack"),
            ("query snowflake sql warehouse", "snowflake"),
            ("suspend user in okta iam", "okta"),
        ]
        for query, expected_slug in queries:
            res = client.route_tools(query, top_k=5)
            self.assertGreaterEqual(res["tokenReductionPct"], 99.0)
            self.assertLess(res["routingLatencyMs"], 25.0)
            slugs = [m["connector"]["slug"] for m in res["matches"]]
            self.assertIn(expected_slug, slugs)

    def test_vault_isolation_security_and_vmcp(self) -> None:
        client = create_connector_client()
        secret = "sk_live_top_secret_987654321"
        meta = client.vault.store_connection("tenant-a", "stripe", "bearer", {"accessToken": secret})
        self.assertNotIn(secret, json.dumps(meta))
        self.assertIsNone(client.vault.resolve_material("tenant-b", "stripe"))
        self.assertEqual(client.vault.resolve_material("tenant-a", "stripe")["accessToken"], secret)
        self.assertEqual(client.vault.redact_secrets(f"token={secret}"), "token=[REDACTED_SECRET]")

        with self.assertRaises(ConnectorSecurityError):
            client.catalog.execute_tool(
                "github.list_issues",
                {"owner": "future-agi", "repo": "omega"},
                base_url_override="http://169.254.169.254/latest/meta-data",
            )

        with self.assertRaises(ConnectorValidationError):
            client.catalog.execute_tool("github.list_issues", {})

        now = 1764000000
        body = '{"event":"invoice.paid"}'
        wh_secret = "whsec_python_test"
        sig = hmac.new(wh_secret.encode(), f"{now}.{body}".encode(), hashlib.sha256).hexdigest()
        ok, _ = client.vault.verify_webhook_signature(body, wh_secret, f"sha256={sig}", now, now_sec=now + 10)
        self.assertTrue(ok)
        ok_replay, _ = client.vault.verify_webhook_signature(body, wh_secret, f"sha256={sig}", now - 600, now_sec=now)
        self.assertFalse(ok_replay)

        vmcp = client.create_virtual_mcp("tenant-a", mode="router", dry_run=True)
        tools_res = vmcp.handle_json_rpc({"id": 1, "method": "tools/list"})
        self.assertEqual(len(tools_res["result"]["tools"]), 2)

        exec_res = vmcp.handle_json_rpc(
            {
                "id": 2,
                "method": "tools/call",
                "params": {
                    "name": "omega_connectors_execute",
                    "arguments": {"tool": "github.list_issues", "arguments": {"owner": "future-agi", "repo": "omega"}},
                },
            }
        )
        self.assertNotIn("error", exec_res)

        denied = vmcp.handle_json_rpc(
            {
                "id": 3,
                "method": "tools/call",
                "params": {
                    "name": "omega_connectors_execute",
                    "arguments": {"tool": "github.merge_pull_request", "arguments": {"owner": "future-agi", "repo": "omega", "pull_number": 42}},
                },
            }
        )
        self.assertIn("error", denied)

    def test_the_stored_credential_goes_out_under_both_spellings_of_a_tool_name(self) -> None:
        client = create_connector_client()
        client.vault.store_connection("t1", "github", "bearer", {"accessToken": "stored-token-1"})
        sent = []

        def transport(method, url, headers, body):
            sent.append(headers.get("Authorization"))
            return 200, "[]"

        for tenant, name in (("t1", "github__list_issues"), ("t1", "github.list_issues"), ("t2", "github__list_issues")):
            client.execute(tenant, name, {"owner": "o", "repo": "r"}, dry_run=False, transport=transport)
        self.assertEqual(sent, ["Bearer stored-token-1", "Bearer stored-token-1", None])
        self.assertEqual(client.execute("t1", "github__no_such_tool", {})["status"], 404)

    def test_a_request_that_can_only_fail_is_not_sent(self) -> None:
        client = create_connector_client()
        client.vault.store_connection("t1", "zendesk", "bearer", {"accessToken": "stored-token-1"})
        client.vault.store_connection("t1", "linear", "bearer", {"accessToken": "stored-token-1"})
        with mock.patch("omega_client.connectors._OPENER.open") as opened:
            example = client.execute("t1", "zendesk__list_tickets", {}, dry_run=False)
            operation = client.execute("t1", "linear__get_viewer", {}, dry_run=False)
            opened.assert_not_called()
        self.assertEqual((example["ok"], example["status"]), (False, 400))
        self.assertIn("Nothing was sent", example["error"])
        self.assertIn("base_url_override", example["error"])
        self.assertIn("cannot run yet", operation["error"])
        self.assertNotIn("stored-token-1", json.dumps([example, operation]))

        hosts = []

        def transport(method, url, headers, body):
            hosts.append(url.split("/")[2])
            return 200, "{}"

        self.assertTrue(client.execute("t1", "linear__get_viewer", {}, dry_run=False, transport=transport)["ok"])
        own_query = client.execute("t1", "linear__get_viewer", {"query": "{ viewer { id } }"})
        self.assertNotIn("notSendable", own_query["data"])
        for no_query in ("viewer", "vendor:{acme}", "query"):
            dry = client.execute("t1", "linear__get_viewer", {"query": no_query})
            self.assertIn("cannot run yet", dry["data"]["notSendable"], no_query)
        address = {"base_url_override": "https://acme.zendesk.com"}
        self.assertTrue(client.execute("t1", "zendesk__list_tickets", {}, dry_run=False, transport=transport, **address)["ok"])
        self.assertEqual(hosts, ["api.linear.app", "acme.zendesk.com"])
        dry = client.execute("t1", "linear__get_viewer", {})
        self.assertTrue(dry["ok"])
        self.assertIn("cannot run yet", dry["data"]["notSendable"])


if __name__ == "__main__":
    unittest.main()
