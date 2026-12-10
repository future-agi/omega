import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { sandboxCommand, type SandboxCommandIo } from "./sandbox-command.js";
import { ownField } from "./own-fields.js";

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        })
    )
  );
});

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function startMultiProviderFixture() {
  const sbxId = "sbx_0123456789abcdef01234567";
  const modalId = "sb-modal-99";
  const files = new Map<string, string>([["notes.txt", "hello from omega"]]);
  let state = "running";
  const requests: Array<{ method: string; path: string; body?: string }> = [];

  const server = createServer(async (req, res) => {
    const rawUrl = ownField(req, "url") ?? "/";
    const parsed = new URL(rawUrl, "http://127.0.0.1");
    const method = ownField(req, "method") ?? "GET";
    const bodyText = await readBody(req);
    requests.push({ method, path: parsed.pathname, ...(bodyText ? { body: bodyText } : {}) });
    const send = (status: number, body: unknown): void => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };

    // Omega EE routes under /omega
    if (parsed.pathname === "/omega/workspace/sandboxes" && method === "GET") {
      send(200, { sandboxes: [{ id: sbxId, state, createdAt: "2026-12-01T00:00:00Z" }] });
      return;
    }
    if (parsed.pathname === "/omega/workspace/sandboxes" && method === "POST") {
      const payload = JSON.parse(bodyText) as { network?: string };
      if (payload.network !== undefined && payload.network !== "none" && payload.network !== "full") {
        send(400, { code: "validation", message: "network must be none or full" });
        return;
      }
      send(201, { sandbox: { id: sbxId, state: "running" } });
      return;
    }
    if (parsed.pathname === "/omega/workspace/sandboxes/templates" && method === "GET") {
      send(200, { templates: [{ id: "python-data", description: "Python 3.12 + scientific stack" }] });
      return;
    }
    if (parsed.pathname === `/omega/workspace/sandboxes/${sbxId}` && method === "GET") {
      send(200, {
        sandbox: {
          id: sbxId,
          state,
          template: "python-data",
          provider: { isolationStatement: "gVisor user-space kernel (runsc 20261123.1, verified)." }
        }
      });
      return;
    }
    if (parsed.pathname === `/omega/workspace/sandboxes/${sbxId}` && method === "DELETE") {
      send(200, { deleted: true });
      return;
    }
    if (parsed.pathname === `/omega/workspace/sandboxes/${sbxId}/exec` && method === "POST") {
      const payload = JSON.parse(bodyText) as Record<string, unknown>;
      const allowed = new Set(["command", "cwd", "env", "timeoutSeconds", "detached", "stdin", "stdinOpen"]);
      const extra = Object.keys(payload).filter((k) => !allowed.has(k));
      if (extra.length > 0) {
        send(400, { code: "validation", message: `Unsupported fields: ${extra.join(",")}` });
        return;
      }
      const cmd = String(payload["command"] ?? "");
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      res.write(`id: 1\nevent: started\ndata: ${JSON.stringify({ execId: "exec_11111111", sandboxId: sbxId })}\n\n`);
      if (cmd === "fail") {
        res.write(`id: 2\nevent: stderr\ndata: ${JSON.stringify({ data: "boom\n" })}\n\n`);
        res.write(`id: 3\nevent: exit\ndata: ${JSON.stringify({ exitCode: 7, timedOut: false })}\n\n`);
        res.end();
        return;
      }
      res.write(`id: 2\nevent: stdout\ndata: ${JSON.stringify({ data: `ran:${cmd}\n` })}\n\n`);
      res.write(`id: 3\nevent: exit\ndata: ${JSON.stringify({ exitCode: 0, timedOut: false })}\n\n`);
      res.end();
      return;
    }
    if (parsed.pathname === `/omega/workspace/sandboxes/${sbxId}/pause` && method === "POST") {
      state = "paused";
      send(200, { sandbox: { id: sbxId, state } });
      return;
    }
    if (parsed.pathname === `/omega/workspace/sandboxes/${sbxId}/hibernate` && method === "POST") {
      state = "hibernated";
      send(200, { sandbox: { id: sbxId, state } });
      return;
    }
    if (parsed.pathname === `/omega/workspace/sandboxes/${sbxId}/resume` && method === "POST") {
      state = "running";
      send(200, { sandbox: { id: sbxId, state } });
      return;
    }
    if (parsed.pathname === `/omega/workspace/sandboxes/${sbxId}/fork` && method === "POST") {
      const parsedBody = bodyText.length > 0 ? (JSON.parse(bodyText) as Record<string, unknown>) : {};
      if (Object.keys(parsedBody).length !== 0) {
        send(400, { code: "validation", message: "Sandbox fork input must be an empty JSON object." });
        return;
      }
      const nextId = requests.filter((r) => r.path.endsWith("/fork")).length === 1
        ? "sbx_aaaaaaaaaaaaaaaaaaaaaaaa"
        : "sbx_bbbbbbbbbbbbbbbbbbbbbbbb";
      send(201, { sandbox: { id: nextId, state: "running" } });
      return;
    }
    if (parsed.pathname === `/omega/workspace/sandboxes/${sbxId}/snapshots` && method === "POST") {
      send(201, { snapshot: { id: "snap_001", name: "v1" } });
      return;
    }
    if (parsed.pathname === `/omega/workspace/sandboxes/${sbxId}/snapshots` && method === "GET") {
      send(200, { snapshots: [{ id: "snap_001", name: "v1", createdAt: "2026-12-01T00:01:00Z" }] });
      return;
    }
    if (parsed.pathname === `/omega/workspace/sandboxes/${sbxId}/snapshots/snap_001/restore` && method === "POST") {
      send(201, { sandbox: { id: "sbx_cccccccccccccccccccccccc" } });
      return;
    }
    if (parsed.pathname === `/omega/workspace/sandboxes/${sbxId}/snapshots/snap_001` && method === "DELETE") {
      send(200, { deleted: true });
      return;
    }
    if (parsed.pathname === `/omega/workspace/sandboxes/${sbxId}/files` && method === "GET") {
      send(200, { entries: [...files.keys()].map((name) => ({ name })) });
      return;
    }
    if (parsed.pathname.startsWith(`/omega/workspace/sandboxes/${sbxId}/files/`)) {
      const rel = decodeURIComponent(parsed.pathname.slice(`/omega/workspace/sandboxes/${sbxId}/files/`.length));
      if (method === "GET") {
        send(200, { file: { path: rel, encoding: "base64", content: Buffer.from(files.get(rel) ?? "", "utf8").toString("base64") } });
        return;
      }
      if (method === "PUT") {
        const body = JSON.parse(bodyText) as { content: string; encoding: string };
        if (body.encoding !== "base64" && body.encoding !== "utf8") {
          send(400, { code: "validation", message: "invalid encoding" });
          return;
        }
        files.set(rel, Buffer.from(body.content, body.encoding === "base64" ? "base64" : "utf8").toString("utf8"));
        send(200, { file: { path: rel } });
        return;
      }
      if (method === "DELETE") {
        files.delete(rel);
        send(200, { deleted: true });
        return;
      }
    }
    if (parsed.pathname === `/omega/workspace/sandboxes/${sbxId}/metrics` && method === "GET") {
      send(200, {
        metrics: {
          sampledAt: "2026-12-01T00:00:15Z",
          cpu: { usedPercent: 18.5, limitCpus: 2 },
          memory: { usedBytes: 1024, limitBytes: 4096 },
          disk: { usedBytes: 512, limitBytes: 8192 }
        }
      });
      return;
    }
    if (parsed.pathname === `/omega/workspace/sandboxes/${sbxId}/activity` && method === "GET") {
      send(200, {
        activity: [{
          at: "2026-12-01T00:00:10Z",
          verb: "sandbox.exec",
          actor: "acct_123",
          outcome: "ok",
          detail: { command: "python3 test.py" }
        }],
        cursor: "cur-2"
      });
      return;
    }
    if (parsed.pathname === `/omega/workspace/sandboxes/${sbxId}/services` && method === "GET") {
      send(200, { services: [{ id: "svc_app3000", port: 3000, state: "running" }] });
      return;
    }
    if (parsed.pathname === `/omega/workspace/sandboxes/${sbxId}/services/svc_app3000/preview-token` && method === "POST") {
      send(201, { url: "https://preview3000.omega.example/t/abc" });
      return;
    }

    // Modal routes under /modal
    if (parsed.pathname === "/modal/v1/sandboxes" && method === "POST") {
      send(201, { sandbox_id: modalId, state: "running" });
      return;
    }
    if (parsed.pathname === "/modal/v1/sandboxes" && method === "GET") {
      send(200, { sandboxes: [{ sandbox_id: modalId, state: "running", labels: { "omega.owner": "omega-sandbox-hosted" } }] });
      return;
    }
    if (parsed.pathname === `/modal/v1/sandboxes/${modalId}` && method === "GET") {
      send(200, { sandbox_id: modalId, state: "running", labels: { "omega.owner": "omega-sandbox-hosted" } });
      return;
    }
    if (parsed.pathname === `/modal/v1/sandboxes/${modalId}` && method === "DELETE") {
      send(200, { deleted: true });
      return;
    }
    if (parsed.pathname === `/modal/v1/sandboxes/${modalId}/exec` && method === "POST") {
      send(200, { exit_code: 0, stdout: "from-modal\n", stderr: "" });
      return;
    }
    if (parsed.pathname === `/modal/v1/sandboxes/${modalId}/snapshot` && method === "POST") {
      send(201, { image_id: "im-modal-1" });
      return;
    }
    if (parsed.pathname === `/modal/v1/sandboxes/${modalId}/tunnels/8000` && method === "GET") {
      send(200, { url: "https://sb-modal-99-8000.modal.run" });
      return;
    }

    send(404, { error: "not_found" });
  });

  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const run = async (args: readonly string[], overrides: SandboxCommandIo = {}) => {
    let text = "";
    const code = await sandboxCommand(args, {
      env: {
        FUTUREAGI_OMEGA_API_KEY: "omega-key-fixture",
        OMEGA_BASE_URL: `${base}/omega`,
        MODAL_TOKEN_ID: "modal-id-fixture",
        MODAL_TOKEN_SECRET: "modal-sec-fixture"
      },
      apiUrls: { omega: `${base}/omega`, modal: `${base}/modal` },
      ...overrides,
      stdout: (chunk) => { text += chunk; }
    });
    return { code, text };
  };
  return { run, sbxId, modalId, requests };
}

