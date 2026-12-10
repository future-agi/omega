// The read-only chat session transcript route reloads the reply's shared secret masks before masking and cutting
// over-long message text at 65536 UTF-16 units, so a secret introduced at reload that straddles the cut leaves no
// piece in the response body.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryWorkflowRunStore, REDACTED_PLACEHOLDER } from "@omega/core";
import { withStudioToken, type StudioChatSessionTranscript } from "@omega/studio-protocol";
import { StudioSecretValues } from "../http/redaction.js";
import { createStudioReply } from "../http/reply.js";
import type { StudioProject } from "../project/types.js";
import type { StudioRouteContext } from "../routes/route.js";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import type { StudioSharedMasks } from "./postgres-secret-masks.js";
import { CHAT_SESSION_RECORDS, chatSessionTranscriptRoute } from "./chat-session-runs.js";

const servers: StudioServerHandle[] = [];
const stores: StudioDevStore[] = [];
const dirs: string[] = [];

afterEach(async () => {
  try {
    await Promise.all(servers.splice(0).map((server) => server.close()));
  } finally {
    for (const store of stores.splice(0)) store.close();
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  }
});

async function makeProject(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "studio-chat-transcript-reload-"));
  dirs.push(dir);
  await mkdir(path.join(dir, CHAT_SESSION_RECORDS), { recursive: true });
  return dir;
}

function record(id: string, transcript: readonly unknown[], metadata: Record<string, unknown> = {}) {
  return {
    id: `durable_run_${id}`, createdAt: "2026-11-20T10:00:00.000Z", updatedAt: "2026-11-20T10:05:00.000Z",
    metadata: { chatSessionId: id, transcript, ...metadata }
  };
}

async function save(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(value), "utf8");
}

function makeSharedMasks(initial: readonly string[] = []): {
  readonly masks: StudioSharedMasks;
  addRemote(value: string): void;
  failNext(error: Error): void;
  loads(): number;
} {
  const stored = new Set<string>(initial);
  const exact = new Set<string>();
  let loadCount = 0;
  let failure: Error | undefined;
  const masks: StudioSharedMasks = {
    maskScope: () => "masks:chat-transcript-reload-scope",
    persist(values, exactValues = []) {
      for (const value of values) stored.add(value);
      for (const value of exactValues) exact.add(value);
    },
    barrier: async () => undefined,
    load: async () => {
      loadCount += 1;
      if (failure !== undefined) throw failure;
      return { values: [...stored], exactValues: [...exact], undecryptable: 0 };
    },
    deleteAll: async () => {
      const count = stored.size + exact.size;
      stored.clear();
      exact.clear();
      return count;
    },
    close: async () => undefined
  };
  return {
    masks,
    addRemote: (value: string) => { stored.add(value); },
    failNext: (error: Error) => { failure = error; },
    loads: () => loadCount
  };
}

async function serve(
  root: string,
  options: { readonly secretValues?: readonly string[]; readonly sharedMasks?: StudioSharedMasks } = {}
): Promise<StudioServerHandle> {
  const project: StudioProject = { name: "chat-transcript-reload", root, source: "manifest", entries: [], secretValues: options.secretValues ?? [] };
  if (options.sharedMasks !== undefined) {
    const backing = await StudioDevStore.open({ location: ":memory:", runs: new InMemoryWorkflowRunStore() });
    stores.push(backing);
    const devStore = await StudioDevStore.open({
      location: ":memory:",
      runs: backing.runs,
      runStore: {
        index: backing.records.index,
        events: backing.records.events,
        threads: backing.records.threads,
        idempotency: backing.records.idempotency,
        writeKeys: backing.records.writeKeys,
        notices: backing.records.notices,
        runProjects: backing.runProjects
      }
    });
    stores.push(devStore);
    const server = await startStudioServer({
      project, devStore, sharedMasks: options.sharedMasks, identity: { mode: "serve" }
    });
    servers.push(server);
    return server;
  }
  const server = await startStudioServer({
    project, store: new InMemoryWorkflowRunStore(), identity: { mode: "serve" }
  });
  servers.push(server);
  return server;
}

async function read(server: StudioServerHandle, rawId: string, headers: Record<string, string> = {}): Promise<{ readonly status: number; readonly text: string }> {
  const response = await fetch(`${server.url}/studio/v1/chat-sessions/${rawId}/transcript`, withStudioToken(server.token, { headers }));
  return { status: response.status, text: await response.text() };
}

