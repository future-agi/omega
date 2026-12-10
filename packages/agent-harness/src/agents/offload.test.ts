import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { JsonObject, ModelRequest } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { createOmegaAgent } from "./create.js";
import { OmegaAgentSessionError } from "./session-errors.js";
import { sessionPaths } from "./session-store.js";
import type { OmegaAgentEvent } from "./types.js";

// Deterministic function models only. The "model" reads ids out of its own request, as a real one would.
const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });
const BIG = Array.from({ length: 400 }, (_, i) => `line ${i}: ${i === 200 ? "MIDDLE-NEEDLE-4471" : "filler text for a long tool output"}`).join("\n");
async function workspace(): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "omega-agents-offload-"))); dirs.push(dir);
  await writeFile(path.join(dir, "big.txt"), BIG); await writeFile(path.join(dir, "big2.txt"), BIG.replace("4471", "5582"));
  await writeFile(path.join(dir, "big3.txt"), BIG.replace("4471", "6693"));
  return dir;
}
const call = (id: string, name: string, args: JsonObject) => ({ id, name, arguments: args });
const all = (request: ModelRequest) => JSON.stringify(request.messages);
const lastTool = (request: ModelRequest) => String(request.messages.filter((m) => m.role === "tool").at(-1)?.content ?? "");
const storedId = (request: ModelRequest) => /omega_expand \{\\?"id\\?":\\?"([a-z0-9]+)\\?"\}/.exec(all(request))?.[1];
const options = (root: string) => ({ workspaceRoot: root, context: { offload: { atChars: 2_000 } } });
async function errorOf(work: Promise<unknown>): Promise<OmegaAgentSessionError> {
  try { await work; } catch (error) { return error as OmegaAgentSessionError; } throw new Error("expected a refusal");
}

