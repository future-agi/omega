import { createHash } from "node:crypto";
import { cp, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { functionModel } from "@omega/core/testing";
import { createOmegaAgent } from "./create.js";
import { runOmegaAgentsCli } from "./cli.js";
import { MemoryScopeStore, createOmegaAgentMemoryGate, memoryScopePaths, resolveMemoryOptions } from "./memory.js";
import { sessionPaths } from "./session-store.js";
import type { OmegaAgentEvent, OmegaAgentHandle, OmegaAgentMemoryOptions } from "./types.js";

// Local filesystem fixtures and deterministic providers only; no model endpoint.
const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
async function workspace() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-automem-failopen-")));
  dirs.push(root); return root;
}
const task = "Explain violet widgets without changing this task.";
async function seed(root: string, scope = "default") {
  const store = await MemoryScopeStore.open(root, resolveMemoryOptions({ scope, auto: true })!, "writer");
  await store.remember("Violet widgets deploy on Friday.", [], "writer", undefined);
  return store;
}
async function eventsOf(handle: OmegaAgentHandle, sessionId?: string) {
  const collect = async () => {
    const events: OmegaAgentEvent[] = [];
    for await (const event of handle.stream(sessionId ? { task, sessionId } : task)) events.push(event);
    return events;
  };
  const running = collect();
  await expect(running).resolves.toEqual(expect.any(Array));
  return running;
}
function assertMemoryless(provider: ReturnType<typeof functionModel>, events: OmegaAgentEvent[], reason: string, scope = "default") {
  expect(events.at(-1)).toMatchObject({ type: "finish", result: { status: "completed", output: "done", modelCalls: 1 } });
  expect(provider.calls).toBe(1);
  const request = provider.requests[0]!;
  expect(request.messages.filter((message) => message.role === "user").at(-1)?.content).toBe(task);
  expect(request.tools.map((tool) => tool.name)).not.toEqual(expect.arrayContaining(["memory_recall"]));
  expect(request.tools.map((tool) => tool.name)).not.toEqual(expect.arrayContaining(["memory_remember"]));
  expect(events[0]).toMatchObject({ type: "start" });
  expect(events.filter((event) => event.type === "memory")).toEqual([
    { type: "memory", action: "recall", scope, sessionId: expect.any(String), allowed: false, reason, ids: [] }
  ]);
}
async function cli(...argv: string[]) {
  let stdout = "", stderr = "";
  const out = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { stdout += String(chunk); return true; });
  const err = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => { stderr += String(chunk); return true; });
  try { return { code: await runOmegaAgentsCli(argv), get stdout() { return stdout; }, get stderr() { return stderr; } }; }
  finally { out.mockRestore(); err.mockRestore(); }
}

