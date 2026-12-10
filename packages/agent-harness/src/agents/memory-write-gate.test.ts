import { mkdtemp, readFile, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ModelRequest } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { runOmegaAgentsCli } from "./cli.js";
import { createOmegaAgent } from "./create.js";
import { createOmegaAgentMemoryGate, memoryScopePaths, MemoryScopeStore, projectedWriteBytes, resolveMemoryOptions } from "./memory.js";

// L08-11 (2026-10-22 framework audit, decision D4 (a)): core's record stores screen every put by default. A
// `memory_remember` note that holds a secret must be refused as never written, not reported as a write of unknown
// outcome that blocks the rest of the run; personal data is stored masked, inside memory.maxBytes' bound.
const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });
async function open(extra: { readonly redactPii?: boolean } = {}): Promise<{ root: string; store: MemoryScopeStore; file: string }> {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-agents-memory-gate-"))); dirs.push(root);
  const memory = resolveMemoryOptions({ scope: "project", gate: createOmegaAgentMemoryGate(), ...extra })!;
  return { root, store: await MemoryScopeStore.open(root, memory, "alpha"), file: memoryScopePaths(root, "project").records };
}
const size = async (file: string) => (await stat(file).catch(() => undefined))?.size ?? 0;
const TOKEN = "ghp_" + "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789";

describe("Omega Agents memory_remember and the default write gate (L08-11)", () => {
  it("refuses a note that holds a secret as never written, and the next write of the run still lands", async () => {
    const { store, file } = await open();
    await expect(store.remember(`the deploy token is ${TOKEN}`, [], "alpha", undefined))
      .rejects.toThrow(/refused this note: it holds a secret \(secret\.github-token\); nothing was written/);
    expect(await size(file)).toBe(0);
    await expect(store.remember("The deploy window is Friday 18:00 UTC.", [], "alpha", undefined)).resolves.toMatch(/^mem_/);
    expect(await readFile(file, "utf8")).not.toContain(TOKEN);
  });

  it("stores personal data masked, and the projected growth still bounds what the store adds", async () => {
    const { store, file } = await open();
    const before = await size(file);
    await store.remember("Ask dana@example.com before the Friday deploy.", [], "alpha", undefined);
    const text = await readFile(file, "utf8");
    expect(text).not.toContain("dana@example.com");
    const stored = (JSON.parse(text) as { records: Array<{ content: string; metadata: { memoryGuard?: unknown } }> }).records[0]!;
    expect(stored.content).toBe("Ask [REDACTED:pii.email] before the Friday deploy.");
    const grew = await size(file) - before;
    const projected = projectedWriteBytes("project", stored.content, [], "alpha", { memoryGuard: stored.metadata.memoryGuard as never });
    expect(grew).toBeLessThanOrEqual(projected);
    expect(projected - grew).toBeLessThan(2_048);
  });
});

// Masking is never silent (R1-memory-b): at 61f9fe8bc a masked note was reported as `{ stored: true }` alone, and
// Omega Agents had no setting that kept personal data. Now the tool result names the kinds masked (never the
// values) and the setting, `memory.redactPii: false` (CLI `--memory-no-redact-pii`), which keeps it.
describe("Omega Agents memory_remember says what it masked", () => {
  it("the store reports the field and kinds masked, never the value, and names memory.redactPii and its flag", async () => {
    const { store } = await open();
    const { id, masked } = await store.rememberNote("Ask dana@example.com before the Friday deploy.", [], "alpha", undefined);
    expect(id).toMatch(/^mem_/);
    expect(masked).toEqual({ fields: ["content"], kinds: ["pii.email"], optIn: expect.stringContaining("memory.redactPii: false (CLI --memory-no-redact-pii)") });
    expect(JSON.stringify(masked)).not.toContain("dana");
  });

  it("the memory_remember tool result carries masked, so the agent can tell the user", async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-agents-memory-masked-"))); dirs.push(root);
    const seen: string[] = [];
    const provider = functionModel({ respond: (request: ModelRequest, { call: n }) => {
      if (n === 1) return { toolCalls: [{ id: "m1", name: "memory_remember", arguments: { content: "Invoices go to dana@example.com." } }] };
      seen.push(String(request.messages.find((m) => m.role === "tool" && m.toolCallId === "m1")?.content ?? "")); return "done";
    } });
    const gate = createOmegaAgentMemoryGate([{ sessionId: "alpha", scope: "project", rights: ["read", "write"] }]);
    const handle = await createOmegaAgent({ provider, workspaceRoot: root, memory: { scope: "project", gate }, approval: () => true });
    await handle.run({ task: "remember it", sessionId: "alpha" });
    await handle.close();
    expect(seen[0]).toMatch(/"stored":true/);
    expect(JSON.parse(seen[0]!)).toMatchObject({ masked: { fields: ["content"], kinds: ["pii.email"], optIn: expect.stringContaining("memory.redactPii: false") } });
    expect(seen[0]).not.toContain("dana@");
  });

  it("memory.redactPii: false keeps personal data as written, reports nothing masked, and still refuses a secret", async () => {
    const { store, file } = await open({ redactPii: false });
    const note = await store.rememberNote("Ask dana@example.com before the Friday deploy.", [], "alpha", undefined);
    expect(note.masked).toBeUndefined();
    expect(await readFile(file, "utf8")).toContain("dana@example.com");
    await expect(store.remember(`the deploy token is ${TOKEN}`, [], "alpha", undefined)).rejects.toThrow(/holds a secret/);
    expect(await readFile(file, "utf8")).not.toContain(TOKEN);
  });

  it("memory.redactPii must be a boolean, and --memory-no-redact-pii tunes automatic memory", async () => {
    expect(() => resolveMemoryOptions({ scope: "project", gate: createOmegaAgentMemoryGate(), redactPii: "no" as never })).toThrow(/memory\.redactPii must be true or false/);
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-agents-pii-tuning-"))); dirs.push(root);
    const env = process.env;
    const errors: string[] = [];
    const write = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string) => { errors.push(String(chunk)); return true; }) as typeof process.stderr.write;
    try {
      process.env = {};
      const code = await runOmegaAgentsCli(["run", "task", "--model", "echo", "--workspace", root, "--memory-no-redact-pii"]);
      expect(code, errors.join("")).toBe(0);
    } finally {
      process.env = env;
      process.stderr.write = write;
    }
    expect(errors.join("")).toContain("omega-agents: completed");
  });
});