describe("Omega Agents durable output offload (Phase 2b)", () => {
  it("admits a large result as an excerpt with an id that omega_expand resolves (in memory for an independent run)", async () => {
    const root = await workspace();
    let expanded = "";
    const provider = functionModel({ respond: (request, { call: n }) => {
      if (n === 1) return { toolCalls: [call("read", "file_read", { path: "big.txt" })] };
      if (n === 2) { expect(lastTool(request)).toMatch(/^\[STORED OUTPUT x1 /); expect(lastTool(request)).not.toContain("MIDDLE-NEEDLE"); return { toolCalls: [call("x", "omega_expand", { id: storedId(request)! })] }; }
      expanded = lastTool(request); return "found it";
    } });
    const handle = await createOmegaAgent({ provider, ...options(root), persistence: "ephemeral" });
    const events: OmegaAgentEvent[] = [];
    for await (const event of handle.stream("Find the needle.")) events.push(event);
    const result = (events.at(-1) as Extract<OmegaAgentEvent, { type: "finish" }>).result;
    expect(result.status).toBe("completed"); expect(expanded).toContain("MIDDLE-NEEDLE-4471");
    expect(provider.requests[0]!.tools.map((t) => t.name)).toContain("omega_expand");
    expect(events.find((e) => e.type === "context" && e.action === "offloaded")).toMatchObject({ id: "x1", tool: "file_read" });
    expect(result.context).toEqual({ compactions: 0, summarizerCalls: 0, offloaded: 1 });
    // The structured event keeps the real result; only the transcript message is an excerpt.
    expect(JSON.stringify(events.find((e) => e.type === "tool-result" && e.tool === "file_read"))).toContain("MIDDLE-NEEDLE-4471");
    expect(await readdir(root)).toEqual(["big.txt", "big2.txt", "big3.txt"]);
    await handle.close();
  });

  it("a named session stores the full output under the session, retrievable by a fresh handle; file tools cannot reach it", async () => {
    const root = await workspace();
    const first = functionModel({ respond: (_request, { call: n }) => n === 1 ? { toolCalls: [call("read", "file_read", { path: "big.txt" })] } : "stored" });
    const a = await createOmegaAgent({ provider: first, ...options(root) });
    expect((await a.run({ task: "Read big.txt.", sessionId: "keep" })).status).toBe("completed"); await a.close();
    const outputs = path.join(sessionPaths(root, "keep").dir, "outputs");
    const [file] = await readdir(outputs);
    expect(file).toMatch(/^o[0-9a-f]{12}\.json$/);
    const stored = JSON.parse(await readFile(sessionPaths(root, "keep").state, "utf8"));
    expect(JSON.stringify(stored.history)).not.toContain("MIDDLE-NEEDLE"); expect(JSON.stringify(stored.history)).toContain(file!.slice(0, 13));
    let expanded = "", probe = "";
    const second = functionModel({ respond: (request, { call: n }) => {
      if (n === 1) return { toolCalls: [call("x", "omega_expand", { id: storedId(request)! }),
        call("peek", "file_read", { path: path.relative(root, path.join(outputs, file!)) })] };
      expanded = request.messages.find((m) => m.role === "tool" && m.toolCallId === "x")?.content as string;
      probe = String(request.messages.find((m) => m.role === "tool" && m.toolCallId === "peek")?.content); return "ok";
    } });
    const b = await createOmegaAgent({ provider: second, ...options(root) });
    expect((await b.run({ task: "Find the needle in the stored output.", sessionId: "keep" })).status).toBe("completed");
    expect(expanded).toContain("MIDDLE-NEEDLE-4471"); expect(probe).toMatch(/Protected workspace path refused/);
    await b.close();
  });

  it("bounds stored outputs (oldest evicted, then reported unavailable) and refuses tampered or foreign content", async () => {
    const root = await workspace();
    const reads = functionModel({ respond: (_r, { call: n }) => n <= 3 ? { toolCalls: [call(`r${n}`, "file_read", { path: ["big.txt", "big2.txt", "big3.txt"][n - 1]! })] } : "read three" });
    const a = await createOmegaAgent({ provider: reads, workspaceRoot: root, context: { offload: { atChars: 2_000, maxEntries: 2 } } });
    expect((await a.run({ task: "Read all.", sessionId: "bound" })).status).toBe("completed"); await a.close();
    const outputs = path.join(sessionPaths(root, "bound").dir, "outputs");
    expect(await readdir(outputs)).toHaveLength(2);
    const ids = [...JSON.stringify(JSON.parse(await readFile(sessionPaths(root, "bound").state, "utf8")).history).matchAll(/STORED OUTPUT (o[0-9a-f]{12})/g)].map((m) => m[1]!);
    expect(ids).toHaveLength(3);
    const kept = (await readdir(outputs)).map((name) => name.slice(0, 13));
    const evicted = ids.find((id) => !kept.includes(id))!;
    // Tamper with one kept output: same JSON shape, content changed, hash no longer matches.
    const victim = path.join(outputs, `${kept[0]}.json`);
    const record = JSON.parse(await readFile(victim, "utf8")); record.content = record.content.replace("filler", "FORGED");
    await writeFile(victim, JSON.stringify(record));
    const answers: Record<string, string> = {};
    const probe = functionModel({ respond: (request, { call: n }) => {
      if (n === 1) return { toolCalls: [evicted, kept[0]!, kept[1]!, "../state"].map((id, i) => call(`e${i}`, "omega_expand", { id })) };
      for (const m of request.messages) if (m.role === "tool" && m.toolCallId) answers[m.toolCallId] = String(m.content);
      return "checked";
    } });
    const b = await createOmegaAgent({ provider: probe, workspaceRoot: root, context: { offload: { atChars: 2_000, maxEntries: 2 } } });
    expect((await b.run({ task: "Expand.", sessionId: "bound" })).status).toBe("completed"); await b.close();
    expect(answers.e0).toMatch(/not available \(never stored, evicted/);
    expect(answers.e1).toMatch(/corrupt or belongs to another session; refused/);
    expect(answers.e2).toContain("filler text"); expect(answers.e3).toMatch(/no stored output/);
    expect(JSON.stringify(answers)).not.toContain(".omega");
  });

  it("refuses an unexpected entry or a symlinked outputs directory before any model call, leaving state untouched", async () => {
    const root = await workspace();
    const ok = functionModel({ respond: () => "fine" });
    const a = await createOmegaAgent({ provider: ok, ...options(root) });
    await a.run({ task: "start", sessionId: "odd" }); await a.close();
    const outputs = path.join(sessionPaths(root, "odd").dir, "outputs");
    const before = await readFile(sessionPaths(root, "odd").state, "utf8");
    await writeFile(path.join(outputs, ".DS_Store"), "ignored"); await writeFile(path.join(outputs, "notes.json"), "planted");
    const never = functionModel({ respond: () => "never" });
    const b = await createOmegaAgent({ provider: never, ...options(root) });
    expect((await errorOf(b.run({ task: "go", sessionId: "odd" }))).code).toBe("corrupt");
    await rm(outputs, { recursive: true }); const elsewhere = path.join(root, "elsewhere"); await mkdir(elsewhere); await symlink(elsewhere, outputs);
    expect((await errorOf(b.run({ task: "go", sessionId: "odd" }))).code).toBe("unsafe_path");
    expect(never.calls).toBe(0); expect(await readFile(sessionPaths(root, "odd").state, "utf8")).toBe(before);
    await b.close();
  });

  it("keeps the threshold literal: re-reading the same large file is offloaded again, not promoted into the transcript", async () => {
    const root = await workspace();
    const provider = functionModel({ respond: (_r, { call: n }) => n <= 2 ? { toolCalls: [call(`r${n}`, "file_read", { path: "big.txt" })] } : "read twice" });
    const handle = await createOmegaAgent({ provider, ...options(root) });
    const result = await handle.run("Read big.txt twice.");
    expect(result.context?.offloaded).toBe(2);
    expect(provider.requests[2]!.messages.filter((m) => m.role === "tool").every((m) => /^\[STORED OUTPUT o[0-9a-f]{12} /.test(String(m.content)))).toBe(true);
    expect(JSON.stringify(provider.requests[2]!.messages)).not.toContain("MIDDLE-NEEDLE");
    await handle.close();
  });
});
