import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sandboxCommand } from "./sandbox-command.js";

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

describe("omega sandbox CLI (image registry, warm-pool, code interpreter, processes, auth-proxy)", () => {
  let apiUrl = "";
  let closeServer: () => Promise<void>;
  const images = new Map<string, Record<string, unknown>>();
  const authRules: unknown[] = [];

  beforeAll(async () => {
    images.set("python-ml", {
      id: "python-ml",
      name: "python-ml",
      tag: "latest",
      source: "frontier",
      contentDigest: `sha256:${"1".repeat(64)}`,
      warmPoolReady: 4,
      warmPoolTarget: 4
    });

    const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const method = req.method ?? "GET";
      const path = url.pathname;
      const send = (code: number, body: unknown): void => {
        res.writeHead(code, { "Content-Type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (method === "GET" && path === "/workspace/sandboxes/images") {
        send(200, { images: [...images.values()] });
        return;
      }
      if (method === "POST" && path === "/workspace/sandboxes/images/build") {
        const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
        const rec = {
          id: "img_custom_1",
          name: body["name"],
          tag: body["tag"] ?? "latest",
          source: "custom",
          contentDigest: `sha256:${"c".repeat(64)}`,
          warmPoolTarget: body["warmPoolTarget"] ?? 0,
          warmPoolReady: body["warmPoolTarget"] ?? 0
        };
        images.set("img_custom_1", rec);
        send(201, { image: rec });
        return;
      }
      if (method === "POST" && path === "/workspace/sandboxes/images/img_custom_1/tag") {
        const body = JSON.parse(await readBody(req)) as { tag: string };
        const rec = images.get("img_custom_1")!;
        rec["tag"] = body.tag;
        send(200, { image: rec });
        return;
      }
      if (method === "POST" && path === "/workspace/sandboxes/images/img_custom_1/warm") {
        const body = JSON.parse(await readBody(req)) as { target: number };
        send(200, { bucket: { imageOrTemplate: "img_custom_1", target: body.target, ready: body.target } });
        return;
      }
      if (method === "DELETE" && path === "/workspace/sandboxes/images/img_custom_1") {
        images.delete("img_custom_1");
        send(200, { deleted: true });
        return;
      }
      if (method === "GET" && path === "/workspace/sandboxes/warm-pool") {
        send(200, { warmPool: { totalReady: 8, totalTarget: 8, hitRate: 0.99, p50ClaimMs: 81.49, p95ClaimMs: 112.0, buckets: [] } });
        return;
      }
      if (method === "POST" && path === "/workspace/sandboxes/sbx_000000000000000000000001/code") {
        send(200, { execution: { ok: true, stdout: "42\n", stderr: "", result: { value: 42 }, contextId: "ctx_1" } });
        return;
      }
      if (method === "POST" && path === "/workspace/sandboxes/sbx_000000000000000000000001/exec") {
        const body = JSON.parse(await readBody(req)) as { command: string };
        send(201, { execId: "proc_1", process: { id: "proc_1", status: "running", command: body.command } });
        return;
      }
      if (method === "GET" && path === "/workspace/sandboxes/sbx_000000000000000000000001/processes") {
        send(200, {
          schemaVersion: "omega-workspace-sandboxes/v2",
          sandboxId: "sbx_000000000000000000000001",
          retentionSeconds: 86400,
          processes: [{ execId: "exec_000000000000000000000001", state: "running", command: "vite" }]
        });
        return;
      }
      if (method === "PUT" && path === "/workspace/sandboxes/sbx_000000000000000000000001/auth-proxy") {
        const body = JSON.parse(await readBody(req)) as { rules: unknown[] };
        authRules.splice(0, authRules.length, ...body.rules);
        send(200, { rules: authRules });
        return;
      }
      if (method === "GET" && path === "/workspace/sandboxes/sbx_000000000000000000000001/auth-proxy") {
        send(200, { rules: authRules });
        return;
      }
      if (method === "POST" && path === "/workspace/sandboxes/sbx_000000000000000000000001/resize") {
        const body = JSON.parse(await readBody(req)) as { cpu?: number; memoryMb?: number; gpu?: string | null };
        send(200, {
          resize: {
            sandboxId: "sbx_000000000000000000000001",
            previous: { cpu: 2, memoryMb: 4096, gpu: null },
            current: { cpu: body.cpu ?? 2, memoryMb: body.memoryMb ?? 4096, gpu: body.gpu ?? null },
            direction: (body.cpu ?? 2) > 2 ? "upscale" : "downscale",
            statePreserved: true
          }
        });
        return;
      }
      send(404, { error: "not_found", path });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    apiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    closeServer = () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  });

  afterAll(async () => {
    await closeServer();
  });

  const runCli = async (args: string[]) => {
    let stdout = "";
    const code = await sandboxCommand(args, {
      stdout: (chunk) => { stdout += chunk; },
      env: { FUTUREAGI_OMEGA_API_KEY: "test_key", OMEGA_BASE_URL: apiUrl },
      apiUrls: { omega: apiUrl }
    });
    return { code, stdout };
  };

  it("supports image build, list, tag, warm, delete, warm-pool, code, processes, and auth-proxy", async () => {
    const built = await runCli(["image", "build", "--name", "my-ml", "--base", "python:3.12-slim-bookworm", "--tag", "v1", "--warm", "4", "--gpu", "--json"]);
    expect(built.code).toBe(0);
    expect(JSON.parse(built.stdout).image.id).toBe("img_custom_1");

    const listed = await runCli(["image", "list", "--json"]);
    expect(listed.code).toBe(0);
    expect(JSON.parse(listed.stdout).images).toHaveLength(2);

    const tagged = await runCli(["image", "tag", "img_custom_1", "--tag", "prod", "--json"]);
    expect(tagged.code).toBe(0);
    expect(JSON.parse(tagged.stdout).image.tag).toBe("prod");

    const warmed = await runCli(["image", "warm", "img_custom_1", "--warm", "8", "--json"]);
    expect(warmed.code).toBe(0);
    expect(JSON.parse(warmed.stdout).bucket.ready).toBe(8);

    const wp = await runCli(["warm-pool", "--json"]);
    expect(wp.code).toBe(0);
    expect(JSON.parse(wp.stdout).warmPool.p50ClaimMs).toBe(81.49);

    const codeRes = await runCli(["code", "sbx_000000000000000000000001", "--code", "print(42)", "--json"]);
    expect(codeRes.code).toBe(0);
    expect(JSON.parse(codeRes.stdout).stdout).toBe("42\n");

    const procStart = await runCli(["processes", "start", "sbx_000000000000000000000001", "--cmd", "vite", "--json"]);
    expect(procStart.code).toBe(0);
    expect(JSON.parse(procStart.stdout).id).toBe("proc_1");

    const procList = await runCli(["processes", "list", "sbx_000000000000000000000001", "--json"]);
    expect(procList.code).toBe(0);
    expect(JSON.parse(procList.stdout)).toEqual([{ id: "exec_000000000000000000000001", status: "running", command: "vite" }]);

    const apSet = await runCli(["auth-proxy", "set", "sbx_000000000000000000000001", "--host", "api.github.com", "--secret-ref", "GH_TOKEN", "--json"]);
    expect(apSet.code).toBe(0);
    const apList = await runCli(["auth-proxy", "list", "sbx_000000000000000000000001", "--json"]);
    expect(apList.code).toBe(0);
    expect(JSON.parse(apList.stdout).rules[0].secretRef).toBe("GH_TOKEN");

    const resizedUp = await runCli(["resize", "sbx_000000000000000000000001", "--cpu", "8", "--memory", "16384", "--gpu", "A100", "--json"]);
    expect(resizedUp.code).toBe(0);
    expect(JSON.parse(resizedUp.stdout).resize.current.gpu).toBe("A100");
    const resizedDown = await runCli(["resize", "sbx_000000000000000000000001", "--cpu", "1", "--memory", "1024", "--gpu", "none", "--json"]);
    expect(resizedDown.code).toBe(0);
    expect(JSON.parse(resizedDown.stdout).resize.current.gpu).toBeNull();

    const del = await runCli(["image", "delete", "img_custom_1", "--json"]);
    expect(del.code).toBe(0);
    expect(JSON.parse(del.stdout).deleted).toBe(true);
  });
});