describe("omega sandbox full lifecycle CLI (omega + modal)", () => {
  it("runs create, list, info, exec, pause/hibernate/resume, fork, snapshot, files, metrics, logs, templates, tunnel, and stop on omega", async () => {
    const f = await startMultiProviderFixture();

    const created = await f.run(["create", "--provider", "omega", "--template", "python-data", "--size", "small", "--network", "none", "--json"]);
    expect(created.code).toBe(0);
    expect(JSON.parse(created.text)).toEqual({ id: f.sbxId, provider: "omega", state: "running" });

    const listed = await f.run(["list", "--provider", "omega", "--json"]);
    expect(listed.code).toBe(0);
    expect(JSON.parse(listed.text)).toEqual([{ id: f.sbxId, provider: "omega", state: "running", startedAt: "2026-12-01T00:00:00Z" }]);

    const info = await f.run(["info", f.sbxId, "--provider", "omega"]);
    expect(info.code).toBe(0);
    expect(info.text).toContain("gVisor user-space kernel");

    const okExec = await f.run(["exec", f.sbxId, "--provider", "omega", "--", "python3", "-V"]);
    expect(okExec).toEqual({ code: 0, text: "ran:python3 -V\n" });

    const failExec = await f.run(["exec", f.sbxId, "--provider", "omega", "--", "fail"]);
    expect(failExec.code).toBe(7);
    expect(failExec.text).toContain("boom");

    expect((await f.run(["pause", f.sbxId, "--provider", "omega"])).text).toContain("paused");
    expect((await f.run(["hibernate", f.sbxId, "--provider", "omega"])).text).toContain("hibernated");
    expect((await f.run(["resume", f.sbxId, "--provider", "omega"])).text).toContain("running");

    const forked = await f.run(["fork", f.sbxId, "--provider", "omega", "--count", "2", "--json"]);
    expect(forked.code).toBe(0);
    expect(JSON.parse(forked.text).copies).toHaveLength(2);

    expect((await f.run(["snapshot", "create", f.sbxId, "--provider", "omega", "--name", "v1"])).text.trim()).toBe("snap_001");
    expect((await f.run(["snapshot", "list", f.sbxId, "--provider", "omega"])).text).toContain("snap_001");
    expect((await f.run(["snapshot", "restore", f.sbxId, "snap_001", "--provider", "omega"])).text.trim()).toBe("sbx_cccccccccccccccccccccccc");
    expect((await f.run(["snapshot", "delete", f.sbxId, "snap_001", "--provider", "omega", "--json"])).code).toBe(0);

    expect((await f.run(["files", "ls", f.sbxId, "--provider", "omega"])).text).toContain("notes.txt");
    expect((await f.run(["files", "write", f.sbxId, "app.py", "--provider", "omega", "--content", "print(1)"])).code).toBe(0);
    expect((await f.run(["files", "read", f.sbxId, "app.py", "--provider", "omega"])).text).toBe("print(1)\n");
    const scratchDir = mkdtempSync(path.join(tmpdir(), "omega-sbx-cli-"));
    try {
      const srcFile = path.join(scratchDir, "upload.txt");
      const dstFile = path.join(scratchDir, "download.txt");
      writeFileSync(srcFile, "uploaded-payload-42\n", "utf8");
      expect((await f.run(["files", "upload", f.sbxId, srcFile, "dir/uploaded.txt", "--provider", "omega"])).code).toBe(0);
      expect((await f.run(["files", "download", f.sbxId, "dir/uploaded.txt", dstFile, "--provider", "omega"])).code).toBe(0);
      expect(readFileSync(dstFile, "utf8")).toBe("uploaded-payload-42\n");
    } finally {
      rmSync(scratchDir, { recursive: true, force: true });
    }
    expect((await f.run(["files", "rm", f.sbxId, "app.py", "--provider", "omega"])).code).toBe(0);

    expect((await f.run(["metrics", f.sbxId, "--provider", "omega"])).text).toContain("cpu=18.5%");
    expect((await f.run(["logs", f.sbxId, "--provider", "omega", "--json"])).text).toContain("python3 test.py");
    expect((await f.run(["templates", "--provider", "omega"])).text).toContain("python-data");
    expect((await f.run(["ports", f.sbxId, "--provider", "omega"])).text).toContain("svc_app3000  port=3000");
    expect((await f.run(["ports", f.sbxId, "--port", "3000", "--provider", "omega"])).text).toBe("https://preview3000.omega.example/t/abc\n");
    expect((await f.run(["tunnel", f.sbxId, "--port", "3000", "--provider", "omega"])).text).toBe("https://preview3000.omega.example/t/abc\n");
    expect((await f.run(["stop", f.sbxId, "--provider", "omega", "--yes"])).text).toBe(`Stopped ${f.sbxId}\n`);
  });

  it("supports create, list, exec, snapshot create, tunnel, and stop on modal", async () => {
    const f = await startMultiProviderFixture();

    const created = await f.run(["create", "--provider", "modal", "--network", "none", "--json"]);
    expect(created.code).toBe(0);
    expect(JSON.parse(created.text)).toEqual({ id: f.modalId, provider: "modal", state: "running" });

    expect((await f.run(["list", "--provider", "modal"])).text).toContain(f.modalId);
    expect((await f.run(["exec", f.modalId, "--provider", "modal", "--", "echo", "ok"])).text).toBe("from-modal\n");
    expect((await f.run(["snapshot", "create", f.modalId, "--provider", "modal"])).text.trim()).toBe("im-modal-1");
    expect((await f.run(["tunnel", f.modalId, "--port", "8000", "--provider", "modal"])).text).toBe("https://sb-modal-99-8000.modal.run\n");
    expect((await f.run(["stop", f.modalId, "--provider", "modal", "--yes"])).text).toBe(`Stopped ${f.modalId}\n`);
  });

  it("rejects traversal paths in files and invalid options before issuing any requests", async () => {
    const f = await startMultiProviderFixture();
    expect((await f.run(["files", "read", f.sbxId, "../etc/passwd", "--provider", "omega"])).code).toBe(2);
    expect((await f.run(["fork", f.sbxId, "--provider", "omega", "--count", "99"])).code).toBe(2);
    expect((await f.run(["create", "--provider", "omega", "--size", "giant"])).code).toBe(2);
    expect((await f.run(["exec", f.sbxId, "--provider", "omega"])).code).toBe(2);
    expect(f.requests).toEqual([]);
  });
});
