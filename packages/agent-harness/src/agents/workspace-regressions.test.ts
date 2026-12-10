import { link, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { LocalSandbox, createCorePersonalTools, type JsonObject, type Sandbox, type ToolExecutionContext } from "@omega/core";
import { scriptedModel } from "@omega/core/testing";
import { createOmegaAgent } from "./create.js";
import { createAgentWorkspace } from "./workspace.js";
import type { OmegaAgentEvent } from "./types.js";

const dirs: string[] = [];
async function fixture() { const root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-workspace-regression-"))); dirs.push(root); return root; }
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });
const call = (id: string, name: string, args: JsonObject) => ({ id, name, arguments: args });
async function tools(root: string, calls: ReturnType<typeof call>[], env: NodeJS.ProcessEnv = {}) {
  const provider = scriptedModel({ turns: [{ toolCalls: calls }, "Complete."] });
  const agent = await createOmegaAgent({ provider, workspaceRoot: root, env, approval: () => true });
  const events: OmegaAgentEvent[] = [];
  try { for await (const event of agent.stream("Execute fixture")) events.push(event); }
  finally { await agent.close(); }
  return { provider, results: events.filter((event) => event.type === "tool-result") };
}

it.each(["absolute", "relative"])("protects %s credential configuration from read/search/approved edit and write", async (form) => {
  const root = await fixture(), file = path.join(root, "auth.json"), marker = "synthetic ordinary credential marker";
  await writeFile(file, marker);
  const env = { GOOGLE_APPLICATION_CREDENTIALS: form === "relative" ? path.relative(process.cwd(), file) : file };
  const envBefore = { ...env };
  const { results, provider } = await tools(root, [
    call("r", "file_read", { path: "auth.json" }), call("s", "workspace_search", { query: "ordinary credential" }),
    call("w", "file_write", { path: "auth.json", content: "overwritten" }),
    call("e", "workspace_edit", { path: "auth.json", oldText: "marker", newText: "lost" })
  ], env);
  expect(results).toHaveLength(4); expect(results.every((result) => !result.ok)).toBe(true);
  expect(JSON.stringify(provider.requests)).not.toContain(marker);
  expect(await readFile(file, "utf8")).toBe(marker); expect(env).toEqual(envBefore);
});

it("allows outside provider credentials without treating the same basename in the workspace as credentials", async () => {
  const root = await fixture(), outside = await fixture(), file = path.join(outside, "auth.json");
  const config = JSON.stringify({ client_email: "fixture@example.invalid", private_key: "synthetic-not-a-real-key", project_id: "fixture-only" });
  await writeFile(file, config); await writeFile(path.join(root, "auth.json"), "ordinary workspace content");
  const env = { GOOGLE_APPLICATION_CREDENTIALS: path.relative(process.cwd(), file) };
  // Construction only: parsing real provider configuration needs no model/network call.
  const providerHandle = await createOmegaAgent({ model: "vertex:fixture-only", workspaceRoot: root, env });
  await providerHandle.close();
  const { results } = await tools(root, [call("r", "file_read", { path: "auth.json" })], env);
  expect(results[0]?.ok).toBe(true); expect(await readFile(file, "utf8")).toBe(config);
  expect(env.GOOGLE_APPLICATION_CREDENTIALS).toBe(path.relative(process.cwd(), file));
});

it("pages only visible entries without losing offsets to hidden names", async () => {
  const root = await fixture();
  await Promise.all([".hidden", "a.txt", "b.txt", "b-secret.txt", "c.txt", "d.txt"].map((name) => writeFile(path.join(root, name), "fixture")));
  const { results } = await tools(root, [call("first", "file_list", { path: ".", maxEntries: 3 }), call("next", "file_list", { path: ".", maxEntries: 3, offset: 3 })]);
  expect(results.every((result) => result.ok)).toBe(true);
  expect(results[0]?.result.content).toMatchObject({ entries: ["a.txt", "b.txt", "c.txt"], truncated: true, nextOffset: 3, totalEntries: 4 });
  expect(results[1]?.result.content).toMatchObject({ entries: ["d.txt"], offset: 3, totalEntries: 4 });
  expect(results[1]?.result.content).not.toHaveProperty("nextOffset");
});