describe("automatic scope opening is optional, not session identity", () => {
  for (const explicitAuto of [false, true]) {
    it.each(["copied", "corrupt", "over-limit", "linked"] as const)(`runs unchanged without memory for a %s scope (${explicitAuto ? "explicit auto scope" : "default memory"})`, async (fault) => {
      const original = await workspace(), scope = explicitAuto ? "project" : "default";
      await seed(original, scope);
      let root = original;
      if (fault === "copied") {
        root = await workspace();
        await cp(path.join(original, ".omega"), path.join(root, ".omega"), { recursive: true });
      }
      const paths = memoryScopePaths(root, scope);
      if (fault === "corrupt") await writeFile(paths.identity, "{");
      if (fault === "over-limit") await writeFile(paths.records, " ".repeat(4_000_001));
      if (fault === "linked") {
        await rm(paths.records);
        await symlink(memoryScopePaths(original, scope).identity, paths.records);
      }
      const snapshot = () => Promise.all([paths.identity, paths.records].map(async (file) => createHash("sha256").update(await readFile(file)).digest("hex")));
      const before = await snapshot();
      const open = vi.spyOn(MemoryScopeStore, "open"), recall = vi.spyOn(MemoryScopeStore.prototype, "recall"), remember = vi.spyOn(MemoryScopeStore.prototype, "remember");
      const provider = functionModel({ respond: () => "done" });
      const handle = await createOmegaAgent({ provider, workspaceRoot: root, ...(explicitAuto ? { memory: { scope, auto: true } } : {}) });
      try {
        const events = await eventsOf(handle);
        assertMemoryless(provider, events, { copied: "mismatch", corrupt: "corrupt", "over-limit": "limit", linked: "unsafe_path" }[fault], scope);
        expect(open).toHaveBeenCalledTimes(1);
        expect(recall).not.toHaveBeenCalled(); expect(remember).not.toHaveBeenCalled();
        expect(await snapshot()).toEqual(before);
        expect(JSON.stringify(events.filter((event) => event.type === "memory"))).not.toContain(original);
      } finally { await handle.close(); }
    });
  }

  it("keeps explicit non-automatic memory's copied-workspace refusal and CLI message", async () => {
    const original = await workspace(), root = await workspace(); await seed(original);
    await cp(path.join(original, ".omega"), path.join(root, ".omega"), { recursive: true });
    const provider = functionModel({ respond: () => "never" });
    const memory: OmegaAgentMemoryOptions = { scope: "default", gate: createOmegaAgentMemoryGate([{ sessionId: "alpha", scope: "default", rights: ["read", "write"] }]) };
    const handle = await createOmegaAgent({ provider, workspaceRoot: root, memory });
    const refusal = `its memory scope default was refused: it belongs to workspace ${original}, not this one; memory is never shared across workspaces`;
    try {
      await expect(handle.run({ task, sessionId: "alpha" })).rejects.toMatchObject({ code: "mismatch", message: expect.stringContaining(refusal) });
      expect(provider.calls).toBe(0);
    } finally { await handle.close(); }
    const result = await cli("run", task, "--workspace", root, "--model", "echo", "--session", "alpha", "--memory", "default");
    expect(result.code).toBe(2); expect(result.stdout).toBe(""); expect(result.stderr).toContain(refusal);
    expect(result.stderr).toContain("Nothing was read or written. Inspect or remove the memory scope directory, or use another scope.");
  });

  it("plain CLI default memory succeeds in a copied workspace without a new diagnostic string", async () => {
    const original = await workspace(), root = await workspace(); await seed(original);
    await cp(path.join(original, ".omega"), path.join(root, ".omega"), { recursive: true });
    const result = await cli("run", task, "--workspace", root, "--model", "echo", "--json");
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ status: "completed", modelCalls: 1 });
    expect(result.stderr).not.toContain("memory"); expect(result.stderr).not.toContain(original);
  });

  it("continues a named session through open failure and recovery without changing its fingerprint or features", async () => {
    const root = await workspace();
    const provider = functionModel({ respond: () => "done" });
    const first = await createOmegaAgent({ provider, workspaceRoot: root });
    try { expect((await first.run({ task: "Start the conversation.", sessionId: "alpha" })).status).toBe("completed"); }
    finally { await first.close(); }
    const state = () => readFile(sessionPaths(root, "alpha").state, "utf8").then(JSON.parse);
    const before = await state(), scope = memoryScopePaths(root, "default"), identity = await readFile(scope.identity);
    expect(before.config.features.memory).toEqual({ scope: "default", auto: true });
    await writeFile(scope.identity, "{");
    const laterProvider = functionModel({ respond: () => "done" });
    const later = await createOmegaAgent({ provider: laterProvider, workspaceRoot: root });
    try {
      assertMemoryless(laterProvider, await eventsOf(later, "alpha"), "corrupt");
      const failedScope = await state();
      expect(failedScope.config).toEqual(before.config); expect(failedScope.fingerprint).toBe(before.fingerprint);
      await writeFile(scope.identity, identity);
      expect((await later.run({ task: "Continue after recovery.", sessionId: "alpha" })).status).toBe("completed");
      expect(laterProvider.requests[1]!.tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(["memory_recall", "memory_remember"]));
      const recovered = await state();
      expect(recovered.config).toEqual(before.config); expect(recovered.fingerprint).toBe(before.fingerprint);
    } finally { await later.close(); }
  });

  it("disables automatic memory on an untyped open error without exposing error text", async () => {
    const root = await workspace();
    const open = vi.spyOn(MemoryScopeStore, "open").mockRejectedValue(new Error(`private open fault ${root}`));
    const provider = functionModel({ respond: () => "done" });
    const handle = await createOmegaAgent({ provider, workspaceRoot: root });
    try {
      const events = await eventsOf(handle);
      assertMemoryless(provider, events, "storage"); expect(open).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(events.filter((event) => event.type === "memory"))).not.toContain(root);
    } finally { await handle.close(); }
  });

  it.each(["resolve", "reject"] as const)("bounds automatic opening and ignores a late %s without recall or tool access", async (outcome) => {
    const root = await workspace(), store = await seed(root);
    let release!: () => void;
    const late = new Promise<MemoryScopeStore>((resolve, reject) => { release = () => outcome === "resolve" ? resolve(store) : reject(new Error(root)); });
    vi.spyOn(MemoryScopeStore, "open").mockReturnValueOnce(late);
    const recall = vi.spyOn(MemoryScopeStore.prototype, "recall"), remember = vi.spyOn(MemoryScopeStore.prototype, "remember");
    const provider = functionModel({ respond: () => "done" });
    const handle = await createOmegaAgent({ provider, workspaceRoot: root });
    const running = eventsOf(handle);
    try {
      // Release even on RED: this test fails an assertion, never a hung test/collection timeout.
      await new Promise((resolve) => setTimeout(resolve, 2_300));
      const dispatchedBeforeOpenSettled = provider.calls;
      release();
      const events = await running;
      expect(dispatchedBeforeOpenSettled).toBe(1);
      assertMemoryless(provider, events, "timeout");
      expect(recall).not.toHaveBeenCalled(); expect(remember).not.toHaveBeenCalled();
    } finally { release(); await running.catch(() => undefined); await handle.close(); }
  }, 10_000);
});
