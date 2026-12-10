// GET /studio/v1/runs/{runId}/files/{index} takes the 20 MiB cap on the bytes it sends, after masking. A run of 20 MiB is too
// slow to store in a test (over a minute), so the reply is wrapped: it records the limit the route gives, and can lower the cap
// so a small file whose masking grows it shows the refusal through the real server. Real HTTP, runner and SQLite; no model.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CHANNEL_FILE_MAX_BYTES } from "@omega/core/run-output-files";
import { createOmega, defineWorkflow, inputStep, outputStep, tool, toolStep, InMemoryTraceSink, REDACTED_PLACEHOLDER } from "@omega/core";
import { protocolErrorBody, StudioClient } from "@omega/studio-protocol";
import type { StudioProject } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import type { StudioBytesLimit } from "../http/reply.js";

const seen: Array<StudioBytesLimit | undefined> = [];
let lowered: number | undefined;
vi.mock("../http/reply.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../http/reply.js")>();
  return {
    ...original,
    createStudioReply: (...args: Parameters<typeof original.createStudioReply>) => {
      const reply = original.createStudioReply(...args);
      const bytes = reply.bytes;
      return Object.assign(reply, {
        bytes: (status: number, body: Uint8Array, headers: Record<string, string>, limit?: StudioBytesLimit) => {
          seen.push(limit);
          bytes(status, body, headers, limit === undefined || lowered === undefined ? limit : { ...limit, maxBytes: lowered });
        }
      });
    }
  };
});

// A manifest value at the length floor: its mask (REDACTED_PLACEHOLDER) is longer than it, so masking grows a body that holds it.
const FLOOR_VALUE = "k3Q9mZ7w";
const TEXT = Buffer.from(`a=${FLOOR_VALUE}\nb=${FLOOR_VALUE}\n`);
const MASKED = `a=${REDACTED_PLACEHOLDER}\nb=${REDACTED_PLACEHOLDER}\n`;

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { seen.length = 0; lowered = undefined; for (const close of cleanups.splice(0).reverse()) await close(); });

async function start() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-run-files-cap-"));
  const app = createOmega({ providers: [], trace: new InMemoryTraceSink() });
  const definition = defineWorkflow({
    id: "grown", name: "grown", steps: [inputStep("input"), toolStep("make", tool({ name: "make-grown", description: "Fixed output.", inputSchema: { type: "object", additionalProperties: true },
      execute: async () => [{ type: "file", data: TEXT.toString("base64"), mimeType: "text/plain", filename: "grown.txt" }] }), { arguments: {} }), outputStep("final")]
  });
  const project: StudioProject = {
    name: "run-files-cap", root: dir, source: "manifest", secretValues: [FLOOR_VALUE],
    entries: [{ id: "grown", kind: "workflow", label: "grown", source: { module: "./grown.ts", export: "workflow" },
      body: { workflow: definition.workflow, agents: [], tools: [], fixture: { workflow: definition.workflow, app, definition } } }]
  };
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({ project, devStore });
  cleanups.push(async () => { await server.close(); devStore.close(); await rm(dir, { recursive: true, force: true }); });
  const run = await new StudioClient({ baseUrl: server.url, token: server.token }).run({ entry: "grown", input: "go" });
  const get = (suffix: string) => fetch(`${server.url}/studio/v1/runs/${encodeURIComponent(run.id)}/${suffix}`, { headers: { authorization: `Bearer ${server.token}` } });
  return { get };
}

describe("getRunFile size cap after masking", { timeout: 40_000 }, () => {
  it("gives the reply the 20 MiB cap with the listing's too_large refusal, and serves a file the masking keeps under it", async () => {
    const f = await start();
    const response = await f.get("files/0");
    expect([response.status, await response.text()]).toEqual([200, MASKED]);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.maxBytes).toBe(CHANNEL_FILE_MAX_BYTES);
    expect(protocolErrorBody(seen[0]!.refusal())).toEqual({ error: { code: "run_file_not_served",
      message: "File 0 of this run is not served: it is larger than 20 MiB (limit 20971520 bytes).", details: { index: 0, reason: "too_large", limitBytes: CHANNEL_FILE_MAX_BYTES } } });
  });

  it("refuses a file under the cap that masking grows past it, with nothing of the file or its headers sent", async () => {
    const f = await start();
    // The cap lowered to the file's own size: the bytes as stored fit, the masked bytes do not.
    lowered = TEXT.byteLength;
    expect(Buffer.byteLength(MASKED)).toBeGreaterThan(lowered);
    const response = await f.get("files/0");
    const text = await response.text();
    expect([response.status, response.headers.get("content-type")]).toEqual([404, "application/json; charset=utf-8"]);
    expect(response.headers.get("content-disposition")).toBeNull();
    expect(response.headers.get("content-length")).toBe(String(Buffer.byteLength(text)));
    expect(JSON.parse(text)).toEqual({ error: { code: "run_file_not_served", message: "File 0 of this run is not served: it is larger than 20 MiB (limit 20971520 bytes).",
      details: { index: 0, reason: "too_large", limitBytes: CHANNEL_FILE_MAX_BYTES } } });
    expect(text).not.toContain(FLOOR_VALUE);
    // Masked to exactly the cap, it is sent.
    lowered = Buffer.byteLength(MASKED);
    const exact = await f.get("files/0");
    expect([exact.status, await exact.text()]).toEqual([200, MASKED]);
  });
});
