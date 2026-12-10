// A run request is read with Studio's request limit (200,000 bytes by default). In omega serve, the channel mounts reach
// Studio on its private port and may carry inline media, so a serve can set `trustedRunBodyBytes`: a run-create request
// that carries the trusted header (set only by the serve's own channel clients; the front strips it) is read with that
// larger limit. Every other request, and every other route, keeps the default limit.
import { randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type { AgentWorkflow } from "@omega/core";
import { withStudioToken } from "@omega/studio-protocol";
import { readBody } from "../http/body.js";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import type { StudioProject } from "../project/types.js";

const TOKEN = "studio_unit_test_token_00000000000000000000";
const HEADER = "x-omega-run-body-limit";
const MiB = 1024 * 1024;
const LIMIT = 16 * MiB;
const echo: AgentWorkflow = {
  id: "echo", name: "Echo", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "final", kind: "output" }], edges: [{ id: "input-final", source: "input", target: "final" }]
};
const ROOT = mkdtempSync(path.join(tmpdir(), "studio-run-body-"));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));
const project: StudioProject = {
  name: "run-body", root: ROOT, source: "manifest", secretValues: [],
  entries: [{ id: "echo", kind: "workflow", label: "Echo", source: { module: "./echo.ts", export: "workflow" },
    inputSchema: { type: "object" }, body: { workflow: echo, agents: [], tools: [], fixture: { workflow: echo } } }]
};
const servers: StudioServerHandle[] = [];
const stores: StudioDevStore[] = [];
afterEach(async () => {
  try { await Promise.all(servers.splice(0).map((server) => server.close())); } finally { for (const store of stores.splice(0)) store.close(); }
});
async function start(options: Record<string, unknown> = {}): Promise<StudioServerHandle> {
  const devStore = await StudioDevStore.open({ location: path.join(mkdtempSync(path.join(ROOT, "store-")), "runs.sqlite") });
  stores.push(devStore);
  const server = await startStudioServer({ token: TOKEN, project, devStore, ...options } as Parameters<typeof startStudioServer>[0]);
  servers.push(server);
  return server;
}
const serve = (extra: Record<string, unknown> = {}) => start({ identity: { mode: "serve" }, trustedRunBodyBytes: LIMIT, ...extra });

/** Base64 text of about `bytes` bytes that looks like image data (a PNG header, then random bytes). */
const base64Of = (bytes: number): string => Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), randomBytes(Math.floor(bytes * 3 / 4))]).toString("base64");

/** A run request whose input is one inline image part of about `bytes` bytes of base64. */
const imageRun = (bytes: number) => JSON.stringify({ input: { parts: [{ type: "image", mimeType: "image/png", data: base64Of(bytes) }] } });
async function post(server: StudioServerHandle, route: string, body: string, headers: Record<string, string> = {}) {
  return globalThis.fetch(`${server.url}${route}`, withStudioToken(TOKEN, { method: "POST", headers: { "content-type": "application/json", ...headers }, body }));
}

describe("run request body limit", () => {
  it("reads a 1 MiB and a 9 MiB inline image run from a trusted caller and starts the run", async () => {
    const server = await serve();
    for (const size of [1 * MiB, 9 * MiB]) {
      const response = await post(server, "/studio/v1/runs", imageRun(size), { [HEADER]: "1", prefer: "respond-async", "x-omega-preset-decision": JSON.stringify([{ id: null, readable: true }]) });
      expect([response.status, (await response.text()).slice(0, 120)]).toEqual([202, expect.any(String)]);
    }
    // Starting a run with a 9 MiB input takes about 30 s inside Studio after the body is read (the body read itself takes about 100 ms).
  }, 180_000);

  it("refuses a body over the trusted limit with 413 and starts no run", async () => {
    const server = await serve({ trustedRunBodyBytes: 2 * MiB });
    const before = await (await globalThis.fetch(`${server.url}/studio/v1/runs`, withStudioToken(TOKEN))).json() as { runs?: unknown[]; items?: unknown[] };
    const response = await post(server, "/studio/v1/runs", imageRun(3 * MiB), { [HEADER]: "1" });
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ error: { code: "body_too_large" } });
    const after = await (await globalThis.fetch(`${server.url}/studio/v1/runs`, withStudioToken(TOKEN))).json() as { runs?: unknown[]; items?: unknown[] };
    expect(after).toEqual(before);
  });

  it("keeps the default limit without the trusted header, with 413 exactly as before", async () => {
    const server = await serve();
    const response = await post(server, "/studio/v1/runs", imageRun(250_000));
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ error: { code: "body_too_large", message: "request body exceeds 200000 bytes" } });
  });

  it("ignores the trusted header when the server sets no trusted limit, outside serve, or when it is repeated or not 1", async () => {
    const plain = await start({ identity: { mode: "serve" } });
    const dev = await start({ trustedRunBodyBytes: LIMIT });
    const checks: Array<[StudioServerHandle, Record<string, string>]> = [
      [plain, { [HEADER]: "1" }], [dev, { [HEADER]: "1" }], [await serve(), { [HEADER]: "yes" }], [await serve(), { [HEADER]: "1, 1" }]
    ];
    for (const [server, headers] of checks) expect((await post(server, "/studio/v1/runs", imageRun(250_000), headers)).status).toBe(413);
  });

  it("gives the larger limit only to run creation, not to other routes", async () => {
    const server = await serve();
    for (const route of ["/studio/v1/threads", "/studio/v1/runs/batch", "/studio/v1/experiments"]) {
      expect((await post(server, route, JSON.stringify({ pad: "A".repeat(250_000) }), { [HEADER]: "1" })).status).toBe(413);
    }
  });

  it("refuses an invalid trusted limit when the server starts", async () => {
    for (const value of [0, -1, 1.5, "64"]) await expect(serve({ trustedRunBodyBytes: value })).rejects.toThrow(/trustedRunBodyBytes/);
  });

  it("stops reading a body that declares more than its limit before taking any data", async () => {
    const request = Object.assign(Readable.from([]), { headers: { "content-length": String(70 * MiB) } });
    let resumed = false;
    request.resume = () => { resumed = true; return request; };
    await expect(readBody(request as never, LIMIT)).rejects.toMatchObject({ status: 413 });
    expect(resumed).toBe(true);
    expect(request.listenerCount("data")).toBe(0);
  });

  it("cuts off a streamed 70 MiB body at its limit without building the whole body", async () => {
    const chunk = Buffer.alloc(MiB, 97);
    let pulled = 0;
    const request = Object.assign(new Readable({ read() { pulled += 1; this.push(pulled <= 70 ? chunk : null); } }), { headers: {} });
    const concat = vi.spyOn(Buffer, "concat");
    try {
      await expect(readBody(request as never, LIMIT)).rejects.toMatchObject({ status: 413 });
      expect(concat).not.toHaveBeenCalled();
      expect(request.listenerCount("data")).toBe(0);
    } finally { concat.mockRestore(); }
  });
});
