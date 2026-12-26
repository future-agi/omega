// A saved `omega chat` session that `omega memory erase --transcripts` erases is not served by the transcript route under
// the real `omega serve` front (GET /studio/v1/chat-sessions/{sessionId}/transcript): before the erase the operator reads
// both sessions; after it the erased session answers 404 not_found with none of its turn text, it leaves the run list, and
// the other user's session is served as before. The erase removes the session's record file (no tombstone row), so the
// route's marker is the missing record. Evidence class: deterministic fixtures through the public CLI entries
// (memoryCommand, serveCommand) on the chat's own session store (ChatSessionStoreV2 written with resolveSessionRecord +
// persistTranscript, as the chat writes it) in a temp project. No network beyond 127.0.0.1, no model. Synthetic data only.
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FileMemoryStore, type AgentSpec, type Message } from "@omega/core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { memoryCommand, type MemoryCommandIo } from "./memory-command.js";
import { persistTranscript, resolveSessionRecord } from "./chat/session-controls.js";
import { ChatSessionStoreV2 } from "./chat/session-store-v2.js";
import { serveCommand } from "./serve-command.js";

// The server notes its first start in the Omega home, so the tests have their own.
const omegaHome = mkdtempSync(path.join(tmpdir(), "omega-serve-transcript-erase-"));
beforeAll(() => { vi.stubEnv("OMEGA_HOME", omegaHome); });
afterAll(() => { vi.unstubAllEnvs(); rmSync(omegaHome, { recursive: true, force: true }); });
const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));
const PROJECT_ID = "synth-erase-route";
const AGENT: AgentSpec = { id: "omega-chat", name: "Omega Chat", instructions: "Chat.", model: "fixture" };
const DANA_SESSION = "dana-erase-1";
const LEE_SESSION = "lee-keep-1";
const DANA_FIRST = "SYNTH-dana-erase-route the locker code is synthetic";
const DANA_SECOND = "SYNTH-dana-erase-route-2 the bike is synthetic too";
const DANA_REPLY = "SYNTH-dana-reply noted the locker";
const LEE_TEXT = "SYNTH-lee-keep-route lee keeps this one";
const QUIET = (): void => undefined;

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => resolve(typeof address === "object" && address !== null ? address.port : 0));
    });
  });
}

function turns(...pairs: ReadonlyArray<readonly [string, string]>): Message[] {
  return pairs.flatMap(([user, assistant]) => [{ role: "user" as const, content: user }, { role: "assistant" as const, content: assistant }]);
}

async function erase(args: readonly string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const out: string[] = [];
  let stderr = "";
  const io: MemoryCommandIo = { stdout: { write: (chunk: string) => out.push(chunk) }, stdin: (async function* () {})() };
  const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => ((stderr += String(chunk)), true));
  try {
    return { code: await memoryCommand(["erase", ...args], io), stdout: out.join(""), stderr };
  } finally {
    spy.mockRestore();
  }
}

describe("a chat session erased by omega memory erase --transcripts is not served by the transcript route", () => {
  it("before the erase both sessions are served; after it the erased one is 404 with none of its text, and the other is served", { timeout: 90_000 }, async () => {
    const port = await freePort();
    const project = fileURLToPath(new URL(`../.omega/serve-chat-transcript-erase-${port}`, import.meta.url));
    cpSync(FIXTURE, project, { recursive: true });
    const sessions = path.join(project, ".omega", "chat-sessions.json");
    const memory = path.join(project, ".omega", "memory.json");
    const receipts = path.join(project, ".omega", "erase-receipts");
    await new FileMemoryStore(memory).put({ scope: "user", ownerId: "dana", content: "Dana record SYNTH-erase-route", tags: [], importance: 0.5, metadata: {} } as Parameters<FileMemoryStore["put"]>[0]);
    const chatStore = new ChatSessionStoreV2(sessions, { notify: QUIET });
    const dana = await resolveSessionRecord(chatStore, AGENT, DANA_SESSION, PROJECT_ID, "dana");
    await persistTranscript(chatStore, dana.id, turns([DANA_FIRST, DANA_REPLY], [DANA_SECOND, "Also noted."]));
    const lee = await resolveSessionRecord(chatStore, AGENT, LEE_SESSION, PROJECT_ID, "lee");
    await persistTranscript(chatStore, lee.id, turns([LEE_TEXT, "Sure."]));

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
      const authorization = `Bearer ${readFileSync(tokenFile, "utf8").trim()}`;
      const transcript = (id: string) => fetch(`${base}/studio/v1/chat-sessions/${id}/transcript`, { headers: { authorization } });
      const listedChatIds = async (): Promise<string[]> => {
        const page = await fetch(`${base}/studio/v1/runs?include=chat`, { headers: { authorization } });
        expect(page.status).toBe(200);
        const body = await page.json() as { runs?: ReadonlyArray<{ id?: unknown }> };
        return (body.runs ?? []).map((item) => String(item.id)).filter((id) => id === DANA_SESSION || id === LEE_SESSION).sort();
      };

      const before = await transcript(DANA_SESSION);
      const beforeText = await before.text();
      expect(before.status, beforeText).toBe(200);
      expect(beforeText).toContain(DANA_FIRST);
      expect(beforeText).toContain(DANA_SECOND);
      expect((await transcript(LEE_SESSION)).status).toBe(200);
      expect(await listedChatIds()).toEqual([DANA_SESSION, LEE_SESSION]);

      const result = await erase(["--user", "dana", "--transcripts", "--store", memory, "--session-store", sessions, "--receipt-dir", receipts]);
      expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);
      expect(result.stdout).toContain("1 chat session");

      const after = await transcript(DANA_SESSION);
      const afterText = await after.text();
      expect(after.status, afterText).toBe(404);
      expect(JSON.parse(afterText)).toMatchObject({ error: { code: "not_found" } });
      for (const text of [DANA_FIRST, DANA_SECOND, DANA_REPLY]) expect(afterText).not.toContain(text);
      expect(await listedChatIds()).toEqual([LEE_SESSION]);

      const kept = await transcript(LEE_SESSION);
      const keptText = await kept.text();
      expect(kept.status, keptText).toBe(200);
      expect(keptText).toContain(LEE_TEXT);
      expect(keptText).not.toContain(DANA_FIRST);
    } finally {
      stop.abort();
      await running;
      rmSync(project, { recursive: true, force: true });
    }
  });
});
