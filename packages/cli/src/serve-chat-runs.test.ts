// A project's saved `omega chat` sessions reach Studio under `omega serve`: the run list Studio's Runs page reads
// (GET /studio/v1/runs?include=chat) lists each one as a read-only run of kind chat from the cli, with the turns `omega runs list`
// prints for it, read from the same chat-sessions.v2/ folder beside the run store. The list stays behind serve's bearer
// token, and a listed session carries no transcript text.
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { runsCommand } from "./runs-command.js";
import { serveCommand } from "./serve-command.js";

const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));
const PRIVATE = "a private question about order 42";

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => resolve(typeof address === "object" && address !== null ? address.port : 0));
    });
  });
}

/** One session record as `omega chat` saves it (chat-sessions.v2/records/<durable run id>.json), with `turns` user turns. */
function saveSession(project: string, id: string, turns: number, createdAt: string, updatedAt: string): void {
  const records = path.join(project, ".omega", "chat-sessions.v2", "records");
  mkdirSync(records, { recursive: true });
  const transcript = Array.from({ length: turns }, (_, index) => [
    { role: "user", content: `${PRIVATE} (${index + 1})` }, { role: "assistant", content: `Echo: ${PRIVATE} (${index + 1})` }
  ]).flat();
  writeFileSync(path.join(records, `durable_run_${id}.json`), JSON.stringify({
    id: `durable_run_${id}`, agent: { id: "omega-chat", name: "Omega Chat", model: "echo" }, input: { input: "", sessionId: id, workspaceId: "project" },
    status: "queued", sessionId: id, traceId: `trace_${id}`, createdAt, updatedAt, checkpoints: [],
    metadata: { chatSessionId: id, transcript, chatSessionProtocol: "omega-chat-session-transcript/v0", projectId: "project" }
  }));
}

describe("omega serve lists the project's saved omega chat sessions as runs", () => {
  it("GET /studio/v1/runs?include=chat carries each session (kind chat, source cli) with the turns omega runs list prints", { timeout: 90_000 }, async () => {
    const port = await freePort();
    const project = fileURLToPath(new URL(`../.omega/serve-chat-runs-${port}`, import.meta.url));
    cpSync(FIXTURE, project, { recursive: true });
    saveSession(project, "chat-11111111-1111-4111-8111-111111111111", 1, "2026-11-20T10:00:00.000Z", "2026-11-20T10:00:05.000Z");
    saveSession(project, "chat-22222222-2222-4222-8222-222222222222", 3, "2026-11-21T09:00:00.000Z", "2026-11-21T09:10:00.000Z");
    const tokenFile = path.join(project, ".omega", "serve", "token");
    const store = path.join(project, ".omega", "serve", "studio.sqlite");
    // The CLI's own numbers for the same folder: one row per session, with its user turns.
    let printed = "";
    expect(await runsCommand(["list", "--run-store", path.join(project, ".omega", "runs.json")], { stdout: (text) => { printed += text; }, stderr: () => undefined })).toBe(0);
    const cli = new Map([...printed.matchAll(/^(chat-[0-9a-f-]+)\s+saved\s+(\d+) turns?\s/gmu)].map((row) => [row[1]!, Number(row[2])]));
    expect(cli.size, printed).toBe(2);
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
      // Behind serve's bearer token, as every /studio/v1 route.
      expect((await fetch(`${base}/studio/v1/runs`)).status).toBe(401);
      const authorization = `Bearer ${readFileSync(tokenFile, "utf8").trim()}`;
      // The plain list is the run list as it is (omega runs cost, stats and watch read it): no session in it.
      const plain = JSON.parse(await (await fetch(`${base}/studio/v1/runs`, { headers: { authorization } })).text()) as { runs: Array<Record<string, unknown>> };
      expect(plain.runs.filter((run) => run["chatSession"] !== undefined)).toEqual([]);
      expect((await fetch(`${base}/studio/v1/runs?include=chat`)).status).toBe(401);
      const answer = await fetch(`${base}/studio/v1/runs?include=chat`, { headers: { authorization } });
      expect(answer.status).toBe(200);
      const body = await answer.text();
      const page = JSON.parse(body) as { runs: Array<Record<string, unknown>>; total: number };
      const chats = page.runs.filter((run) => run["chatSession"] !== undefined);
      expect(chats.map((run) => run["id"])).toEqual(["chat-22222222-2222-4222-8222-222222222222", "chat-11111111-1111-4111-8111-111111111111"]);
      for (const run of chats) {
        expect(run).toMatchObject({ status: "succeeded", threadId: null, entryId: null, lastCheckpointId: null, project: null });
        expect(run["chatSession"]).toEqual({ kind: "chat", source: "cli", turns: cli.get(String(run["id"])), command: `omega chat --session ${String(run["id"])}` });
      }
      expect(page.total).toBe(page.runs.length);
      // Read-only and what the CLI shows: no transcript text, no token, no path.
      expect(body).not.toContain(PRIVATE);
      expect(body).not.toContain(project);
      // A status filter keeps them as finished runs; a filter they carry nothing for leaves them out.
      const succeeded = JSON.parse(await (await fetch(`${base}/studio/v1/runs?include=chat&status=succeeded`, { headers: { authorization } })).text()) as { runs: Array<{ id: string }> };
      expect(succeeded.runs.map((run) => run.id)).toContain("chat-11111111-1111-4111-8111-111111111111");
      const active = JSON.parse(await (await fetch(`${base}/studio/v1/runs?include=chat&status=running`, { headers: { authorization } })).text()) as { runs: Array<{ id: string }> };
      expect(active.runs.map((run) => run.id)).not.toContain("chat-11111111-1111-4111-8111-111111111111");
    } finally {
      stop.abort();
      await running;
      rmSync(project, { recursive: true, force: true });
    }
  });
});
