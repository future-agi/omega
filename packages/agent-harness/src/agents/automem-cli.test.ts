import { chmod, cp, lstat, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { scriptedModel } from "@omega/core/testing";
import { createOmegaAgent } from "./create.js";
import { runOmegaAgentsCli, OMEGA_AGENTS_HELP } from "./cli.js";
import { createOmegaAgentMemoryGate, memoryScopePaths } from "./memory.js";

const dirs: string[] = [];
beforeEach(() => { vi.stubGlobal("fetch", vi.fn(() => { throw new Error("network forbidden in auto-memory CLI tests"); })); });
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllGlobals(); await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });
async function workspace() { const dir = await realpath(await mkdtemp(path.join(tmpdir(), "omega-automem-cli-"))); dirs.push(dir); return dir; }
async function cli(...argv: string[]) {
  let stdout = "", stderr = "";
  const out = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { stdout += String(chunk); return true; });
  const err = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => { stderr += String(chunk); return true; });
  try { return { code: await runOmegaAgentsCli(argv), get stdout() { return stdout; }, get stderr() { return stderr; } }; }
  finally { out.mockRestore(); err.mockRestore(); }
}
async function seed(root: string, explicit = false) {
  const provider = scriptedModel({ turns: [{ toolCalls: [{ id: "remember", name: "memory_remember", arguments: { content: "Violet widgets use the project checks.", tags: ["project"] } }] }, "done"] });
  const handle = await createOmegaAgent({ provider, workspaceRoot: root, approval: () => true,
    ...(explicit ? { memory: { scope: "curated", gate: createOmegaAgentMemoryGate([{ sessionId: "writer", scope: "curated", rights: ["read", "write"] }]) } } : {}) });
  try { expect((await handle.run({ task: "Store the verified fact.", sessionId: "writer" })).status).toBe("completed"); }
  finally { await handle.close(); }
}

it("E3 CLI --no-memory opts out and conflicts with --memory", async () => {
  const root = await workspace();
  const result = await cli("run", "hello", "--model", "echo", "--workspace", root, "--no-memory", "--json");
  expect(result.code, result.stderr).toBe(0);
  const output = JSON.parse(result.stdout);
  expect(output.capabilities.find((c: { name: string }) => c.name === "long-term memory").status).toBe("unavailable");
  const conflict = await cli("run", "hello", "--model", "echo", "--workspace", root, "--no-memory", "--memory", "other", "--session", "s1");
  expect(conflict.code).toBe(2); expect(conflict.stderr).toContain("--no-memory cannot be combined with --memory");
  expect(OMEGA_AGENTS_HELP).toContain("--no-memory"); expect(OMEGA_AGENTS_HELP).toContain("omega agents memory list");
});

it("E6 lists full provenance as JSON and human lines; existing purge empties it", async () => {
  const root = await workspace(); await seed(root);
  const result = await cli("memory", "list", "--workspace", root, "--json");
  expect(result.code, result.stderr).toBe(0);
  const output = JSON.parse(result.stdout);
  expect(output).toMatchObject({ scope: "default", notes: [{ id: expect.stringMatching(/^mem_/), createdAt: expect.any(String), content: "Violet widgets use the project checks.", tags: ["project"], metadata: {
    origin: "assistant-remember-tool", omegaAgents: { auto: true, sessionId: "writer", turn: 0, writingTool: "memory_remember", turnTools: [], contentSources: ["none"], externalContentInTurn: false }
  } }] });
  const note = output.notes[0];
  const human = await cli("memory", "list", "--workspace", root);
  expect(human.stdout.replace(/\s+/gu, " ").trim()).toBe(`scope default · 1 notes ${note.content} ${note.id} ${note.createdAt} sources: none`);
  const purged = await cli("purge", "--workspace", root, "--memory", "default", "--json");
  expect(purged.code).toBe(0); expect(JSON.parse(purged.stdout).removed).toBe(true);
  expect(JSON.parse((await cli("memory", "list", "--workspace", root, "--json")).stdout)).toEqual({ scope: "default", notes: [] });
  expect(await lstat(memoryScopePaths(root, "default").dir).catch(() => undefined)).toBeUndefined();
});

it("list neither creates a scope, changes file modes/bytes, nor takes the writer lock", async () => {
  const empty = await workspace();
  const absent = await cli("memory", "list", "--workspace", empty, "--json");
  expect(absent.code, absent.stderr).toBe(0); expect(JSON.parse(absent.stdout)).toEqual({ scope: "default", notes: [] });
  expect(await readdir(empty)).toEqual([]);
  const root = await workspace(); await seed(root, true);
  const paths = memoryScopePaths(root, "curated");
  await chmod(paths.records, 0o644); await chmod(paths.dir, 0o755);
  await writeFile(paths.writeLock, "a reader must not touch this writer lock");
  const before = await readFile(paths.records, "utf8"), info = await lstat(paths.records), dirInfo = await lstat(paths.dir);
  const json = await cli("memory", "list", "--workspace", root, "--scope", "curated", "--json");
  expect(json.code, json.stderr).toBe(0);
  expect(JSON.parse(json.stdout).notes[0].metadata).toEqual({ omegaAgents: { sessionId: "writer" } });
  const human = await cli("memory", "list", "--workspace", root, "--scope", "curated");
  expect(human.stdout).toContain("sources: -");
  expect(await readFile(paths.records, "utf8")).toBe(before);
  const after = await lstat(paths.records);
  expect([after.mode, after.mtimeMs, after.size]).toEqual([info.mode, info.mtimeMs, info.size]);
  expect((await lstat(paths.dir)).mode).toBe(dirInfo.mode);
  expect(await readFile(paths.writeLock, "utf8")).toBe("a reader must not touch this writer lock");
});

it("list refuses linked, corrupt, foreign-workspace scopes and invalid arguments", async () => {
  const root = await workspace(); await seed(root, true);
  const paths = memoryScopePaths(root, "curated"), before = await readFile(paths.records, "utf8");
  const list = () => cli("memory", "list", "--workspace", root, "--scope", "curated", "--json");
  await writeFile(paths.records, "{"); expect((await list()).code).toBe(2);
  expect(await readFile(paths.records, "utf8")).toBe("{");
  await writeFile(paths.records, before);
  const copied = await workspace(); await cp(path.join(root, ".omega"), path.join(copied, ".omega"), { recursive: true });
  expect((await cli("memory", "list", "--workspace", copied, "--scope", "curated")).code).toBe(2);
  const outside = path.join(root, "outside.json"); await writeFile(outside, before);
  await rm(paths.records); await symlink(outside, paths.records);
  expect((await list()).code).toBe(2);
  expect(await readFile(outside, "utf8")).toBe(before);
  for (const args of [[], ["--workspace", root, "--scope", "../escape"], ["--workspace", root, "--json", "--json"], ["--workspace", root, "--unknown"]]) {
    expect((await cli("memory", "list", ...args)).code).toBe(2);
  }
});
