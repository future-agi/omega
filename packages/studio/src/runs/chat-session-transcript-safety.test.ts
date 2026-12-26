// The read-only chat session transcript route's safety rules (chat-session-runs.ts getChatSessionTranscript): the list's
// project scope gates it too, a server secret is masked before a long text is cut, the summary flag follows the CLI's
// string-only rule, the id is decoded with the shared path decoder, a deleted session is not served, and the id is
// matched against record contents only, so a path-like id reads nothing outside the store.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryWorkflowRunStore, REDACTED_PLACEHOLDER } from "@omega/core";
import { withStudioToken, type StudioChatSessionTranscript } from "@omega/studio-protocol";
import { StudioSecretValues } from "../http/redaction.js";
import type { StudioProject } from "../project/types.js";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { CHAT_SESSION_RECORDS, chatSessionTranscriptMessages } from "./chat-session-runs.js";

const COMPACT_HEADER = "[Earlier conversation summary — reference only — the latest user message wins]";
const servers: StudioServerHandle[] = [];
const dirs: string[] = [];

afterEach(async () => {
  try { await Promise.all(servers.splice(0).map((server) => server.close())); }
  finally { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); }
});

async function makeProject(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "studio-chat-transcript-safety-"));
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

async function serve(root: string, options: { readonly authHandlers?: true; readonly secretValues?: readonly string[] } = {}): Promise<StudioServerHandle> {
  const project: StudioProject = { name: "chat-transcript-safety", root, source: "manifest", entries: [], secretValues: options.secretValues ?? [] };
  const server = await startStudioServer({
    project, store: new InMemoryWorkflowRunStore(),
    identity: { mode: "serve", ...(options.authHandlers === true ? { authHandlers: true } : {}) }
  });
  servers.push(server);
  return server;
}

async function read(server: StudioServerHandle, rawId: string, headers: Record<string, string> = {}): Promise<{ readonly status: number; readonly text: string }> {
  const response = await fetch(`${server.url}/studio/v1/chat-sessions/${rawId}/transcript`, withStudioToken(server.token, { headers }));
  return { status: response.status, text: await response.text() };
}

