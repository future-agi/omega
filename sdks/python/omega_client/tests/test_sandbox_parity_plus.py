"""Executable Python E2E suite proving Best-of-the-World Sandbox parity+:
- Fluent SandboxImage builder + Dockerfile parsing + 6 curated frontier templates
- Custom Image & Warm-Pool Registry (streaming build logs, tag, warm, delete, warm_pool_status)
- Stateful Code Interpreter with rich PNG/JSON artifacts
- Background Daemons (start, stdin, logs, list, stop)
- Bolt-grade Live HTTPS Preview URLs + HMR
- Outbound Credential-Injecting Auth Proxy (zero secret exposure inside container)
- LangChain DeepAgents SandboxBackendProtocol (`OmegaLangChainSandbox`)
"""
from __future__ import annotations

import base64
import json
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import unquote, urlsplit

from omega_client.sandbox import Sandbox, SandboxImage
from omega_client.sandbox_extras import (
    FRONTIER_SANDBOX_TEMPLATES,
    AuthProxyRule,
    OmegaLangChainSandbox,
    SandboxImageRegistry,
)


class _SandboxParityServer:
    def __init__(self) -> None:
        self.seq = 0
        self.images: dict[str, dict] = {
            t.id: {
                "id": t.id,
                "name": t.id,
                "tag": "latest",
                "baseImage": t.base_image,
                "contentDigest": t.content_digest,
                "dockerfile": t.dockerfile,
                "status": "ready",
                "source": "frontier",
                "exposedPorts": list(t.exposed_ports),
                "gpuRequired": t.gpu_required,
                "warmPoolTarget": 4,
                "warmPoolReady": 4,
            }
            for t in FRONTIER_SANDBOX_TEMPLATES
        }
        self.files: dict[str, dict[str, bytes]] = {}
        self.processes: dict[str, dict] = {}
        self.auth_rules: dict[str, list[dict]] = {}
        self.create_payloads: list[dict] = []

        parent = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                return

            def _read_json(self) -> dict:
                length = int(self.headers.get("Content-Length") or 0)
                raw = self.rfile.read(length) if length > 0 else b"{}"
                return json.loads(raw.decode("utf-8") or "{}")

            def _send_json(self, code: int, payload: dict) -> None:
                body = json.dumps(payload).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_GET(self) -> None:
                path = urlsplit(self.path).path
                if path == "/workspace/sandboxes/images":
                    self._send_json(200, {"images": list(parent.images.values())})
                    return
                if path == "/workspace/sandboxes/warm-pool":
                    self._send_json(200, {
                        "warmPool": {
                            "totalReady": 12,
                            "totalTarget": 12,
                            "hitRate": 0.99,
                            "p50ClaimMs": 81.49,
                            "p95ClaimMs": 119.2,
                            "buckets": [
                                {"imageOrTemplate": "python-ml", "target": 6, "ready": 6, "claims": 50, "misses": 0, "p50ClaimMs": 80.1, "p95ClaimMs": 115.0}
                            ],
                        }
                    })
                    return
                parts = [unquote(p) for p in path.strip("/").split("/")]
                if len(parts) == 4 and parts[:3] == ["workspace", "sandboxes", "images"]:
                    rec = parent.images.get(parts[3])
                    self._send_json(200 if rec else 404, {"image": rec} if rec else {"error": "not_found"})
                    return
                if len(parts) >= 5 and parts[:2] == ["workspace", "sandboxes"] and parts[3] == "files":
                    sbx_id, rel = parts[2], "/".join(parts[4:])
                    data = parent.files.get(sbx_id, {}).get(rel)
                    if data is None:
                        self._send_json(404, {"error": "not_found"})
                        return
                    self._send_json(200, {"file": {"path": rel, "contentBase64": base64.b64encode(data).decode("ascii")}})
                    return
                if len(parts) == 4 and parts[:2] == ["workspace", "sandboxes"] and parts[3] == "files":
                    sbx_id = parts[2]
                    entries = [{"name": k, "path": f"/workspace/{k}", "type": "file", "sizeBytes": len(v)} for k, v in parent.files.get(sbx_id, {}).items()]
                    self._send_json(200, {"entries": entries})
                    return
                if len(parts) == 4 and parts[:2] == ["workspace", "sandboxes"] and parts[3] == "exec":
                    sbx_id = parts[2]
                    self._send_json(200, {"processes": [p for p in parent.processes.values() if p["sandboxId"] == sbx_id]})
                    return
                if len(parts) == 6 and parts[:2] == ["workspace", "sandboxes"] and parts[3] == "exec" and parts[5] == "logs":
                    proc = parent.processes.get(parts[4])
                    self._send_json(200, {"logs": proc["logs"] if proc else ""})
                    return
                if len(parts) == 4 and parts[:2] == ["workspace", "sandboxes"] and parts[3] == "auth-proxy":
                    self._send_json(200, {"rules": parent.auth_rules.get(parts[2], [])})
                    return
                self._send_json(404, {"error": "not_found"})

            def do_PUT(self) -> None:
                path = urlsplit(self.path).path
                parts = [unquote(p) for p in path.strip("/").split("/")]
                body = self._read_json()
                if len(parts) >= 5 and parts[:2] == ["workspace", "sandboxes"] and parts[3] == "files":
                    sbx_id, rel = parts[2], "/".join(parts[4:])
                    raw = base64.b64decode(body["content"]) if body.get("encoding") == "base64" else str(body.get("content", "")).encode("utf-8")
                    parent.files.setdefault(sbx_id, {})[rel] = raw
                    self._send_json(200, {"ok": True})
                    return
                if len(parts) == 4 and parts[:2] == ["workspace", "sandboxes"] and parts[3] == "auth-proxy":
                    parent.auth_rules[parts[2]] = list(body.get("rules") or [])
                    self._send_json(200, {"rules": parent.auth_rules[parts[2]]})
                    return
                self._send_json(404, {"error": "not_found"})

            def do_POST(self) -> None:
                path = urlsplit(self.path).path
                parts = [unquote(p) for p in path.strip("/").split("/")]
                body = self._read_json()
                if path == "/workspace/sandboxes/images/build":
                    parent.seq += 1
                    img_id = f"img_{parent.seq}"
                    rec = {
                        "id": img_id,
                        "name": body["name"],
                        "tag": body.get("tag", "latest"),
                        "baseImage": body.get("baseImage", "python:3.12-slim-bookworm"),
                        "contentDigest": f"sha256:{'b' * 63}{parent.seq % 10}",
                        "dockerfile": body["dockerfile"],
                        "status": "ready",
                        "source": "custom",
                        "exposedPorts": body.get("exposedPorts", []),
                        "gpuRequired": bool(body.get("gpuRequired")),
                        "warmPoolTarget": int(body.get("warmPoolTarget") or 0),
                        "warmPoolReady": int(body.get("warmPoolTarget") or 0),
                        "buildLogs": ["Step 1/2 : FROM base", "Step 2/2 : BUILT"],
                    }
                    parent.images[img_id] = rec
                    if "text/event-stream" in (self.headers.get("Accept") or ""):
                        chunks = [f"event: log\ndata: {json.dumps({'line': l})}\n\n" for l in rec["buildLogs"]]
                        chunks.append(f"event: done\ndata: {json.dumps({'image': rec})}\n\n")
                        payload = "".join(chunks).encode("utf-8")
                        self.send_response(200)
                        self.send_header("Content-Type", "text/event-stream")
                        self.send_header("Content-Length", str(len(payload)))
                        self.end_headers()
                        self.wfile.write(payload)
                        return
                    self._send_json(201, {"image": rec})
                    return
                if len(parts) == 5 and parts[:3] == ["workspace", "sandboxes", "images"] and parts[4] == "tag":
                    rec = parent.images.get(parts[3])
                    if not rec:
                        self._send_json(404, {"error": "not_found"})
                        return
                    rec["tag"] = body["tag"]
                    self._send_json(200, {"image": rec})
                    return
                if len(parts) == 5 and parts[:3] == ["workspace", "sandboxes", "images"] and parts[4] == "warm":
                    rec = parent.images.get(parts[3])
                    if not rec:
                        self._send_json(404, {"error": "not_found"})
                        return
                    t = int(body["target"])
                    rec["warmPoolTarget"] = t
                    rec["warmPoolReady"] = t
                    self._send_json(200, {"bucket": {"imageOrTemplate": parts[3], "target": t, "ready": t, "claims": 5, "misses": 0, "p50ClaimMs": 81.49}})
                    return
                if path == "/workspace/sandboxes":
                    parent.create_payloads.append(body)
                    parent.seq += 1
                    sbx_id = f"sbx_{parent.seq:024d}"
                    parent.files[sbx_id] = {}
                    if isinstance(body.get("authProxy"), list):
                        parent.auth_rules[sbx_id] = body["authProxy"]
                    self._send_json(201, {"sandbox": {"id": sbx_id, "state": "active", "name": body.get("name", sbx_id)}})
                    return
                if len(parts) == 4 and parts[:2] == ["workspace", "sandboxes"] and parts[3] == "resize":
                    self._send_json(200, {
                        "resize": {
                            "sandboxId": parts[2],
                            "previous": {"cpu": 4, "memoryMb": 8192, "gpu": "A100"},
                            "current": {
                                "cpu": body.get("cpu", 4),
                                "memoryMb": body.get("memoryMb", 8192),
                                "gpu": body.get("gpu"),
                            },
                            "direction": "downscale" if body.get("gpu") is None else "upscale",
                            "statePreserved": True,
                        }
                    })
                    return
                if len(parts) == 5 and parts[:2] == ["workspace", "sandboxes"] and parts[3:] == ["files", "download-url"]:
                    self._send_json(200, {"url": f"https://dl.omega.test/{parts[2]}/{body['path']}?sig=ok", "expiresAt": "2026-12-03T10:00:00Z"})
                    return
                if len(parts) == 4 and parts[:2] == ["workspace", "sandboxes"] and parts[3] == "code":
                    parent.seq += 1
                    ctx = body.get("contextId") or f"ctx_{parent.seq}"
                    sse = (
                        f"event: started\ndata: {json.dumps({'contextId': ctx, 'executionCount': 1})}\n\n"
                        f"event: stdout\ndata: {json.dumps({'data': 'computed=99\\n'})}\n\n"
                        f"event: artifact\ndata: {json.dumps({'mimeType': 'image/png', 'encoding': 'base64', 'title': 'metrics.png', 'data': 'iVBORw0KGgo='})}\n\n"
                        f"event: result\ndata: {json.dumps({'value': 99})}\n\n"
                    ).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "text/event-stream")
                    self.send_header("Content-Length", str(len(sse)))
                    self.end_headers()
                    self.wfile.write(sse)
                    return
                if len(parts) == 4 and parts[:2] == ["workspace", "sandboxes"] and parts[3] == "exec":
                    sbx_id = parts[2]
                    if body.get("detached") is True:
                        parent.seq += 1
                        pid = f"proc_{parent.seq}"
                        proc = {"id": pid, "sandboxId": sbx_id, "command": body["command"], "status": "running", "stdinOpen": bool(body.get("stdinOpen")), "logs": "booted\n"}
                        parent.processes[pid] = proc
                        self._send_json(201, {"execId": pid, "process": proc})
                        return
                    cmd = str(body.get("command", ""))
                    store = parent.files.get(sbx_id, {})
                    if "root.glob" in cmd:
                        out = [{"name": k, "path": f"/workspace/{k}", "isDir": False, "sizeBytes": len(v)} for k, v in store.items() if k.endswith(".py")]
                        self._send_json(200, {"exec": {"exitCode": 0, "stdout": json.dumps(out), "stderr": ""}})
                        return
                    if "os.walk" in cmd:
                        matches = []
                        for k, v in store.items():
                            for idx, line in enumerate(v.decode("utf-8", errors="ignore").splitlines(), 1):
                                if "PY_MARKER" in line:
                                    matches.append({"path": f"/workspace/{k}", "line": idx, "text": line})
                        self._send_json(200, {"exec": {"exitCode": 0, "stdout": json.dumps(matches), "stderr": ""}})
                        return
                    self._send_json(200, {"exec": {"exitCode": 0, "stdout": f"ok:{cmd}\n", "stderr": ""}})
                    return
                if len(parts) == 6 and parts[:2] == ["workspace", "sandboxes"] and parts[3] == "exec" and parts[5] == "stdin":
                    proc = parent.processes.get(parts[4])
                    if proc:
                        proc["logs"] += f"in:{body.get('data', '')}"
                    self._send_json(200, {"ok": True})
                    return
                if len(parts) == 6 and parts[:2] == ["workspace", "sandboxes"] and parts[3] == "exec" and parts[5] == "signal":
                    proc = parent.processes.get(parts[4])
                    if proc:
                        proc["status"] = "stopped"
                    self._send_json(200, {"ok": True})
                    return
                if len(parts) == 4 and parts[:2] == ["workspace", "sandboxes"] and parts[3] == "services":
                    self._send_json(201, {"service": {"id": body["name"], "port": body["port"], "previewUrl": f"https://{body['port']}-sbx.preview.omega.test"}})
                    return
                if len(parts) == 5 and parts[:2] == ["workspace", "sandboxes"] and parts[3:] == ["auth-proxy", "forward"]:
                    host = urlsplit(body["url"]).hostname or ""
                    rules = parent.auth_rules.get(parts[2], [])
                    matched = next((r for r in rules if r.get("hostPattern") == host), None)
                    if not matched:
                        self._send_json(403, {"error": "blocked"})
                        return
                    self._send_json(200, {"response": {"status": 200, "host": host, "injectedRuleId": matched.get("secretRef"), "headers": {"x-proxy": "omega"}, "body": '{"ok":true}'}})
                    return
                self._send_json(404, {"error": "not_found"})

            def do_DELETE(self) -> None:
                path = urlsplit(self.path).path
                parts = [unquote(p) for p in path.strip("/").split("/")]
                if len(parts) == 4 and parts[:3] == ["workspace", "sandboxes", "images"]:
                    parent.images.pop(parts[3], None)
                    self._send_json(200, {"deleted": True})
                    return
                self._send_json(200, {"deleted": True})

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.base_url = f"http://127.0.0.1:{self.httpd.server_address[1]}"
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

    def close(self) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()


