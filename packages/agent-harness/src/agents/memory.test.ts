import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { JsonObject, ModelRequest } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { createOmegaAgent } from "./create.js";
import { createOmegaAgentMemoryGate, memoryScopePaths } from "./memory.js";
import { OmegaAgentSessionError } from "./session-errors.js";
import type { OmegaAgentEvent, OmegaAgentMemoryGate } from "./types.js";

// Deterministic function models only.
const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });
async function workspace(): Promise<string> { const dir = await realpath(await mkdtemp(path.join(tmpdir(), "omega-agents-memory-"))); dirs.push(dir); return dir; }
const call = (id: string, name: string, args: JsonObject) => ({ id, name, arguments: args });
const toolText = (request: ModelRequest, id: string) => String(request.messages.find((m) => m.role === "tool" && m.toolCallId === id)?.content ?? "");
/** One memory call, then report what the tool returned. */
function once(name: "memory_recall" | "memory_remember", args: JsonObject) {
  const seen: string[] = [];
  const id = `m${Math.random().toString(36).slice(2, 10)}`;
  const provider = functionModel({ respond: (request, { call: n }) => {
    if (n === 1) return { toolCalls: [call(id, name, args)] };
    seen.push(toolText(request, id)); return "done";
  } });
  return { provider, seen };
}
async function run(root: string, gate: OmegaAgentMemoryGate, sessionId: string | undefined, name: "memory_recall" | "memory_remember", args: JsonObject, approve = true) {
  const { provider, seen } = once(name, args);
  const handle = await createOmegaAgent({ provider, workspaceRoot: root, memory: { scope: "project", gate }, approval: () => approve });
  const events: OmegaAgentEvent[] = [];
  for await (const event of handle.stream(sessionId ? { task: "use memory", sessionId } : "use memory")) events.push(event);
  await handle.close();
  return { result: (events.at(-1) as Extract<OmegaAgentEvent, { type: "finish" }>).result, events, seen: seen[0] ?? "", provider };
}
async function refusal(work: Promise<unknown>): Promise<OmegaAgentSessionError> {
  try { await work; } catch (error) { return error as OmegaAgentSessionError; } throw new Error("expected a refusal");
}