it("refuses a directory beyond the continuable window instead of returning a false final page", async () => {
  const root = await fixture();
  await Promise.all(Array.from({ length: 1001 }, (_, n) => writeFile(path.join(root, `item-${String(n).padStart(4, "0")}`), "")));
  const { results } = await tools(root, [call("list", "file_list", { path: ".", maxEntries: 3 })]);
  expect(results[0]?.ok).toBe(false); expect(results[0]?.result.error).toMatch(/paging window/);
  const sandbox = createAgentWorkspace(root, new AbortController().signal);
  await expect(sandbox.listEntriesBounded!(".", { maxEntries: 1001 })).rejects.toThrow(/maxEntries/);
});

it("reports a deadline-limited directory as incomplete", async () => {
  const root = await fixture();
  vi.spyOn(LocalSandbox.prototype, "listEntriesBounded").mockResolvedValue({ entries: [], complete: false, truncated: true, enumeratedEntries: 5, stopReason: "deadline" });
  const { results } = await tools(root, [call("list", "file_list", { path: ".", maxEntries: 3 })]);
  expect(results[0]?.result.content).toMatchObject({ truncated: true, stopReason: "time_limit", entries: [] });
  expect(results[0]?.result.content).not.toHaveProperty("totalEntries");
});

it.each([
  ["﻿alpha\r\nbeta", "beta", "gamma", "﻿alpha\r\ngamma"],
  ["﻿alpha\r\nbeta\r\n", "beta", "gamma\ndelta", "﻿alpha\r\ngamma\r\ndelta\r\n"],
  ["alpha\nbeta", "\n", " ", "alpha beta"],
  ["alpha\tbeta", "\t", " ", "alpha beta"],
  ["alpha  beta", "  ", "_", "alpha_beta"],
  ["alpha\nbeta\n", "beta", "gamma\r\ndelta", "alpha\ngamma\ndelta\n"],
  ["alpha\r\nbeta\ngamma", "gamma", "delta", "alpha\r\nbeta\ndelta"],
  ["alpha\rbeta", "beta", "gamma\ndelta", "alpha\rgamma\rdelta"]
])("edits preserve BOM and original line endings (%j)", async (before, oldText, newText, expected) => {
  const root = await fixture(), file = path.join(root, "input.txt"); await writeFile(file, Buffer.from(before!));
  const { results } = await tools(root, [call("edit", "workspace_edit", { path: "input.txt", oldText: oldText!, newText: newText! })]);
  expect(results[0]?.ok).toBe(true); expect(await readFile(file)).toEqual(Buffer.from(expected!));
});

it.each([["a\nb\nc", "\n"], ["alpha", ""], ["aaa", "aa"], ["alpha", "missing"]])("rejects empty, ambiguous or absent exact edits (%j)", async (before, oldText) => {
  const root = await fixture(), file = path.join(root, "input.txt"); await writeFile(file, before!);
  const { results } = await tools(root, [call("edit", "workspace_edit", { path: "input.txt", oldText: oldText!, newText: "bad" })]);
  expect(results[0]?.ok).toBe(false); expect(await readFile(file, "utf8")).toBe(before);
});

it("rejects invalid UTF-8 without lossy rewrites", async () => {
  const root = await fixture(), file = path.join(root, "input.txt"), bytes = Buffer.from([0x61, 0xff]); await writeFile(file, bytes);
  const { results } = await tools(root, [call("edit", "workspace_edit", { path: "input.txt", oldText: "a", newText: "b" })]);
  expect(results[0]?.ok).toBe(false); expect(await readFile(file)).toEqual(bytes);
});

it("tells the model what file_write replaced, a file the workspace cannot read as text included", async () => {
  // Past the 256,000-byte read cap; Latin-1, which readFile's strict UTF-8 decoder refuses; a BOM, which it drops.
  const root = await fixture(), prices = Buffer.from("item;price\ncafé;£3\n", "latin1"), notes = "existing notes\n";
  await writeFile(path.join(root, "big.log"), `${"x".repeat(256_000)}\n`); await writeFile(path.join(root, "prices.csv"), prices);
  await writeFile(path.join(root, "bom.txt"), "\u{FEFF}replacement\n"); await writeFile(path.join(root, "NOTES.md"), notes);
  const content = "replacement\n", bytes = Buffer.byteLength(content), files = ["big.log", "prices.csv", "bom.txt", "new.md", "NOTES.md"];
  const { results, provider } = await tools(root, files.map((file, index) => call(`write-${index}`, "file_write", { path: file, content })));
  expect(results.every((result) => result.ok)).toBe(true);
  const sent = (provider.requests.at(-1)?.messages ?? []).filter((message) => message.role === "tool")
    .map((message) => JSON.parse(String(message.content)) as JsonObject);
  expect(Object.fromEntries(sent.map((result) => [String(result.path), result]))).toEqual({
    "big.log": { path: "big.log", bytes, replaced: true, evidence: { path: "big.log" } },
    "prices.csv": { path: "prices.csv", bytes, replaced: true, previousBytes: prices.byteLength, evidence: { path: "prices.csv" } },
    // Not `unchanged`: the write dropped the BOM.
    "bom.txt": { path: "bom.txt", bytes, replaced: true, previousBytes: 3 + bytes, evidence: { path: "bom.txt" } },
    "new.md": { path: "new.md", bytes, evidence: { path: "new.md" } },
    "NOTES.md": { path: "NOTES.md", bytes, replaced: true, previousBytes: Buffer.byteLength(notes), evidence: { path: "NOTES.md" } }
  });
  for (const file of files) expect(await readFile(path.join(root, file))).toEqual(Buffer.from(content));
});

