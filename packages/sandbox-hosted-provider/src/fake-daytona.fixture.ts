/**
 * Test fixture: a Daytona look-alike on localhost. It speaks the same REST shapes the backend uses
 * (control plane + toolbox), checks the bearer token, and EXECUTES commands with a local `sh` inside
 * a throwaway HOME, so the conformance kit runs against real behaviour with no key and no network.
 * 
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname } from "node:path";
import { createJail } from "./fake-jail.fixture.js";

export interface RecordedRequest {
  readonly method: string;
  readonly path: string;
  readonly authorization: string | undefined;
  readonly body: string;
}

export interface Injected {
  readonly pattern: RegExp;
  readonly status: number;
  readonly body?: string;
}

export interface FakeDaytona {
  readonly url: string;
  readonly apiKey: string;
  readonly requests: RecordedRequest[];
  readonly sandboxes: Map<string, { state: string; createBody: Record<string, unknown> }>;
  /** Fail the next request whose `METHOD path` matches. */
  inject(entry: Injected): void;
  /** Number of polls that answer `creating` before the sandbox turns `started`. */
  setCreatingPolls(count: number): void;
  close(): Promise<void>;
}

export async function startFakeDaytona(apiKey = "fake-daytona-key"): Promise<FakeDaytona> {
  const jail = await createJail("omega-fake-daytona-");
  const requests: RecordedRequest[] = [];
  const sandboxes = new Map<string, { state: string; createBody: Record<string, unknown> }>();
  const injected: Injected[] = [];
  let creatingPolls = 0;
  let polls = 0;
  let counter = 0;
  let baseUrl = "";

  const send = (res: ServerResponse, status: number, body?: unknown, type = "application/json"): void => {
    res.writeHead(status, { "Content-Type": type });
    res.end(body === undefined ? undefined : typeof body === "string" || body instanceof Uint8Array ? body : JSON.stringify(body));
  };

  const handler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks);
    const url = new URL(req.url ?? "/", baseUrl);
    const path = url.pathname;
    requests.push({ method: req.method ?? "", path, authorization: req.headers.authorization, body: req.headers["content-type"]?.includes("json") ? raw.toString("utf8") : `<${raw.length} bytes>` });
    if (req.headers.authorization !== `Bearer ${apiKey}`) return send(res, 401, { message: "Unauthorized" });
    const hit = injected.findIndex((entry) => entry.pattern.test(`${req.method} ${path}`));
    if (hit >= 0) {
      const [entry] = injected.splice(hit, 1);
      return send(res, entry!.status, entry!.body ?? { message: "injected failure" });
    }
    if (req.method === "POST" && path === "/api/sandbox") {
      counter += 1;
      const id = `sbx-fake-${counter}`;
      sandboxes.set(id, { state: "creating", createBody: JSON.parse(raw.toString("utf8")) as Record<string, unknown> });
      polls = 0;
      return send(res, 200, { id, state: "creating", toolboxProxyUrl: `${baseUrl}/toolbox` });
    }
    const one = /^\/api\/sandbox\/([^/]+)$/.exec(path);
    if (one !== null) {
      const sandbox = sandboxes.get(one[1]!);
      if (sandbox === undefined) return send(res, 404, { message: "Sandbox not found" });
      if (req.method === "DELETE") {
        sandboxes.delete(one[1]!);
        return send(res, 200, {});
      }
      polls += 1;
      if (polls > creatingPolls) sandbox.state = "started";
      return send(res, 200, { id: one[1], state: sandbox.state });
    }
    const tool = /^\/toolbox\/([^/]+)(\/.*)$/.exec(path);
    if (tool !== null) {
      if (!sandboxes.has(tool[1]!)) return send(res, 404, { message: "Sandbox not found" });
      if (req.method === "POST" && tool[2] === "/process/execute") {
        const request = JSON.parse(raw.toString("utf8")) as { command: string; envs?: Record<string, string>; timeout?: number };
        const done = await jail.run(request.command, request.envs, request.timeout ?? 10);
        return send(res, 200, { exitCode: done.exitCode, result: done.stdout + done.stderr });
      }
      const file = url.searchParams.get("path") ?? "";
      if (req.method === "POST" && tool[2] === "/files/upload-v2") {
        const text = raw.toString("latin1");
        const start = text.indexOf("\r\n\r\n") + 4;
        const end = text.lastIndexOf("\r\n--");
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, raw.subarray(start, end));
        return send(res, 200, {});
      }
      if (req.method === "GET" && tool[2] === "/files/download") {
        try {
          return send(res, 200, await readFile(file), "application/octet-stream");
        } catch {
          return send(res, 404, { message: "file not found" });
        }
      }
    }
    return send(res, 404, { message: `no route ${req.method} ${path}` });
  };

  const server: Server = createServer((req, res) => void handler(req, res));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url: `${baseUrl}/api`,
    apiKey,
    requests,
    sandboxes,
    inject: (entry) => void injected.push(entry),
    setCreatingPolls: (count) => void (creatingPolls = count),
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await jail.dispose();
    }
  };
}
