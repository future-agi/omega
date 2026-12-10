// Read-only transcript retrieval for saved `omega chat` sessions under `omega serve`
// (`GET /studio/v1/chat-sessions/{sessionId}/transcript`, chat-session-runs.ts).
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryWorkflowRunStore, REDACTED_PLACEHOLDER } from "@omega/core";
import { StudioProtocolError, withStudioToken, type StudioChatSessionTranscript } from "@omega/studio-protocol";
import { StudioSecretValues } from "../http/redaction.js";
import { createStudioReply } from "../http/reply.js";
import type { StudioProject } from "../project/types.js";
import { STUDIO_ROUTES } from "../routes/index.js";
import type { StudioRouteContext } from "../routes/route.js";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import {
  CHAT_SESSION_RECORD_MAX_BYTES,
  CHAT_SESSION_RECORDS,
  chatSessionTranscriptMessages,
  chatSessionTranscriptRoute,
  readChatSessionTranscript
} from "./chat-session-runs.js";

const COMPACT_HEADER = "[Earlier conversation summary — reference only — the latest user message wins]";

const servers: StudioServerHandle[] = [];
const dirs: string[] = [];

afterEach(async () => {
  try {
    await Promise.all(servers.splice(0).map((server) => server.close()));
  } finally {
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  }
});

async function makeProject(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "studio-chat-transcript-"));
  dirs.push(dir);
  await mkdir(path.join(dir, CHAT_SESSION_RECORDS), { recursive: true });
  return dir;
}

async function writeRecord(projectRoot: string, fileName: string, record: unknown): Promise<void> {
  await writeFile(path.join(projectRoot, CHAT_SESSION_RECORDS, fileName), JSON.stringify(record), "utf8");
}

function makeRecord(id: string, transcript: readonly unknown[], createdAt = "2026-11-20T10:00:00.000Z", updatedAt = "2026-11-20T10:05:00.000Z") {
  return {
    id: `durable_run_${id}`,
    createdAt,
    updatedAt,
    metadata: { chatSessionId: id, transcript }
  };
}

async function invokeRoute(options: {
  readonly root: string;
  readonly sessionId: string;
  readonly mode?: "serve" | "dev";
  readonly threadScope?: string;
  readonly secrets?: readonly string[];
}): Promise<{ readonly status: number; readonly body: string }> {
  let status = 0;
  let body = "";
  const res = {
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    writeHead: (code: number) => { status = code; return res; },
    end: (chunk: string) => { body = chunk; return res; }
  } as unknown as ServerResponse;
  const secrets = new StudioSecretValues(options.secrets ?? []);
  const reply = createStudioReply(res, secrets.redact);
  const headers: Record<string, string> = {};
  const rawHeaders: string[] = [];
  if (options.threadScope !== undefined) {
    headers["x-omega-thread-scope"] = options.threadScope;
    rawHeaders.push("x-omega-thread-scope", options.threadScope);
  }
  const req = { headers, rawHeaders } as unknown as IncomingMessage;
  const context = {
    req,
    res,
    url: new URL(`http://127.0.0.1/studio/v1/chat-sessions/${encodeURIComponent(options.sessionId)}/transcript`),
    params: { sessionId: options.sessionId },
    reply,
    state: {
      identity: { mode: options.mode ?? "serve" },
      project: { root: options.root }
    }
  } as unknown as StudioRouteContext;
  await chatSessionTranscriptRoute.handle(context);
  return { status, body };
}

async function startServe(projectRoot: string, options: {
  readonly mode?: "serve" | "dev";
  readonly secretValues?: readonly string[];
} = {}): Promise<StudioServerHandle> {
  const project: StudioProject = {
    name: "chat-transcript-test",
    root: projectRoot,
    source: "manifest",
    entries: [],
    secretValues: options.secretValues ?? []
  };
  const server = await startStudioServer({
    project,
    store: new InMemoryWorkflowRunStore(),
    identity: { mode: options.mode ?? "serve" }
  });
  servers.push(server);
  return server;
}