it("reads the old file once before file_write, once more past the read cap, and never again after a refusal", async () => {
  const root = await fixture(); await writeFile(path.join(root, "big.log"), `${"x".repeat(256_000)}\n`); await writeFile(path.join(root, "notes.md"), "existing notes\n");
  const workspace = createAgentWorkspace(root, new AbortController().signal), reads: string[] = [];
  // Every read the workspace serves, as text or bytes, with the byte bound when one is asked for.
  const sandbox: Sandbox = { ...workspace,
    readFile: async (file) => { reads.push(`text ${file}`); return workspace.readFile(file); },
    readFileBytes: async (file, maxBytes) => { reads.push(`bytes ${file}${maxBytes === undefined ? "" : ` ${maxBytes}`}`); return workspace.readFileBytes!(file, maxBytes); } };
  const fileWrite = createCorePersonalTools().find((tool) => tool.name === "file_write")!;
  const write = (file: string) => fileWrite.execute({ path: file, content: "replacement\n" }, { sandbox } as ToolExecutionContext);
  // Past the cap: the byte read fails, and one byte shows the file is there. A text read would fail the same way.
  expect(await write("big.log")).toMatchObject({ replaced: true }); expect(reads.splice(0)).toEqual(["bytes big.log", "bytes big.log 1"]);
  // A protected name: the read is refused, then the write; a second read would only be refused again.
  await expect(write("secrets.txt")).rejects.toThrow("Protected workspace path refused"); expect(reads.splice(0)).toEqual(["bytes secrets.txt"]);
  expect(await write("notes.md")).toMatchObject({ replaced: true, previousBytes: 15 }); expect(reads.splice(0)).toEqual(["bytes notes.md"]);
  expect(await write("new.md")).not.toHaveProperty("replaced"); expect(reads.splice(0)).toEqual(["bytes new.md"]);
});

it("accepts root-workspace children through lexical and canonical guards without bypassing link policy", async () => {
  // This fixture must not live beneath a dot-prefixed temporary workspace when the sandbox root is `/`:
  // the application path policy intentionally refuses hidden components.
  const temp = await realpath("/tmp");
  const root = await realpath(await mkdtemp(path.join(temp, "omega-root-regression-")));
  dirs.push(root);
  const rel = path.relative("/", root);
  await writeFile(path.join(root, "input.txt"), "root fixture");
  await link(path.join(root, "input.txt"), path.join(root, "hard.txt"));
  await symlink("input.txt", path.join(root, "alias.txt"));
  await writeFile(path.join(root, "ordinary.txt"), "plain");
  await mkdir(path.join(root, "nested"));
  const sandbox = createAgentWorkspace("/", new AbortController().signal);
  expect(await sandbox.realPath!("ordinary-fixture.txt")).toBe("/ordinary-fixture.txt");
  expect(await sandbox.readFile(`${rel}/ordinary.txt`)).toBe("plain");
  await sandbox.writeFile(`${rel}/nested/new.txt`, "inside root");
  expect(await readFile(path.join(root, "nested/new.txt"), "utf8")).toBe("inside root");
  await expect(sandbox.readFile(`${rel}/hard.txt`)).rejects.toThrow(/link traversal/);
  await expect(sandbox.readFile(`${rel}/alias.txt`)).rejects.toThrow(/link traversal/);
  await expect(sandbox.realPath!("../ordinary-fixture.txt")).rejects.toThrow(/Protected/);
  await expect(sandbox.readFile(path.join(root, "ordinary.txt"))).rejects.toThrow(/relative/);
});
