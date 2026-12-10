import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import type { ModelProvider } from "@omega/core";
import { createOmegaAgent } from "./index.js";
import { configFingerprint, OMEGA_AGENT_SESSION_PROTOCOL, parseStoredSession, type SessionConfig } from "./session-schema.js";
import { sessionPaths } from "./session-store.js";

const roots: string[] = [];
async function workspace() {
  const root = await mkdtemp(path.join(tmpdir(), "omega-ctx2-rollback-")); roots.push(root); return root;
}
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });
const provider: ModelProvider = { id: "solvi-rollback", supports: ["text"], limits: { inputTokens: { value: 90_000, source: "catalog" } },
  async generate() { return { content: "Solvi noted." }; } };

/** The prior release reads a featureless session only as omega-agents-session/v1 with the featureless fingerprint. */
async function priorReleaseReadable(root: string, sessionId: string) {
  const raw = JSON.parse(await readFile(sessionPaths(root, sessionId).state, "utf8")) as { protocol: string; config: SessionConfig & { features?: unknown }; fingerprint: string };
  expect(raw.protocol).toBe(OMEGA_AGENT_SESSION_PROTOCOL);
  expect(Object.hasOwn(raw.config, "features")).toBe(false);
  expect(raw.fingerprint).toBe(configFingerprint(raw.config));
  expect(parseStoredSession(raw, { maxMessages: 400, maxTodoItems: raw.config.maxTodoItems }).history.length).toBeGreaterThan(0);
}

it("a featureless session opened by the local compaction default keeps the prior release's v1 format", async () => {
  const root = await workspace(), options = { provider, workspaceRoot: root, memory: false as const };
  const off = await createOmegaAgent({ ...options, context: { compaction: false } });
  try { expect((await off.run({ sessionId: "finch", task: "Record the schedule." })).status).toBe("completed"); } finally { await off.close(); }
  await priorReleaseReadable(root, "finch");
  const on = await createOmegaAgent(options);
  try {
    expect((await on.run({ sessionId: "finch", task: "Add the orchard visit." })).status).toBe("completed");
    await priorReleaseReadable(root, "finch");
    await on.setSessionModel("finch", null);
    await priorReleaseReadable(root, "finch");
    expect((await on.run({ sessionId: "wren", task: "Start a new schedule." })).status).toBe("completed");
    await priorReleaseReadable(root, "wren");
  } finally { await on.close(); }
});

it("the first pinned summary moves a featureless session to the batteries format; the opt-out keeps v1", async () => {
  const root = await workspace();
  const options = { provider: { ...provider, async generate(request) {
    return request.metadata?.purpose === "omega-agents-compaction" ? { content: "Retain the Solvi schedule." } : { content: "Solvi " + "lark ".repeat(64) };
  } } satisfies ModelProvider, workspaceRoot: root, memory: false as const, maxSessionMessages: 28 };
  const task = { sessionId: "finch", task: "migration " + "solvi ".repeat(28) };
  const on = await createOmegaAgent(options);
  try {
    for (let i = 0; i < 7; i++) { expect((await on.run(task)).context).toMatchObject({ compactions: 0 }); await priorReleaseReadable(root, "finch"); }
    expect(await on.run(task)).toMatchObject({ status: "completed", context: { compactions: 1 } });
  } finally { await on.close(); }
  const raw = JSON.parse(await readFile(sessionPaths(root, "finch").state, "utf8")) as { protocol: string; config: SessionConfig; fingerprint: string; history: { pinned?: true }[] };
  expect(raw).toMatchObject({ protocol: "omega-agents-session-batteries/v1", config: { features: {} } });
  expect(raw.fingerprint).toBe(configFingerprint(raw.config)); expect(raw.history[0]?.pinned).toBe(true);
  const off = await createOmegaAgent({ ...options, context: { compaction: false } });
  try { expect((await off.run({ sessionId: "wren", task: "Start a new schedule." })).status).toBe("completed"); } finally { await off.close(); }
  await priorReleaseReadable(root, "wren");
});