describe("Omega Agents scoped long-term memory (Phase 2b)", () => {
  it("validates grants and evaluates them per call; revoke takes effect at once", () => {
    const gate = createOmegaAgentMemoryGate([{ sessionId: "alpha", scope: "project", rights: ["read", "write"] }]);
    expect(gate.evaluate({ sessionId: "alpha", scope: "project", right: "write" }).allowed).toBe(true);
    expect(gate.evaluate({ sessionId: "alpha", scope: "other", right: "read" }).allowed).toBe(false);
    expect(gate.evaluate({ sessionId: "beta", scope: "project", right: "read" })).toMatchObject({ allowed: false, reason: expect.stringMatching(/holds no read grant/) });
    expect(() => gate.grant({ sessionId: "../x", scope: "project", rights: ["read"] })).toThrow(/sessionId/);
    expect(() => gate.grant({ sessionId: "beta", scope: "project", rights: ["admin" as "read"] })).toThrow(/rights/);
    expect(gate.revoke({ sessionId: "alpha", scope: "project" })).toBe(true);
    expect(gate.evaluate({ sessionId: "alpha", scope: "project", right: "read" }).allowed).toBe(false);
  });

  it("session A writes (approved), granted session B recalls; ungranted sessions, independent runs and other workspaces see nothing", async () => {
    const root = await workspace(), other = await workspace();
    const gate = createOmegaAgentMemoryGate([{ sessionId: "alpha", scope: "project", rights: ["read", "write"] }, { sessionId: "beta", scope: "project", rights: ["read"] }]);
    const wrote = await run(root, gate, "alpha", "memory_remember", { content: "The deploy password rotates on Fridays.", tags: ["ops"] });
    expect(wrote.result.status).toBe("completed"); expect(wrote.seen).toMatch(/"stored":true/);
    expect(wrote.events.find((e) => e.type === "approval")).toMatchObject({ request: { toolName: "memory_remember" } });
    expect(wrote.events.find((e) => e.type === "memory")).toMatchObject({ action: "write", allowed: true, sessionId: "alpha", scope: "project" });
    const recalled = await run(root, gate, "beta", "memory_recall", { query: "deploy password" });
    expect(recalled.seen).toContain("rotates on Fridays"); expect(recalled.seen).toContain('"recordedBy":"alpha"');
    expect(recalled.seen).not.toContain(".omega"); expect(recalled.seen).not.toContain(root);
    expect(recalled.events.find((e) => e.type === "memory")).toMatchObject({ action: "recall", allowed: true, ids: [expect.stringMatching(/^mem_/)] });
    for (const [where, session] of [[root, "gamma"], [root, undefined], [other, "beta"]] as const) {
      const probe = await run(where, gate, session, "memory_recall", { query: "deploy password" });
      expect(probe.seen).not.toContain("Fridays");
      if (where === root) {
        expect(probe.seen).toMatch(/Memory recall denied/);
        expect(probe.events.find((e) => e.type === "memory")).toMatchObject({ allowed: false });
      }
    }
    expect(await readdir(other)).toEqual([".omega"]);
    // A read grant does not permit writes; a write grant without approval writes nothing.
    expect((await run(root, gate, "beta", "memory_remember", { content: "beta was here" })).seen).toMatch(/Memory write denied: session beta holds no write grant/);
    expect((await run(root, gate, "alpha", "memory_remember", { content: "unapproved note" }, false)).seen).not.toMatch(/"stored":true/);
    gate.revoke({ sessionId: "beta", scope: "project" });
    expect((await run(root, gate, "beta", "memory_recall", { query: "deploy" })).seen).toMatch(/Memory recall denied/);
    const raw = await readFile(memoryScopePaths(root, "project").records, "utf8");
    expect(raw).toContain("rotates on Fridays"); expect(raw).not.toContain("beta was here"); expect(raw).not.toContain("unapproved note");
  });

  it("offers automatic memory by default and retains explicit scoped memory", async () => {
    const root = await workspace();
    const plain = functionModel({ respond: () => "ok" });
    const handle = await createOmegaAgent({ provider: plain, workspaceRoot: root });
    await handle.run("hi");
    expect(plain.requests[0]!.tools.map((t) => t.name)).toContain("memory_recall");
    expect(handle.capabilities.find((c) => c.name === "long-term memory")?.status).toBe("configured");
    const withMemory = await createOmegaAgent({ provider: plain, workspaceRoot: root, memory: { scope: "project", gate: createOmegaAgentMemoryGate() } });
    await withMemory.run("hi");
    expect(plain.requests[1]!.tools.map((t) => t.name)).toEqual(expect.arrayContaining(["memory_recall", "memory_remember"]));
    expect(withMemory.capabilities.find((c) => c.name === "long-term memory")?.status).toBe("configured");
    await expect(createOmegaAgent({ provider: plain, workspaceRoot: root, memory: { scope: "a/b", gate: createOmegaAgentMemoryGate() } })).rejects.toThrow(/memory.scope/);
    await Promise.all([handle.close(), withMemory.close()]);
  });

  it("refuses corrupt, unreadable, linked or copied memory before any model call and never rewrites it", async () => {
    const root = await workspace();
    const gate = createOmegaAgentMemoryGate([{ sessionId: "alpha", scope: "project", rights: ["read", "write"] }]);
    await run(root, gate, "alpha", "memory_remember", { content: "original fact" });
    const paths = memoryScopePaths(root, "project");
    const original = await readFile(paths.records, "utf8");
    const attempt = async (sessionId = "alpha", where = root) => {
      const never = functionModel({ respond: () => "never" });
      const handle = await createOmegaAgent({ provider: never, workspaceRoot: where, memory: { scope: "project", gate } });
      const error = await refusal(handle.run({ task: "recall", sessionId }));
      await handle.close(); expect(never.calls).toBe(0); return error;
    };
    await writeFile(paths.records, original.slice(0, original.length / 2));
    expect((await attempt()).code).toBe("corrupt");
    expect(await readFile(paths.records, "utf8")).toBe(original.slice(0, original.length / 2));
    const doc = JSON.parse(original); doc.records.push({ not: "a record" });
    await writeFile(paths.records, JSON.stringify(doc));
    expect((await attempt()).message).toMatch(/unreadable; refusing rather than rewriting/);
    await writeFile(paths.records, original);
    // A copied .omega tree belongs to its original workspace: refused, never merged.
    const copy = await workspace();
    await cp(path.join(root, ".omega"), path.join(copy, ".omega"), { recursive: true });
    expect((await attempt("alpha", copy)).code).toBe("mismatch");
    await rm(paths.dir, { recursive: true }); const elsewhere = path.join(root, "elsewhere"); await mkdir(elsewhere); await symlink(elsewhere, paths.dir);
    expect((await attempt()).code).toBe("unsafe_path");
    expect(await readdir(elsewhere)).toEqual([]);
  });
});