describe("chat session transcript", () => {
  it("returns user and assistant texts in order, toolCalls names only, and a summary flag", async () => {
    const dir = await makeProject();
    await writeRecord(dir, "session-1.json", makeRecord("chat-1", [
      { role: "user", content: `${COMPACT_HEADER}\nEarlier work recap.` },
      {
        role: "user",
        content: [
          { type: "text", text: "line one" },
          { type: "binary", mimeType: "image/png", data: "AA==" },
          { type: "text", text: "line two" }
        ]
      },
      {
        role: "assistant",
        content: "Checking files.",
        toolCalls: [
          { id: "tc-1", name: "read_file", arguments: { path: "private.txt", note: "arg-secret" } },
          { id: "tc-2", name: "list_dir", arguments: { dir: "." } }
        ]
      },
      { role: "assistant", content: null, toolCalls: [{ id: "tc-3", name: "finish", arguments: {} }] },
      { role: "assistant", content: "All done." }
    ]));

    const transcript: StudioChatSessionTranscript = await readChatSessionTranscript(dir, "chat-1");
    expect(transcript).toEqual({
      id: "chat-1",
      createdAt: "2026-11-20T10:00:00.000Z",
      updatedAt: "2026-11-20T10:05:00.000Z",
      turns: 2,
      command: "omega chat --session chat-1",
      omitted: 0,
      messages: [
        { role: "user", text: `${COMPACT_HEADER}\nEarlier work recap.`, summary: true },
        { role: "user", text: "line one\nline two" },
        { role: "assistant", text: "Checking files.", toolCalls: ["read_file", "list_dir"] },
        { role: "assistant", text: "", toolCalls: ["finish"] },
        { role: "assistant", text: "All done." }
      ]
    });
    expect(JSON.stringify(transcript)).not.toContain("arg-secret");
    expect(JSON.stringify(transcript)).not.toContain("private.txt");
    expect("summary" in transcript.messages[1]!).toBe(false);
    expect("toolCalls" in transcript.messages[4]!).toBe(false);
    expect("truncated" in transcript.messages[4]!).toBe(false);
  });

  it("omits tool, system, and developer entries without counting them", () => {
    const mapped = chatSessionTranscriptMessages([
      { role: "system", content: "system prompt" },
      { role: "developer", content: "developer rule" },
      { role: "user", content: "question" },
      { role: "assistant", content: "calling tool", toolCalls: [{ id: "c1", name: "search", arguments: { q: "x" } }] },
      { role: "tool", toolCallId: "c1", content: "tool output" },
      { role: "assistant", content: "answer" }
    ]);
    expect(mapped).toEqual({
      omitted: 0,
      messages: [
        { role: "user", text: "question" },
        { role: "assistant", text: "calling tool", toolCalls: ["search"] },
        { role: "assistant", text: "answer" }
      ]
    });
  });

  it("throws 404 not_found for an absent session id", async () => {
    const dir = await makeProject();
    await writeRecord(dir, "other.json", makeRecord("chat-other", [{ role: "user", content: "hi" }]));

    const missing = await readChatSessionTranscript(dir, "chat-absent").catch((error: unknown) => error);
    expect(missing).toBeInstanceOf(StudioProtocolError);
    expect(missing).toMatchObject({ code: "not_found", status: 404, message: "chat session not found" });

    const emptyRoot = await mkdtemp(path.join(tmpdir(), "studio-chat-empty-"));
    dirs.push(emptyRoot);
    const noDir = await readChatSessionTranscript(emptyRoot, "chat-absent").catch((error: unknown) => error);
    expect(noDir).toBeInstanceOf(StudioProtocolError);
    expect(noDir).toMatchObject({ code: "not_found", status: 404 });
  });

  it("throws 400 invalid_request for ids with whitespace, control chars, empty text, or excess length", async () => {
    const dir = await makeProject();
    const invalidIds = ["", "bad id", "bad\tid", "bad\nid", "bad\u0000id", "bad\u007fid", "a".repeat(257)];
    for (const badId of invalidIds) {
      const err = await readChatSessionTranscript(dir, badId).catch((error: unknown) => error);
      expect(err, JSON.stringify(badId)).toBeInstanceOf(StudioProtocolError);
      expect(err).toMatchObject({ code: "invalid_request", status: 400, details: { field: "sessionId" } });
    }
    const maxLenErr = await readChatSessionTranscript(dir, "a".repeat(256)).catch((error: unknown) => error);
    expect(maxLenErr).toMatchObject({ code: "not_found", status: 404 });

    for (const badSegment of ["bad%20id", "bad%00id", "%ZZ"]) {
      const err = await invokeRoute({ root: dir, sessionId: badSegment }).catch((error: unknown) => error);
      expect(err, badSegment).toBeInstanceOf(StudioProtocolError);
      expect(err).toMatchObject({ code: "invalid_request", status: 400, details: { field: "sessionId" } });
    }
  });

  it("skips a record file larger than the size cap", async () => {
    const dir = await makeProject();
    const oversizedPayload = "a".repeat(CHAT_SESSION_RECORD_MAX_BYTES);
    await writeRecord(dir, "oversized.json", makeRecord("chat-oversized", [{ role: "user", content: oversizedPayload }]));
    await writeRecord(dir, "normal.json", makeRecord("chat-normal", [{ role: "user", content: "ok" }]));
    await mkdir(path.join(dir, CHAT_SESSION_RECORDS, "folder.json"), { recursive: true });
    await writeFile(path.join(dir, CHAT_SESSION_RECORDS, "ignored.txt"), JSON.stringify(makeRecord("chat-txt", [{ role: "user", content: "x" }])), "utf8");

    const oversized = await readChatSessionTranscript(dir, "chat-oversized").catch((error: unknown) => error);
    expect(oversized).toBeInstanceOf(StudioProtocolError);
    expect(oversized).toMatchObject({ code: "not_found", status: 404 });

    const ignored = await readChatSessionTranscript(dir, "chat-txt").catch((error: unknown) => error);
    expect(ignored).toBeInstanceOf(StudioProtocolError);
    expect(ignored).toMatchObject({ code: "not_found", status: 404 });

    const normal = await readChatSessionTranscript(dir, "chat-normal");
    expect(normal.id).toBe("chat-normal");
  });

  it("returns the last 500 kept messages with omitted 100 for a 600-message transcript", async () => {
    const dir = await makeProject();
    const entries: unknown[] = [{ role: "system", content: "sys" }];
    for (let index = 0; index < 600; index += 1) {
      entries.push({ role: index % 2 === 0 ? "user" : "assistant", content: `msg-${index}` });
      if (index % 20 === 0) entries.push({ role: "tool", toolCallId: `t-${index}`, content: `tool-${index}` });
    }
    await writeRecord(dir, "long.json", makeRecord("chat-long", entries));

    const transcript = await readChatSessionTranscript(dir, "chat-long");
    expect(transcript.turns).toBe(300);
    expect(transcript.omitted).toBe(100);
    expect(transcript.messages).toHaveLength(500);
    expect(transcript.messages[0]).toEqual({ role: "user", text: "msg-100" });
    expect(transcript.messages[499]).toEqual({ role: "assistant", text: "msg-599" });
  });

  it("cuts over-long message text at 65536 UTF-16 units with truncated true", () => {
    const exact = "a".repeat(65_536);
    const over = "b".repeat(65_537) + "extra";
    const mapped = chatSessionTranscriptMessages([
      { role: "user", content: exact },
      { role: "assistant", content: over }
    ]);
    expect(mapped.omitted).toBe(0);
    expect(mapped.messages[0]).toEqual({ role: "user", text: exact });
    expect("truncated" in mapped.messages[0]!).toBe(false);
    expect(mapped.messages[1]).toEqual({ role: "assistant", text: "b".repeat(65_536), truncated: true });
  });

  it("answers 404 for a non-serve identity or a thread-scoped request", async () => {
    const dir = await makeProject();
    await writeRecord(dir, "chat-1.json", makeRecord("chat-1", [{ role: "user", content: "hello" }]));

    expect(STUDIO_ROUTES.at(-1)).toBe(chatSessionTranscriptRoute);
    expect(chatSessionTranscriptRoute).toMatchObject({
      method: "GET",
      path: "/studio/v1/chat-sessions/{sessionId}/transcript",
      group: "api",
      operationId: "getChatSessionTranscript"
    });

    const devErr = await invokeRoute({ root: dir, sessionId: "chat-1", mode: "dev" }).catch((error: unknown) => error);
    expect(devErr).toBeInstanceOf(StudioProtocolError);
    expect(devErr).toMatchObject({ code: "not_found", status: 404 });

    const scopedErr = await invokeRoute({ root: dir, sessionId: "chat-1", mode: "serve", threadScope: '{"owner":"alice"}' }).catch((error: unknown) => error);
    expect(scopedErr).toBeInstanceOf(StudioProtocolError);
    expect(scopedErr).toMatchObject({ code: "not_found", status: 404 });

    const emptyScopeErr = await invokeRoute({ root: dir, sessionId: "chat-1", mode: "serve", threadScope: "{}" }).catch((error: unknown) => error);
    expect(emptyScopeErr).toBeInstanceOf(StudioProtocolError);
    expect(emptyScopeErr).toMatchObject({ code: "not_found", status: 404 });

    const devServer = await startServe(dir, { mode: "dev" });
    const devResp = await fetch(`${devServer.url}/studio/v1/chat-sessions/chat-1/transcript`, withStudioToken(devServer.token));
    expect(devResp.status).toBe(404);
    expect(await devResp.json()).toMatchObject({ error: { code: "not_found" } });

    const serveServer = await startServe(dir, { mode: "serve" });
    const unauth = await fetch(`${serveServer.url}/studio/v1/chat-sessions/chat-1/transcript`);
    expect(unauth.status).toBe(401);

    const scopedResp = await fetch(
      `${serveServer.url}/studio/v1/chat-sessions/chat-1/transcript`,
      withStudioToken(serveServer.token, { headers: { "x-omega-thread-scope": '{"owner":"alice"}' } })
    );
    expect(scopedResp.status).toBe(404);
    expect(await scopedResp.json()).toMatchObject({ error: { code: "not_found" } });
  });

  it("masks a server secret through the route handler and reply redaction", async () => {
    const dir = await makeProject();
    const secret = "tok" + "_" + "x".repeat(24);
    await writeRecord(dir, "secret.json", makeRecord("chat-secret", [
      { role: "user", content: `value ${secret}` },
      { role: "assistant", content: `echo ${secret}` }
    ]));

    const direct = await invokeRoute({ root: dir, sessionId: "chat-secret", mode: "serve", secrets: [secret] });
    expect(direct.status).toBe(200);
    expect(direct.body).not.toContain(secret);
    expect(direct.body).toContain(REDACTED_PLACEHOLDER);
    const directParsed = JSON.parse(direct.body) as StudioChatSessionTranscript;
    expect(directParsed.messages).toEqual([
      { role: "user", text: `value ${REDACTED_PLACEHOLDER}` },
      { role: "assistant", text: `echo ${REDACTED_PLACEHOLDER}` }
    ]);

    const server = await startServe(dir, { mode: "serve", secretValues: [secret] });
    const response = await fetch(`${server.url}/studio/v1/chat-sessions/chat-secret/transcript`, withStudioToken(server.token));
    expect(response.status).toBe(200);
    const rawBody = await response.text();
    expect(rawBody).not.toContain(secret);
    expect(rawBody).toContain(REDACTED_PLACEHOLDER);
    const parsed = JSON.parse(rawBody) as StudioChatSessionTranscript;
    expect(parsed.messages).toEqual([
      { role: "user", text: `value ${REDACTED_PLACEHOLDER}` },
      { role: "assistant", text: `echo ${REDACTED_PLACEHOLDER}` }
    ]);
  });
});
