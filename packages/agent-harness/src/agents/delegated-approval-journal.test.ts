import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { functionModel } from "@omega/core/testing";
import { createOmegaAgent } from "./create.js";
import { decisionId } from "./decision-record.js";
import { agentId, call, cleanup, workspace } from "./phase3.fixture.js";
import { sessionPaths } from "./session-store.js";
import type { OmegaAgentHandle } from "./types.js";

const dirs: string[] = [], handles: OmegaAgentHandle[] = [];
afterEach(async () => { await Promise.all(handles.splice(0).map((h) => h.close())); await cleanup(dirs); });

async function suspend() {
  const root = await workspace(dirs), sessionId = "capped-journal";
  const write = (id: string) => call(id, "file_write", { path: "once.txt", content: "child effect" });
  const provider = functionModel({ respond(request) {
    const has = (id: string) => request.messages.some((m) => m.role === "tool" && m.toolCallId === id);
    if (agentId(request) !== "writer") return has("delegate") ? "parent done" : { toolCalls: [call("delegate", "omega_delegate", { agent: "writer", task: "write files" })] };
    if (!has("prior")) return { toolCalls: [write("prior")] }; // allocated occurrence 1
    if (!has("capped")) return { raw: { finishReason: "length" }, toolCalls: [write("capped")] }; // visible but not allocated
    if (!has("gate")) return { toolCalls: [write("pending"), call("gate", "file_write", { path: "gate.txt", content: "approved" })] }; // occurrence 2
    return "writer done";
  } });
  const handle = await createOmegaAgent({ workspaceRoot: root, provider, durableApprovals: true, delegatedApprovals: "suspend", toolConcurrency: 1,
    approval: (req) => req.callId === "gate" ? "suspend" : true,
    delegation: { subagents: [{ name: "writer", description: "writes", instructions: "Write the requested files.", tools: ["file_write"] }] } });
  handles.push(handle);
  const result = await handle.run({ task: "Delegate.", sessionId });
  expect(result.status).toBe("suspended");
  const paths = sessionPaths(root, sessionId);
  // The saved child transcript holds the visible, output-capped plan, so the visible/allocated skew is real (review #3492).
  const saved = JSON.parse(await readFile(paths.decision, "utf8"));
  expect(JSON.stringify(saved.delegated.checkpoints[0].transcript)).toContain('"capped"');
  const journal = JSON.parse(await readFile(paths.journal, "utf8"));
  expect(journal.records.filter((r: { input: { name: string } }) => r.input.name === "file_write").map((r: { metadata: { occurrence: number } }) => r.metadata.occurrence)).toEqual([1, 2]);
  const effect = path.join(root, "once.txt");
  expect(await readFile(effect, "utf8")).toBe("child effect");
  await writeFile(effect, "observed after suspension");
  return { paths, provider, resume: (approvalId: string) => handle.run({ sessionId, resume: { approvalId, decisions: { gate: true } } }), effect, root, approvalId: result.pendingApproval!.approvalId };
}

it("#2802 replays the allocated child occurrence, not the visible output-capped occurrence", async () => {
  const f = await suspend();
  expect((await f.resume(f.approvalId)).status).toBe("completed");
  expect(await readFile(path.join(f.root, "gate.txt"), "utf8")).toBe("approved");
  expect(await readFile(f.effect, "utf8")).toBe("observed after suspension");
});

it("#2802 refuses an ambiguous legacy child journal before resuming any effects", async () => {
  const f = await suspend();
  const decision = JSON.parse(await readFile(f.paths.decision, "utf8"));
  delete decision.delegated.checkpoints[0].journalCheckpoint;
  decision.approvalId = decisionId(decision);
  const state = JSON.parse(await readFile(f.paths.state, "utf8"));
  state.execution.approvalId = decision.approvalId;
  await writeFile(f.paths.decision, JSON.stringify(decision));
  await writeFile(f.paths.state, JSON.stringify(state));
  const calls = f.provider.calls;
  const resumed = await f.resume(decision.approvalId);
  expect(resumed.status).toBe("failed");
  // The exact journal-ambiguity refusal, and the suspension is preserved for a later, unambiguous resume (review #3492).
  expect(String((resumed as { error?: unknown }).error ?? JSON.stringify(resumed))).toMatch(/Journaled effect would not be recognized on resume/);
  expect(JSON.parse(await readFile(f.paths.state, "utf8")).execution).toMatchObject({ approvalId: decision.approvalId });
  expect(f.provider.calls).toBe(calls);
  expect(await readFile(f.effect, "utf8")).toBe("observed after suspension");
  await expect(readFile(path.join(f.root, "gate.txt"))).rejects.toMatchObject({ code: "ENOENT" });
});

// review #3490 (P1): a legacy ROOT record (no allocation checkpoint) is safely replayable when the complete restored
// plan maps the journaled step to exactly one pending call; also without delegation.
it("#3490 resumes a legacy root suspension whose journaled step maps to a unique pending call", async () => {
  const root = await workspace(dirs), sessionId = "legacy-root";
  const x = (id: string) => call(id, "file_write", { path: "once.txt", content: "same effect" });
  const provider = functionModel({ respond(request) {
    const has = (id: string) => request.messages.some((m) => m.role === "tool" && m.toolCallId === id);
    const lastUser = [...request.messages].reverse().find((m) => m.role === "user")?.content;
    if (lastUser === "first") return has("w1") ? "first done" : { toolCalls: [x("w1")] };
    return has("gate") ? "second done" : { toolCalls: [x("w2"), call("gate", "file_write", { path: "gate.txt", content: "approved" })] };
  } });
  const handle = await createOmegaAgent({ workspaceRoot: root, provider, durableApprovals: true, toolConcurrency: 1,
    approval: (req) => req.callId === "gate" ? "suspend" : true });
  handles.push(handle);
  expect((await handle.run({ task: "first", sessionId })).status).toBe("completed");
  const suspended = await handle.run({ task: "second", sessionId });
  expect(suspended.status).toBe("suspended");
  const paths = sessionPaths(root, sessionId);
  const effect = path.join(root, "once.txt");
  await writeFile(effect, "observed after suspension");
  const decision = JSON.parse(await readFile(paths.decision, "utf8"));
  expect(decision.journalCheckpoint).toBeDefined();
  delete decision.journalCheckpoint;
  decision.approvalId = decisionId(decision);
  const state = JSON.parse(await readFile(paths.state, "utf8"));
  state.execution.approvalId = decision.approvalId;
  await writeFile(paths.decision, JSON.stringify(decision));
  await writeFile(paths.state, JSON.stringify(state));
  const resumed = await handle.run({ sessionId, resume: { approvalId: decision.approvalId, decisions: { gate: true } } });
  expect(resumed.status).toBe("completed");
  expect(await readFile(path.join(root, "gate.txt"), "utf8")).toBe("approved");
  expect(await readFile(effect, "utf8")).toBe("observed after suspension");
});

