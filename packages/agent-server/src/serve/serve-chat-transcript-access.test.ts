// Who reads a saved `omega chat` session's transcript under the real omega serve front
// (GET /studio/v1/chat-sessions/{sessionId}/transcript). The sessions are the operator's terminal sessions: an app user
// gets 403 before any handler is asked, even with an allow-all handler; with auth handlers the route takes the run list's
// project scope rule, so even the service identity is answered 404, as the list lists no session there. The serve
// document marks the operation operator-only.
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runStudioShapeSuite, studioOpenApiDocument } from "@omega/studio-protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { serveActionOf } from "./auth/actions.js";
import { startAgentServer, type AgentServerHandle } from "./agent-server.js";
import { mintServeToken, serveTokenDigest } from "./token.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const SESSION = "chat-55555555-5555-4555-8555-555555555555";
const PLATFORM = ["synthetic", "transcript", "platform", "credential", "00"].join("-");
const REASON = "Only the deployment's operator can do this; app users cannot.";
const TOKEN = mintServeToken();

let project: string;
let store: string;
let operator: AgentServerHandle;
let guarded: AgentServerHandle;

beforeAll(async () => {
  const root = fileURLToPath(new URL("../../.omega/", import.meta.url));
  mkdirSync(root, { recursive: true });
  project = mkdtempSync(path.join(root, "serve-chat-transcript-access-"));
  store = mkdtempSync(path.join(tmpdir(), "omega-serve-chat-transcript-access-"));
  cpSync(FIXTURE, project, { recursive: true });
  const records = path.join(project, ".omega", "chat-sessions.v2", "records");
  mkdirSync(records, { recursive: true });
  writeFileSync(path.join(records, `durable_run_${SESSION}.json`), JSON.stringify({
    id: `durable_run_${SESSION}`, createdAt: "2026-11-23T09:00:00.000Z", updatedAt: "2026-11-23T09:01:00.000Z",
    metadata: { chatSessionId: SESSION, transcript: [{ role: "user", content: "operator question" }, { role: "assistant", content: "operator answer" }] }
  }));
  operator = await startAgentServer({ projectPath: project, port: 0, token: TOKEN, storePath: path.join(store, "token.sqlite"), env: { ...process.env, OPENAI_API_KEY: "" } });
  guarded = await startAgentServer({
    projectPath: project, port: 0, token: TOKEN, storePath: path.join(store, "auth.sqlite"), env: { ...process.env, OPENAI_API_KEY: "" },
    platformCredentialDigest: serveTokenDigest(PLATFORM),
    authenticate: ({ headers }) => headers["x-omega-project-authorization"] === "Bearer alice" ? { kind: "user", id: "alice" } : null,
    auth: { "*": () => ({ allow: true }) }
  });
}, 120_000);
afterAll(async () => {
  await operator?.close();
  await guarded?.close();
  rmSync(project, { recursive: true, force: true });
  rmSync(store, { recursive: true, force: true });
});

async function read(handle: AgentServerHandle, headers: Record<string, string>): Promise<{ readonly status: number; readonly body: any }> {
  const response = await fetch(`${handle.url}/studio/v1/chat-sessions/${SESSION}/transcript`, { headers });
  const text = await response.text();
  let body: unknown; try { body = JSON.parse(text); } catch { body = text; }
  return { status: response.status, body };
}

describe("the real omega serve: who reads a chat session transcript", () => {
  it("is an operator-only runs read in the action table and the serve document", () => {
    expect(serveActionOf("getChatSessionTranscript")).toEqual({ resource: "runs", action: "read" });
    const operation = (studioOpenApiDocument({ mode: "serve" }).paths as Record<string, Record<string, Record<string, unknown>>>)["/studio/v1/chat-sessions/{sessionId}/transcript"]?.get;
    expect(operation?.operationId).toBe("getChatSessionTranscript");
    expect(operation?.["x-omega-serve-operator-only"]).toBe(true);
  });

  it("the operator's bearer token reads it", async () => {
    const answer = await read(operator, { authorization: `Bearer ${TOKEN}` });
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    expect(answer.body).toMatchObject({ id: SESSION, messages: [{ role: "user", text: "operator question" }, { role: "assistant", text: "operator answer" }] });
  }, 30_000);

  it("an app user gets 403 with the operator-only reason, even with an allow-all handler", async () => {
    const user = await read(guarded, { authorization: `Bearer ${TOKEN}`, "x-omega-project-authorization": "Bearer alice" });
    expect(user.status).toBe(403);
    expect(user.body.error).toEqual({ code: "forbidden", message: REASON });
    expect(JSON.stringify(user.body)).not.toContain("operator question");
  }, 30_000);

  it("with auth handlers and no project scope from the front, the service identity gets 404 not_found, as the list lists no session", async () => {
    const service = await read(guarded, { authorization: `Bearer ${TOKEN}`, "x-omega-platform-authorization": `Bearer ${PLATFORM}` });
    expect(service.status).toBe(404);
    expect(service.body.error.code).toBe("not_found");
    // The front sets or drops the scope header: a client's own copy does not reach Studio.
    const forged = await read(guarded, { authorization: `Bearer ${TOKEN}`, "x-omega-platform-authorization": `Bearer ${PLATFORM}`, "x-omega-project-scope": '{"omega:projects":"all"}' });
    expect(forged.status).toBe(404);
  }, 30_000);

  it("the shape suite reads the listed session through the front and checks the 200 body against the serve document", async () => {
    const report = await runStudioShapeSuite({ baseUrl: operator.url, token: TOKEN });
    const checks = report.checks.filter((check) => check.operationId === "getChatSessionTranscript");
    expect(checks.filter((check) => !check.ok)).toEqual([]);
    expect([...new Set(checks.map((check) => check.status))].sort((a, b) => a - b)).toEqual([200, 400, 401, 403, 404]);
    expect(checks.find((check) => check.status === 200)?.url).toBe(`/studio/v1/chat-sessions/${SESSION}/transcript`);
    expect(report.notApplicable).not.toContain("getChatSessionTranscript 200");
    expect(report.uncovered.filter((gap) => gap.startsWith("getChatSessionTranscript "))).toEqual([]);
  }, 240_000);
});