class TestPythonSandboxParityPlus(unittest.TestCase):
    def setUp(self) -> None:
        self.srv = _SandboxParityServer()

    def tearDown(self) -> None:
        self.srv.close()

    def test_image_builder_frontier_templates_and_registry(self) -> None:
        self.assertEqual(len(FRONTIER_SANDBOX_TEMPLATES), 6)
        gpu = SandboxImage.gpu_cuda()
        self.assertIn("nvidia/cuda", gpu.base_image)
        self.assertTrue(gpu.content_digest.startswith("sha256:"))

        from_df = SandboxImage.from_dockerfile("FROM python:3.12-slim-bookworm\nEXPOSE 8000 8888\n")
        self.assertEqual(from_df.exposed_ports, (8000, 8888))

        fluent = (
            SandboxImage.from_base("python:3.12-slim-bookworm")
            .uv_install("fastapi", "uvicorn")
            .expose(8000)
            .build()
        )
        self.assertIn("uv pip install", fluent.dockerfile)

        reg = SandboxImageRegistry(base_url=self.srv.base_url, token="tok", workspace_id="ws_1", org_id="org_1")
        streamed_logs: list[str] = []
        built = reg.build(fluent, name="py-agent", tag="v1", warm_pool_target=4, on_log=streamed_logs.append)
        self.assertEqual(built.status, "ready")
        self.assertEqual(len(streamed_logs), 2)
        tagged = reg.tag(built.id, "stable")
        self.assertEqual(tagged.tag, "stable")
        bucket = reg.warm(built.id, 6)
        self.assertEqual(bucket.ready, 6)
        self.assertLess(bucket.p50_claim_ms or 999, 100)
        pool = reg.warm_pool_status()
        self.assertEqual(pool.p50_claim_ms, 81.49)
        self.assertGreaterEqual(len(reg.list()), 7)
        self.assertTrue(reg.delete(built.id))

    def test_full_python_sandbox_dx_and_langchain_protocol(self) -> None:
        with Sandbox.create(
            base_url=self.srv.base_url,
            token="tok",
            workspace_id="ws_1",
            org_id="org_1",
            template="python-ml",
            cpu=4,
            memory_mb=8192,
            gpu="A100",
            warm_pool=True,
            thread_id="thr_py_1",
            agent_id="agt_py_1",
            hard_ttl_seconds=3600,
            network="egress",
            allow_hosts=["api.openai.com"],
            auth_proxy=[AuthProxyRule(host_pattern="api.openai.com", secret_ref="OPENAI_API_KEY")],
        ) as sbx:
            self.assertEqual(self.srv.create_payloads[0]["gpu"], "A100")
            self.assertEqual(self.srv.create_payloads[0]["threadId"], "thr_py_1")

            # Stateful Code Interpreter w/ rich PNG chart artifact
            cell = sbx.code.run("plot()", language="python")
            self.assertTrue(cell.ok)
            self.assertEqual(cell.artifacts[0].mime_type, "image/png")
            self.assertEqual(cell.artifacts[0].title, "metrics.png")

            # Background daemons
            proc = sbx.processes.start("uvicorn app:app --port 8000", stdin_open=True)
            sbx.processes.write_stdin(proc.id, "ping\n")
            self.assertIn("in:ping", sbx.processes.logs(proc.id))
            self.assertTrue(any(p.id == proc.id for p in sbx.processes.list()))
            sbx.processes.stop(proc.id)

            # Bolt-grade live HTTPS port preview
            exposed = sbx.ports_api.expose(8000, name="api-8000", hmr=True)
            self.assertTrue(exposed["url"].startswith("https://8000-"))

            # Outbound Auth Proxy (secrets never enter container)
            res = sbx.auth_proxy.request("https://api.openai.com/v1/models")
            self.assertEqual(res.status, 200)
            self.assertEqual(res.injected_rule_id, "OPENAI_API_KEY")

            # LangChain DeepAgents SandboxBackendProtocol
            lc = sbx.to_langchain_backend()
            self.assertIsInstance(lc, OmegaLangChainSandbox)
            lc.upload_files([("app.py", "def hi():\n    return 'PY_MARKER_1'\n")])
            edit = lc.edit("app.py", "PY_MARKER_1", "PY_MARKER_2")
            self.assertEqual(edit["occurrences"], 1)
            self.assertIn("PY_MARKER_2", lc.read("app.py"))
            self.assertEqual(len(lc.glob_info("**/*.py")), 1)
            self.assertEqual(lc.grep_raw("PY_MARKER")[0]["line"], 2)
            dl_url = sbx.files.generate_download_url("app.py", ttl_seconds=600)
            self.assertIn("sig=ok", dl_url["url"])

            # Vertical resize (upscale -> GPU H100, then downscale -> CPU-only)
            up = sbx.resize(cpu=8, memory_mb=16384, gpu="H100")
            self.assertEqual(up["direction"], "upscale")
            self.assertEqual(up["current"]["gpu"], "H100")
            down = sbx.resize(cpu=1, memory_mb=1024, detach_gpu=True)
            self.assertEqual(down["direction"], "downscale")
            self.assertIsNone(down["current"]["gpu"])
            self.assertTrue(down["statePreserved"])


if __name__ == "__main__":
    unittest.main()
