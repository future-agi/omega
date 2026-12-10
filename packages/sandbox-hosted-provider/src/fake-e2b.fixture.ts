/**
 * Test fixture: an E2B look-alike on localhost. The control plane (`/v2/sandboxes`, `DELETE
 * /sandboxes/{id}`, `X-API-Key`) and the envd side (`/files`, `process.Process/Start` as
 * `application/connect+json`, `X-Access-Token`) behave as the published specs say, and commands run
 * for real in a throwaway HOME (see `fake-jail.fixture.ts`).
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname } from "node:path";
import { createJail } from "./fake-jail.fixture.js";

export interface E2BRequest {
  readonly method: string;
  readonly path: string;
  readonly apiKey: string | undefined;
  readonly accessToken: string | undefined;
  readonly contentType: string | undefined;
  readonly body: string;
}

export interface FakeE2B {
  readonly url: string;
  readonly apiKey: string;
  readonly requests: E2BRequest[];
  readonly sandboxes: Map<string, { createBody: Record<string, unknown> }>;
  inject(entry: { pattern: RegExp; status: number; body?: string }): void;
  close(): Promise<void>;
}

const frame = (message: unknown, flags = 0): Buffer => {
  const payload = Buffer.from(JSON.stringify(message));
  const head = Buffer.alloc(5);
  head[0] = flags;
  head.writeUInt32BE(payload.length, 1);
  return Buffer.concat([head, payload]);
};

export async function startFakeE2B(apiKey = "fake-e2b-key"): Promise<FakeE2B> {
  const jail = await createJail("omega-fake-e2b-");
  const requests: E2BRequest[] = [];
  const sandboxes = new Map<string, { createBody: Record<string, unknown> }>();
  const injected: { pattern: RegExp; status: number; body?: string }[] = [];
  const token = "envd-token-fake";
  let counter = 0;
  let baseUrl = "";

  const send = (res: ServerResponse, status: number, body?: unknown, type = "application/json"): void => {
    res.writeHead(status, { "Content-Type": type });
    res.end(body === undefined ? undefined : typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
  };

  const handler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks);
    const url = new URL(req.url ?? "/", baseUrl);
    const contentType = req.headers["content-type"];
    requests.push({
      method: req.method ?? "",
      path: url.pathname,
      apiKey: req.headers["x-api-key"] as string | undefined,
      accessToken: req.headers["x-access-token"] as string | undefined,
      contentType,
      body: contentType?.includes("json") ? raw.toString("utf8") : `<${raw.length} bytes>`
    });
    const hit = injected.findIndex((entry) => entry.pattern.test(`${req.method} ${url.pathname}`));
    if (hit >= 0) {
      const [entry] = injected.splice(hit, 1);
      return send(res, entry!.status, entry!.body ?? { message: "injected failure" });
    }
    if (url.pathname.startsWith("/envd/")) {
      // envd side: the sandbox id is the path prefix in this fake (real E2B uses a host name).
      if (req.headers["x-access-token"] !== token) return send(res, 401, { message: "bad access token" });
      const rest = url.pathname.replace(/^\/envd\/[^/]+/, "");
      if (req.method === "POST" && rest === "/process.Process/Start") {
        if (contentType !== "application/connect+json") return send(res, 415, { message: "wrong content type" });
        const message = JSON.parse(raw.subarray(5).toString("utf8")) as { process: { cmd: string; args: string[]; envs?: Record<string, string> } };
        const done = await jail.run(message.process.args[1]!, message.process.envs, 600);
        const parts: Buffer[] = [frame({ event: { start: { pid: 1 } } })];
        if (done.stdout) parts.push(frame({ event: { data: { stdout: Buffer.from(done.stdout).toString("base64") } } }));
        if (done.stderr) parts.push(frame({ event: { data: { stderr: Buffer.from(done.stderr).toString("base64") } } }));
        // proto3 JSON omits a zero exitCode, as the real server does.
        parts.push(frame({ event: { end: { ...(done.exitCode === 0 ? {} : { exitCode: done.exitCode }), exited: true, status: `exit status ${done.exitCode}` } } }));
        parts.push(frame({}, 2));
        return send(res, 200, Buffer.concat(parts), "application/connect+json");
      }
      const file = url.searchParams.get("path") ?? "";
      if (rest === "/files" && req.method === "POST") {
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, raw);
        return send(res, 200, [{ path: file, name: file.split("/").pop(), type: "file" }]);
      }
      if (rest === "/files" && req.method === "GET") {
        try {
          return send(res, 200, await readFile(file), "application/octet-stream");
        } catch {
          return send(res, 404, { message: "file not found" });
        }
      }
      return send(res, 404, { message: "no envd route" });
    }
    if (req.headers["x-api-key"] !== apiKey) return send(res, 401, { message: "Invalid API key" });
    if (req.method === "POST" && url.pathname === "/v2/sandboxes") {
      counter += 1;
      const id = `e2bfake${counter}`;
      sandboxes.set(id, { createBody: JSON.parse(raw.toString("utf8")) as Record<string, unknown> });
      return send(res, 201, { sandboxID: id, templateID: "base", clientID: "c", envdVersion: "0.5.0", envdAccessToken: token, domain: null });
    }
    const one = /^\/sandboxes\/([^/]+)$/.exec(url.pathname);
    if (one !== null && req.method === "DELETE") {
      if (!sandboxes.delete(one[1]!)) return send(res, 404, { message: "sandbox not found" });
      return send(res, 204);
    }
    return send(res, 404, { message: "no route" });
  };

  const server: Server = createServer((req, res) => void handler(req, res));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url: baseUrl,
    apiKey,
    requests,
    sandboxes,
    inject: (entry) => void injected.push(entry),
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await jail.dispose();
    }
  };
}