describe("chat session transcript redactor reload", () => {
  it("omits a secret loaded at the reply reload when its value starts at character 65530 of a 70000-character message", async () => {
    const dir = await makeProject();
    const secret = ["mask", "K9vR".repeat(8)].join("_");
    const text = "a".repeat(65_530) + secret + "a".repeat(70_000 - 65_530 - secret.length);
    expect(text).toHaveLength(70_000);
    await save(path.join(dir, CHAT_SESSION_RECORDS, "reload.json"), record("chat-reload", [{ role: "assistant", content: text }]));

    const shared = makeSharedMasks();
    const server = await serve(dir, { sharedMasks: shared.masks });
    expect(shared.loads()).toBe(1);

    // Added to the shared set after startup, so this server's secret set learns it only at the reply reload.
    shared.addRemote(secret);

    const answer = await read(server, "chat-reload");
    expect(answer.status).toBe(200);
    expect(shared.loads()).toBeGreaterThanOrEqual(2);
    for (let start = 0; start + 6 <= secret.length; start += 1) expect(answer.text).not.toContain(secret.slice(start, start + 6));
    const body = JSON.parse(answer.text) as StudioChatSessionTranscript;
    expect(body.messages[0]).toMatchObject({ role: "assistant", truncated: true });
    expect(body.messages[0]!.text).toHaveLength(65_536);
    expect(body.messages[0]!.text.slice(65_530)).toBe(REDACTED_PLACEHOLDER.slice(0, 6));
  });

  it("masks a secret introduced by the reply reload callback when invoking the route handler directly", async () => {
    const dir = await makeProject();
    const secret = ["sync", "M3nQ".repeat(8)].join("_");
    const text = "a".repeat(65_530) + secret + "a".repeat(70_000 - 65_530 - secret.length);
    expect(text).toHaveLength(70_000);
    await save(path.join(dir, CHAT_SESSION_RECORDS, "direct.json"), record("chat-direct", [{ role: "assistant", content: text }]));

    let status = 0;
    let body = "";
    let finish!: () => void;
    const ended = new Promise<void>((resolve) => { finish = resolve; });
    const rawRes: {
      headersSent: boolean;
      writableEnded: boolean;
      destroyed: boolean;
      writeHead(code: number): unknown;
      end(chunk: string): unknown;
    } = {
      headersSent: false,
      writableEnded: false,
      destroyed: false,
      writeHead(code: number) { status = code; rawRes.headersSent = true; return rawRes; },
      end(chunk: string) { body = chunk; rawRes.writableEnded = true; finish(); return rawRes; }
    };
    const res = rawRes as unknown as ServerResponse;

    const secrets = new StudioSecretValues();
    let reloads = 0;
    const reply = createStudioReply(res, secrets.redact, async () => {
      reloads += 1;
      secrets.add([secret]);
    });
    const req = { headers: {}, rawHeaders: [] } as unknown as IncomingMessage;
    const context = {
      req,
      res,
      url: new URL("http://127.0.0.1/studio/v1/chat-sessions/chat-direct/transcript"),
      params: { sessionId: "chat-direct" },
      reply,
      state: { identity: { mode: "serve" }, project: { root: dir } }
    } as unknown as StudioRouteContext;

    expect(secrets.values()).toEqual([]);
    await chatSessionTranscriptRoute.handle(context);
    await ended;

    expect(reloads).toBeGreaterThanOrEqual(1);
    expect(status).toBe(200);
    for (let start = 0; start + 6 <= secret.length; start += 1) expect(body).not.toContain(secret.slice(start, start + 6));
    const parsed = JSON.parse(body) as StudioChatSessionTranscript;
    expect(parsed.messages[0]).toMatchObject({ role: "assistant", truncated: true });
    expect(parsed.messages[0]!.text).toHaveLength(65_536);
    expect(parsed.messages[0]!.text.slice(65_530)).toBe(REDACTED_PLACEHOLDER.slice(0, 6));
  });

  it("keeps a secret known from server startup masked across the 65536 cut", async () => {
    const dir = await makeProject();
    const secret = ["base", "P4xW".repeat(8)].join("_");
    const text = "a".repeat(65_530) + secret + "a".repeat(70_000 - 65_530 - secret.length);
    expect(text).toHaveLength(70_000);
    await save(path.join(dir, CHAT_SESSION_RECORDS, "known.json"), record("chat-known", [{ role: "assistant", content: text }]));

    const server = await serve(dir, { secretValues: [secret] });
    const answer = await read(server, "chat-known");
    expect(answer.status).toBe(200);
    for (let start = 0; start + 6 <= secret.length; start += 1) expect(answer.text).not.toContain(secret.slice(start, start + 6));
    const body = JSON.parse(answer.text) as StudioChatSessionTranscript;
    expect(body.messages[0]).toMatchObject({ role: "assistant", truncated: true });
    expect(body.messages[0]!.text).toHaveLength(65_536);
    expect(body.messages[0]!.text.slice(65_530)).toBe(REDACTED_PLACEHOLDER.slice(0, 6));
  });

  it("answers 503 storage_unavailable and sends no transcript content when the reply mask reload fails", async () => {
    const dir = await makeProject();
    const secret = ["fail", "T8jL".repeat(8)].join("_");
    const text = "a".repeat(65_530) + secret + "a".repeat(70_000 - 65_530 - secret.length);
    await save(path.join(dir, CHAT_SESSION_RECORDS, "failing.json"), record("chat-failing", [{ role: "assistant", content: text }]));

    const shared = makeSharedMasks();
    const server = await serve(dir, { sharedMasks: shared.masks });
    shared.failNext(new Error("mask store unreachable"));

    const answer = await read(server, "chat-failing");
    expect(answer.status).toBe(503);
    expect(JSON.parse(answer.text)).toMatchObject({ error: { code: "storage_unavailable" } });
    expect(answer.text).not.toContain(secret.slice(0, 6));
    expect(answer.text).not.toContain("mask store unreachable");
  });
});
