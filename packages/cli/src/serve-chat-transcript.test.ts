// A saved `omega chat` session's transcript is readable through the real `omega serve` front
// (GET /studio/v1/chat-sessions/{sessionId}/transcript): behind serve's bearer token, with the body the Console reads, a
// malformed id encoding refused as 400, and a deleted or path-like id answered as an unknown one.
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { serveCommand } from "./serve-command.js";

const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));
const SESSION = "chat-33333333-3333-4333-8333-333333333333";
const DELETED = "chat-44444444-4444-4444-8444-444444444444";

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => resolve(typeof address === "object" && address !== null ? address.port : 0));
    });
  });
}

/** One session record as `omega chat` saves it (chat-sessions.v2/records/<durable run id>.json). */
function saveSession(project: string, id: string, transcript: readonly unknown[], metadata: Record<string, unknown> = {}): void {
  const records = path.join(project, ".omega", "chat-sessions.v2", "records");
  mkdirSync(records, { recursive: true });
  writeFileSync(path.join(records, `durable_run_${id}.json`), JSON.stringify({
    id: `durable_run_${id}`, agent: { id: "omega-chat", name: "Omega Chat", model: "echo" }, input: { input: "", sessionId: id, workspaceId: "project" },
    status: "queued", sessionId: id, traceId: `trace_${id}`, createdAt: "2026-11-22T10:00:00.000Z", updatedAt: "2026-11-22T10:04:00.000Z", checkpoints: [],
    metadata: { chatSessionId: id, transcript, chatSessionProtocol: "omega-chat-session-transcript/v0", projectId: "project", ...metadata }
  }));
}

describe("omega serve answers a saved omega chat session's transcript", () => {
  it("the operator reads it through the front; a bad encoding is 400; a deleted or path-like id is 404", { timeout: 90_000 }, async () => {
    const port = await freePort();
    const project = fileURLToPath(new URL(`../.omega/serve-chat-transcript-${port}`, import.meta.url));
    cpSync(FIXTURE, project, { recursive: true });
    saveSession(project, SESSION, [
      { role: "system", content: "agent instructions" },
      { role: "user", content: "what is in the box" },
      { role: "assistant", content: "Looking.", toolCalls: [{ id: "tc-1", name: "read_file", arguments: { path: "box.txt" } }] },
      { role: "tool", content: "tool output" },
      { role: "assistant", content: "A cat." }
    ]);
    saveSession(project, DELETED, [], { deletedAt: "2026-11-22T11:00:00.000Z" });
    const tokenFile = path.join(project, ".omega", "serve", "token");
    const store = path.join(project, ".omega", "serve", "studio.sqlite");
    const lines: string[] = [];
    const stop = new AbortController();
    const running = serveCommand(["--project", project, "--port", String(port), "--store", store, "--token-file", tokenFile, "--create-token-file"],
      { print: (line) => lines.push(line), printError: (line) => lines.push(`ERR ${line}`), stop: stop.signal });
    try {
      const base = `http://127.0.0.1:${port}`;
      let health: Response | undefined;
      for (let attempt = 0; attempt < 300 && health?.status !== 200; attempt += 1) {
        health = await fetch(`${base}/health`).catch(() => undefined);
        if (health?.status !== 200) await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(health?.status, lines.join("\n")).toBe(200);
      const url = (id: string) => `${base}/studio/v1/chat-sessions/${id}/transcript`;
      expect((await fetch(url(SESSION))).status).toBe(401);
      const authorization = `Bearer ${readFileSync(tokenFile, "utf8").trim()}`;
      const answer = await fetch(url(SESSION), { headers: { authorization } });
      const text = await answer.text();
      expect(answer.status, text).toBe(200);
      expect(JSON.parse(text)).toEqual({
        id: SESSION, createdAt: "2026-11-22T10:00:00.000Z", updatedAt: "2026-11-22T10:04:00.000Z", turns: 1, command: `omega chat --session ${SESSION}`,
        messages: [
          { role: "user", text: "what is in the box" },
          { role: "assistant", text: "Looking.", toolCalls: ["read_file"] },
          { role: "assistant", text: "A cat." }
        ],
        omitted: 0
      });
      expect(text).not.toContain("agent instructions");
      expect(text).not.toContain("box.txt");
      expect(text).not.toContain(project);
      const malformed = await fetch(url("%E0%A4%A"), { headers: { authorization } });
      expect(malformed.status).toBe(400);
      expect(await malformed.json()).toMatchObject({ error: { code: "invalid_request" } });
      for (const id of [DELETED, "chat-unknown", encodeURIComponent("../records/x"), encodeURIComponent("a/b"), encodeURIComponent(path.join(project, "x"))]) {
        const missing = await fetch(url(id), { headers: { authorization } });
        expect(missing.status, id).toBe(404);
        expect(await missing.json(), id).toMatchObject({ error: { code: "not_found" } });
      }
    } finally {
      stop.abort();
      await running;
      rmSync(project, { recursive: true, force: true });
    }
  });
});
