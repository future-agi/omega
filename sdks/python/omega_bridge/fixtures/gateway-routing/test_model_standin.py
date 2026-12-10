"""Cloud-only stdlib tests of the synthetic model boundary, not SDK acceptance."""
import http.client
import importlib.util
import json
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("gateway_standin", HERE / "model_standin.py")
standin = importlib.util.module_from_spec(spec)
spec.loader.exec_module(standin)


class ModelBoundaryTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.audit = Path(self.temp.name) / "audit.jsonl"
        self.server = standin.make_server(HERE.parent / "claude-agent-sdk-python/model_standin.py", self.audit)
        self.worker = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.worker.start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.worker.join(timeout=5)
        self.assertFalse(self.worker.is_alive())
        self.temp.cleanup()

    def request(self, route, payload, key=True, method="POST"):
        connection = http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=5)
        headers = {"Content-Type": "application/json"}
        if key:
            headers.update({"x-api-key": standin.DUMMY_KEY, "Authorization": "Bearer " + standin.DUMMY_KEY})
        try:
            connection.request(method, route, json.dumps(payload), headers)
            response = connection.getresponse()
            return response.status, response.read().decode()
        finally:
            connection.close()

    def test_messages_preserve_system_boundary_and_history_marker(self):
        status, raw = self.request("/v1/messages?beta=true", {
            "model": "claude-opus-5-5", "messages": [
                {"role": "user", "content": "[fixture:first=gateway] hello"},
                {"role": "system", "content": "Synthetic instruction, not user history"}]})
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(json.loads(raw)["content"][0]["text"]),
                         {"first_marker": "gateway", "user_turns": 1})
        self.assertEqual(json.loads(self.audit.read_text()),
                         {"route": "messages", "method": "post", "status": "ok", "seq": 1,
                          "pathClass": "/v1/messages", "methodName": "POST"})

    def test_messages_reject_invalid_system_placement(self):
        status, _ = self.request("/v1/messages", {"model": "claude-opus-5-5", "messages": [
            {"role": "system", "content": "wrong placement"}, {"role": "user", "content": "hello"}]})
        self.assertEqual(status, 400)

    def test_chat_completion_and_closed_audit(self):
        status, raw = self.request("/v1/chat/completions", {"model": "gateway-fixture", "messages": [
            {"role": "user", "content": "Private synthetic text must not enter the audit"}]})
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(raw)["choices"][0]["message"]["content"], "gateway-ok")
        self.assertEqual(json.loads(self.audit.read_text()), {
            "route": "chat", "method": "post", "status": "ok", "seq": 1,
            "pathClass": "/v1/chat/completions", "methodName": "POST"})

    def test_chat_stream_is_valid_sse(self):
        status, raw = self.request("/v1/chat/completions", {"model": "gateway-fixture", "stream": True,
            "stream_options": {"include_usage": True}, "messages": [{"role": "user", "content": "hello"}]})
        self.assertEqual(status, 200)
        rows = [line[6:] for line in raw.splitlines() if line.startswith("data: ")]
        self.assertEqual(rows.pop(), "[DONE]")
        chunks = [json.loads(row) for row in rows]
        self.assertEqual(chunks[0]["choices"][0]["delta"]["content"], "gateway-ok")
        self.assertEqual(chunks[-1]["usage"]["total_tokens"], 2)

    def test_wrong_key_and_unknown_route_are_refused(self):
        self.assertEqual(self.request("/v1/messages", {}, key=False)[0], 401)
        self.assertEqual(self.request("/other", {})[0], 404)
        self.assertEqual([json.loads(row) for row in self.audit.read_text().splitlines()], [
            {"route": "messages", "method": "post", "status": "refused", "seq": 1,
             "pathClass": "/v1/messages", "methodName": "POST"},
            {"route": "unknown", "method": "post", "status": "refused", "seq": 2,
             "pathClass": "other", "methodName": "POST"}])

    def test_detail_records_user_agent_and_only_unclassified_query_free_paths(self):
        for method, route in (("HEAD", "/probe-path?private=query-marker"), ("POST", "/v1/messages")):
            connection = http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=5)
            try:
                connection.request(method, route, headers={"User-Agent": "fixture-agent/1\x07", "x-api-key": "wrong"})
                connection.getresponse().read()
            finally:
                connection.close()
        detail = self.audit.with_name(self.audit.stem + "-detail.jsonl")
        self.assertEqual([json.loads(line) for line in detail.read_text().splitlines()], [
            {"seq": 1, "userAgent": "fixture-agent/1", "rawPath": "/probe-path"},
            {"seq": 2, "userAgent": "fixture-agent/1"}])
        self.assertNotIn("query-marker", detail.read_text() + self.audit.read_text())
        self.assertNotIn("wrong", detail.read_text())

    def test_audit_path_classes_never_record_ids_queries_or_unknown_paths(self):
        cases = [
            ("/v1/messages?private=query-marker", "messages", "/v1/messages"),
            ("/v1/messages/count_tokens?private=query-marker", "unknown", "/v1/messages/count_tokens"),
            ("/v1/models?private=query-marker", "unknown", "/v1/models"),
            ("/v1/models/private-model-id?private=query-marker", "unknown", "/v1/models/{id}"),
            ("/v1/models/private%2Fmodel?private=query-marker", "unknown", "/v1/models/{id}"),
            ("/v1/models/", "unknown", "other"),
            ("/v1/models/private-model-id/details", "unknown", "other"),
            ("/v1/chat/completions?private=query-marker", "chat", "/v1/chat/completions"),
            ("/private-path?private=query-marker", "unknown", "other"),
        ]
        for path, _, _ in cases:
            self.request(path, {"private": "body-marker"}, key=False)
        self.assertEqual([json.loads(line) for line in self.audit.read_text().splitlines()], [
            {"route": route, "method": "post", "status": "refused", "seq": seq,
             "pathClass": path_class, "methodName": "POST"}
            for seq, (_, route, path_class) in enumerate(cases, 1)])

    def test_audit_method_names_are_allow_listed_and_ordered(self):
        methods = ("GET", "POST", "HEAD", "PUT", "PATCH", "DELETE", "OPTIONS", "TRACE", "PRIVATE")
        for method in methods:
            self.request("/v1/models/private-model-id", {}, method=method)
        self.assertEqual([json.loads(line) for line in self.audit.read_text().splitlines()], [
            {"route": "unknown", "method": "post" if method == "POST" else "other",
             "status": "refused", "seq": seq, "pathClass": "/v1/models/{id}",
             "methodName": method if method in methods[:7] else "other"}
            for seq, method in enumerate(methods, 1)])

    def test_audit_sequence_tracks_request_order_not_response_order(self):
        entered, release = threading.Event(), threading.Event()
        handler = self.server.RequestHandlerClass
        original = handler.do_POST
        results = []

        def delayed(instance):
            if instance.path == "/slow":
                entered.set()
                release.wait(timeout=5)
            original(instance)

        with patch.object(handler, "do_POST", delayed):
            slow = threading.Thread(target=lambda: results.append(self.request("/slow", {})), daemon=True)
            slow.start()
            try:
                self.assertTrue(entered.wait(timeout=5))
                self.assertEqual(self.request("/v1/models", {})[0], 404)
            finally:
                release.set()
                slow.join(timeout=5)
            self.assertFalse(slow.is_alive())
        self.assertEqual([status for status, _ in results], [404])
        self.assertEqual([(row["seq"], row["pathClass"]) for row in
                          map(json.loads, self.audit.read_text().splitlines())], [(2, "/v1/models"), (1, "other")])

    def test_chat_wrong_model_is_refused(self):
        status, _ = self.request("/v1/chat/completions", {"model": "not-the-fixture", "messages": [
            {"role": "user", "content": "hello"}]})
        self.assertEqual(status, 400)


if __name__ == "__main__":
    unittest.main()
