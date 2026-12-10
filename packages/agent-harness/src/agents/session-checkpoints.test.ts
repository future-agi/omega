import { chmod, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { JsonObject } from "@omega/core";
import { scriptedModel } from "@omega/core/testing";
import { createOmegaAgent } from "./create.js";
import { forkSession, listSessionCheckpoints, OmegaAgentCheckpointError } from "./session-checkpoints.js";
import { sessionPaths } from "./session-store.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs) await chmod(dir, 0o700).catch(() => undefined);
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
async function workspace(): Promise<string> { const dir = await mkdtemp(path.join(tmpdir(), "omega-checkpoints-")); dirs.push(dir); return realpath(dir); }
const call = (id: string, name: string, args: JsonObject) => ({ id, name, arguments: args });
const stateOf = (root: string, id: string) => JSON.parse(readFileSync(sessionPaths(root, id).state, "utf8"));
const refusal = async (work: Promise<unknown>) => { try { await work; } catch (error) { return error as OmegaAgentCheckpointError; } throw new Error("expected a refusal"); };

/** Three completed text turns in one session; the task and answer texts are distinctive so a leak is visible. */
async function threeTurns(root: string, id = "tt"): Promise<void> {
  const provider = scriptedModel({ turns: ["ANSWER-ONE-zq", "ANSWER-TWO-zq", "ANSWER-THREE-zq"] });
  const handle = await createOmegaAgent({ provider, workspaceRoot: root });
  for (const task of ["TASK-ONE-zq", "TASK-TWO-zq", "TASK-THREE-zq"]) expect((await handle.run({ task, sessionId: id })).status).toBe("completed");
  await handle.close();
}

describe("session history and forks", () => {
  it("lists checkpoints newest first and pages with limit and before", async () => {
    const root = await workspace(); await threeTurns(root);
    const all = await listSessionCheckpoints(root, "tt");
    expect(all.checkpoints.map((c) => c.turn)).toEqual([3, 2, 1]);
    expect(all.checkpoints.map((c) => c.messages)).toEqual([6, 4, 2]);
    expect(all.checkpoints.every((c) => c.status === "completed" && typeof c.id === "string" && !Number.isNaN(Date.parse(c.committedAt)))).toBe(true);
    const first = await listSessionCheckpoints(root, "tt", { limit: 1 });
    expect(first.checkpoints.map((c) => c.id)).toEqual([all.checkpoints[0]!.id]);
    expect(first.next).toBe(all.checkpoints[0]!.id);
    const rest = await listSessionCheckpoints(root, "tt", { before: first.next! });
    expect(rest.checkpoints.map((c) => c.id)).toEqual([all.checkpoints[1]!.id, all.checkpoints[2]!.id]);
    expect(rest.next).toBeUndefined();
    expect((await refusal(listSessionCheckpoints(root, "tt", { before: "nope" }))).code).toBe("checkpoint_not_found");
    expect((await refusal(listSessionCheckpoints(root, "tt", { limit: 0 }))).code).toBe("invalid_argument");
  });

  it("lists no message text, tool arguments or tool output", async () => {
    const root = await workspace();
    const provider = scriptedModel({ turns: [{ toolCalls: [call("w", "file_write", { path: "secret-ARG-zq.txt", content: "CONTENT-zq" })] }, "ANSWER-zq"] });
    const handle = await createOmegaAgent({ provider, workspaceRoot: root, approval: () => true });
    await handle.run({ task: "TASK-zq", sessionId: "v" }); await handle.close();
    const listing = await listSessionCheckpoints(root, "v");
    const text = JSON.stringify(listing);
    for (const leak of ["TASK-zq", "ANSWER-zq", "secret-ARG-zq", "CONTENT-zq", "file_write"]) expect(text).not.toContain(leak);
    for (const entry of listing.checkpoints) expect(Object.keys(entry).sort()).toEqual(["committedAt", "id", "messages", "status", "steps", "turn"]);
    expect(listing.checkpoints[0]!.steps).toBe(1);
  });

  it("fork copies exactly up to the checkpoint and leaves the source byte for byte", async () => {
    const root = await workspace(); await threeTurns(root);
    const source = sessionPaths(root, "tt");
    const before = await readFile(source.state);
    const at = (await listSessionCheckpoints(root, "tt")).checkpoints.find((c) => c.turn === 2)!;
    const forked = await forkSession(root, "tt", at.id, { newSessionId: "tt-fork" });
    expect(forked).toMatchObject({ sessionId: "tt-fork", fromSessionId: "tt", checkpointId: at.id, messages: 4 });
    const copy = stateOf(root, "tt-fork"), original = JSON.parse(before.toString("utf8"));
    expect(copy.history).toEqual(original.history.slice(0, 4));
    expect(JSON.stringify(copy.history)).not.toContain("TASK-THREE-zq");
    expect(copy).toMatchObject({ sessionId: "tt-fork", execution: { state: "idle" }, lastRun: null, claim: { token: null } });
    expect(copy.config).toEqual(original.config);
    expect(Buffer.compare(await readFile(source.state), before)).toBe(0);
    // The fork carries its own listing, ending at the checkpoint it was cut from.
    expect((await listSessionCheckpoints(root, "tt-fork")).checkpoints.map((c) => c.messages)).toEqual([4, 2]);
  });

  it("a fork continues on its own and the source keeps its own future", async () => {
    const root = await workspace(); await threeTurns(root);
    const at = (await listSessionCheckpoints(root, "tt")).checkpoints.find((c) => c.turn === 1)!;
    const { sessionId } = await forkSession(root, "tt", at.id);
    expect(sessionId).toMatch(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/); expect(sessionId).not.toBe("tt");
    const provider = scriptedModel({ turns: ["ANSWER-FORK-zq"] });
    const handle = await createOmegaAgent({ provider, workspaceRoot: root });
    expect((await handle.run({ task: "TASK-FORK-zq", sessionId })).status).toBe("completed"); await handle.close();
    const seen = JSON.stringify(provider.requests[0]?.messages ?? []);
    expect(seen).toContain("TASK-ONE-zq"); expect(seen).not.toContain("TASK-TWO-zq");
    expect(stateOf(root, "tt").history).toHaveLength(6);
    expect(stateOf(root, sessionId).history).toHaveLength(4);
  });

  it("continuing a fork does not run a recorded tool effect again", async () => {
    const root = await workspace();
    let approvals = 0;
    const provider = scriptedModel({ turns: [{ toolCalls: [call("w", "file_write", { path: "out.txt", content: "first" })] }, "written", "second"] });
    const handle = await createOmegaAgent({ provider, workspaceRoot: root, approval: () => { approvals += 1; return true; } });
    await handle.run({ task: "write", sessionId: "fx" }); await handle.run({ task: "more", sessionId: "fx" }); await handle.close();
    expect(approvals).toBe(1);
    const written = await readFile(path.join(root, "out.txt"), "utf8");
    const at = (await listSessionCheckpoints(root, "fx")).checkpoints.find((c) => c.turn === 1)!;
    const { sessionId } = await forkSession(root, "fx", at.id);
    const forkHandle = await createOmegaAgent({ provider: scriptedModel({ turns: ["after fork"] }), workspaceRoot: root, approval: () => { approvals += 1; return true; } });
    expect((await forkHandle.run({ task: "continue", sessionId })).status).toBe("completed"); await forkHandle.close();
    expect(approvals).toBe(1);
    expect(await readFile(path.join(root, "out.txt"), "utf8")).toBe(written);
    const copied = stateOf(root, sessionId).history as { role: string; toolCalls?: unknown[] }[];
    expect(copied.some((m) => m.role === "tool")).toBe(true);
    expect(existsSync(sessionPaths(root, sessionId).journal)).toBe(false);
  });

  it("refuses an unknown checkpoint, an unknown session and an existing target without writing", async () => {
    const root = await workspace(); await threeTurns(root);
    const dirsBefore = await readdir(path.dirname(sessionPaths(root, "tt").dir));
    expect((await refusal(forkSession(root, "tt", "cp-missing"))).code).toBe("checkpoint_not_found");
    expect((await refusal(forkSession(root, "absent", "cp-1"))).code).toBe("session_not_found");
    const at = (await listSessionCheckpoints(root, "tt")).checkpoints[0]!;
    expect((await refusal(forkSession(root, "tt", at.id, { newSessionId: "tt" }))).code).toBe("session_exists");
    expect((await refusal(forkSession(root, "tt", at.id, { newSessionId: "../x" }))).code).toBe("invalid_id");
    expect(await readdir(path.dirname(sessionPaths(root, "tt").dir))).toEqual(dirsBefore);
  });

  it("refuses a fork of a session this user cannot read, and another workspace's session", async () => {
    const root = await workspace(), other = await workspace(); await threeTurns(root);
    const at = (await listSessionCheckpoints(root, "tt")).checkpoints[0]!;
    expect((await refusal(forkSession(other, "tt", at.id))).code).toBe("session_not_found");
    if (typeof process.getuid === "function" && process.getuid() !== 0) {
      await chmod(sessionPaths(root, "tt").state, 0o000);
      const error = await refusal(forkSession(root, "tt", at.id, { newSessionId: "denied" }));
      await chmod(sessionPaths(root, "tt").state, 0o600);
      expect(error.code).toBe("unreadable");
      expect(existsSync(sessionPaths(root, "denied").dir)).toBe(false);
    }
  });

  it("refuses a checkpoint whose history was later compacted away, and a tampered listing", async () => {
    const root = await workspace(); await threeTurns(root);
    const paths = sessionPaths(root, "tt");
    const sidecar = path.join(paths.dir, "checkpoints.json");
    const listing = JSON.parse(await readFile(sidecar, "utf8"));
    const at = (await listSessionCheckpoints(root, "tt")).checkpoints.find((c) => c.turn === 2)!;
    // Rewrite the committed history under the checkpoint: its prefix no longer matches what was recorded.
    const state = stateOf(root, "tt"); state.history[0].content = "REWRITTEN"; state.revision += 1;
    await writeFile(paths.state, JSON.stringify(state));
    const error = await refusal(forkSession(root, "tt", at.id));
    expect(error.code).toBe("checkpoint_unreachable");
    expect(error.message).not.toContain("REWRITTEN");
    expect(existsSync(sessionPaths(root, "tt-fork").dir)).toBe(false);
    await writeFile(sidecar, "{not json");
    expect((await refusal(listSessionCheckpoints(root, "tt"))).code).toBe("corrupt");
    expect(listing.protocol).toBeDefined();
  });

  it("changes nothing for a session that never lists or forks", async () => {
    const root = await workspace();
    const handle = await createOmegaAgent({ provider: scriptedModel({ turns: ["ok"] }), workspaceRoot: root });
    await handle.run({ task: "plain", sessionId: "plain" }); await handle.close();
    expect(Object.keys(stateOf(root, "plain")).sort()).toEqual(["claim", "config", "createdAt", "execution", "fingerprint", "history", "invocationModel", "lastRun", "modelCalls", "protocol", "revision", "sessionId", "todos", "updatedAt", "workspace"]);
    expect((await listSessionCheckpoints(root, "nothing-here").then(() => "ok", (e: OmegaAgentCheckpointError) => e.code))).toBe("session_not_found");
  });
});