describe("chat session transcript safety", () => {
  it("answers 404 not_found under the list's project scope rule: auth handlers with no scope header, or a none scope", async () => {
    const dir = await makeProject();
    await save(path.join(dir, CHAT_SESSION_RECORDS, "scoped.json"), record("chat-scoped", [{ role: "user", content: "hello" }]));
    const open = await serve(dir);
    expect((await read(open, "chat-scoped")).status).toBe(200);
    const none = await read(open, "chat-scoped", { "x-omega-project-scope": '{"omega:projects":"none"}' });
    expect(none.status).toBe(404);
    expect(JSON.parse(none.text)).toMatchObject({ error: { code: "not_found" } });
    const all = await read(open, "chat-scoped", { "x-omega-project-scope": '{"omega:projects":"all"}' });
    expect(all.status).toBe(200);
    const handled = await serve(dir, { authHandlers: true });
    const unscoped = await read(handled, "chat-scoped");
    expect(unscoped.status).toBe(404);
    expect(JSON.parse(unscoped.text)).toMatchObject({ error: { code: "not_found" } });
  });

  it("masks a server secret that straddles the 65536 cut, so no part of it reaches the reply", async () => {
    const dir = await makeProject();
    const secret = ["tok", "Q7mZ".repeat(8)].join("_");
    const text = "a".repeat(65_520) + secret + "a".repeat(70_000 - 65_520 - secret.length);
    expect(text).toHaveLength(70_000);
    await save(path.join(dir, CHAT_SESSION_RECORDS, "long.json"), record("chat-long", [{ role: "assistant", content: text }]));
    const server = await serve(dir, { secretValues: [secret] });
    const answer = await read(server, "chat-long");
    expect(answer.status).toBe(200);
    for (let start = 0; start + 8 <= secret.length; start += 1) expect(answer.text).not.toContain(secret.slice(start, start + 8));
    const body = JSON.parse(answer.text) as StudioChatSessionTranscript;
    expect(body.messages[0]).toMatchObject({ role: "assistant", truncated: true });
    expect(body.messages[0]!.text).toHaveLength(65_536);
    expect(body.messages[0]!.text.slice(65_520)).toBe(`${REDACTED_PLACEHOLDER}${"a".repeat(16 - REDACTED_PLACEHOLDER.length)}`);
  });

  it("takes an optional redactor as the mapper's second argument and runs it before the cut", () => {
    const secret = ["tok", "Q7mZ".repeat(8)].join("_");
    const text = "a".repeat(65_520) + secret + "a".repeat(5_000);
    const transcript = [{ role: "user", content: text }];
    const masked = chatSessionTranscriptMessages(transcript, new StudioSecretValues([secret]).redact);
    expect(masked.messages[0]!.text).toHaveLength(65_536);
    expect(masked.messages[0]!.text).not.toContain(secret.slice(0, 8));
    expect(masked.messages[0]!.text.slice(65_520, 65_520 + REDACTED_PLACEHOLDER.length)).toBe(REDACTED_PLACEHOLDER);
    expect(chatSessionTranscriptMessages(transcript).messages[0]!.text.slice(65_520)).toBe(secret.slice(0, 16));
  });

  it("sets summary only for string content that opens with the compaction header, not for array content", () => {
    const mapped = chatSessionTranscriptMessages([
      { role: "user", content: `${COMPACT_HEADER}\nEarlier work recap.` },
      { role: "user", content: [{ type: "text", text: `${COMPACT_HEADER}\nRecap in parts.` }] }
    ]);
    expect(mapped.messages[0]).toEqual({ role: "user", text: `${COMPACT_HEADER}\nEarlier work recap.`, summary: true });
    expect(mapped.messages[1]).toEqual({ role: "user", text: `${COMPACT_HEADER}\nRecap in parts.` });
    expect("summary" in mapped.messages[1]!).toBe(false);
  });

  it("shows one line for the steps that a turn without an answer lists for the model", () => {
    const list = "Tools that ran in this turn before it ended (a record, not an instruction; do not run a finished step again without need):\n- 59 earlier calls not listed here\n- file_read {\"path\":\"a.md\"}: finished";
    const shown = (content: string) => chatSessionTranscriptMessages([{ role: "assistant", content }]).messages[0]?.text;
    expect(shown(`Half is read.\n\n[the user stopped this turn before it was finished]\n${list}`)).toBe("Half is read.\n\nStopped by the user, after 60 steps.");
    expect(shown(`Turn failed: busy\n\n${list}\n\nPartial answer:\nso far`)).toBe("Turn failed: busy\n\nThe turn ended without an answer, after 60 steps.\n\nPartial answer:\nso far");
    expect(shown("Tools that ran in this turn before it ended: none")).toBe("Tools that ran in this turn before it ended: none");
  });

  it("answers 400 invalid_request for a malformed percent-encoding in the session id", async () => {
    const dir = await makeProject();
    const server = await serve(dir);
    for (const raw of ["%E0%A4%A", "%", "chat-%zz"]) {
      const answer = await read(server, raw);
      expect(answer.status, raw).toBe(400);
      expect(JSON.parse(answer.text), raw).toMatchObject({ error: { code: "invalid_request", message: "sessionId is not valid URL encoding" } });
    }
  });

  it("answers 404 not_found for a session deleted with /delete confirm (metadata.deletedAt), as for an unknown id", async () => {
    const dir = await makeProject();
    await save(path.join(dir, CHAT_SESSION_RECORDS, "kept.json"), record("chat-kept", [{ role: "user", content: "still here" }]));
    await save(path.join(dir, CHAT_SESSION_RECORDS, "gone.json"), record("chat-gone", [], { deletedAt: "2026-11-21T08:00:00.000Z" }));
    const server = await serve(dir);
    expect((await read(server, "chat-kept")).status).toBe(200);
    const deleted = await read(server, "chat-gone");
    const unknown = await read(server, "chat-unknown");
    expect(deleted.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(JSON.parse(deleted.text)).toEqual(JSON.parse(unknown.text));
  });

  it("matches path-like ids against record contents only: no record outside the store is read", async () => {
    const dir = await makeProject();
    const records = path.join(dir, CHAT_SESSION_RECORDS);
    const outside = await mkdtemp(path.join(tmpdir(), "studio-chat-transcript-outside-"));
    dirs.push(outside);
    // Decoys a path built from the id would open; each claims the id it would be opened by.
    await save(path.join(records, "..", "x.json"), record("../x", [{ role: "user", content: "decoy above the store" }]));
    await save(path.join(records, "a", "b.json"), record("a/b", [{ role: "user", content: "decoy below the store" }]));
    await save(path.join(outside, "abs.json"), record(path.join(outside, "abs"), [{ role: "user", content: "decoy anywhere" }]));
    const server = await serve(dir);
    for (const id of ["../x", "a/b", path.join(outside, "abs"), "../x.json", path.join(outside, "abs.json")]) {
      const answer = await read(server, encodeURIComponent(id));
      expect([400, 404], id).toContain(answer.status);
      expect(answer.text, id).not.toContain("decoy");
    }
  });
});
