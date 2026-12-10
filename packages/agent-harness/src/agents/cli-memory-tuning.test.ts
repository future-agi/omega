import { mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createOmegaAgent } from "./create.js";
import { runOmegaAgentsCli } from "./cli.js";
import { resolveMemoryOptions } from "./memory.js";
import { sessionPaths } from "./session-store.js";
import type { StoredSession } from "./session-schema.js";
import type { CreateOmegaAgentOptions } from "./types.js";

// Keep the real factory, echo provider, policy resolver and durable session path.
// Only replace the host environment with an empty synthetic one and capture options.
vi.mock("./create.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./create.js")>();
  return { ...actual, createOmegaAgent: vi.fn((options: CreateOmegaAgentOptions) =>
    actual.createOmegaAgent({ ...options, env: {} })) };
});

const dirs: string[] = [];
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("fetch", vi.fn(() => { throw new Error("network forbidden in memory tuning tests"); }));
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
async function workspace() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-memory-tuning-")));
  dirs.push(root);
  return root;
}
async function cli(root: string, ...flags: string[]) {
  let stdout = "", stderr = "";
  const out = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { stdout += String(chunk); return true; });
  const err = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => { stderr += String(chunk); return true; });
  try {
    const code = await runOmegaAgentsCli(["run", "hello memory", "--model", "echo", "--workspace", root, "--json", ...flags]);
    return { code, stdout, stderr };
  } finally { out.mockRestore(); err.mockRestore(); }
}
async function state(root: string, sessionId: string): Promise<StoredSession> {
  return JSON.parse(await readFile(sessionPaths(root, sessionId).state, "utf8")) as StoredSession;
}
function requestedMemory() {
  const memory = vi.mocked(createOmegaAgent).mock.calls.at(-1)![0].memory;
  if (memory === undefined || memory === false) throw new Error("Expected memory policy options");
  return memory;
}
const automatic = { memory: { scope: "default", auto: true } };
const tunings = [
  { label: "byte cap", flags: ["--memory-max-bytes", "8000000"], policy: { maxBytes: 8_000_000, redactPii: true } },
  { label: "PII retention", flags: ["--memory-no-redact-pii"], policy: { maxBytes: 4_000_000, redactPii: false } },
  { label: "combined policy", flags: ["--memory-max-bytes", "8000000", "--memory-no-redact-pii"], policy: { maxBytes: 8_000_000, redactPii: false } }
] as const;

describe.each(tunings)("MEMORY-002 $label", ({ flags, policy }) => {
  it("continues an existing default automatic-memory session without changing its fingerprint", async () => {
    const root = await workspace();
    const first = await cli(root, "--session", "cap-demo");
    expect(first.code, first.stderr).toBe(0);
    expect(vi.mocked(createOmegaAgent).mock.calls.at(-1)![0].memory).toBeUndefined();
    const before = await state(root, "cap-demo");
    expect(before.config.features).toEqual(automatic);

    // BASE exits 2 here: each tuning flag requires --memory. Adding that flag
    // instead selects manual memory and mismatches the stored automatic identity.
    const tuned = await cli(root, "--session", "cap-demo", ...flags);
    expect(tuned.code, tuned.stderr).toBe(0);
    expect(JSON.parse(tuned.stdout)).toMatchObject({ status: "completed", session: { id: "cap-demo", durable: true, restoredMessages: 2 } });
    const memory = requestedMemory();
    expect(memory.gate).toBeUndefined();
    expect(resolveMemoryOptions(memory)).toMatchObject({ scope: "default", auto: true, ...policy });
    const after = await state(root, "cap-demo");
    expect(after.config).toEqual(before.config);
    expect(after.fingerprint).toBe(before.fingerprint);

    // Tuning is per-run policy, not a new pinned feature or a persisted default.
    const untuned = await cli(root, "--session", "cap-demo");
    expect(untuned.code, untuned.stderr).toBe(0);
    expect(JSON.parse(untuned.stdout)).toMatchObject({ session: { id: "cap-demo", durable: true, restoredMessages: 4 } });
    expect((await state(root, "cap-demo")).fingerprint).toBe(before.fingerprint);
  });

  it("starts a generated automatic session with tuning and continues it without tuning", async () => {
    const root = await workspace();
    const first = await cli(root, ...flags);
    expect(first.code, first.stderr).toBe(0);
    const result = JSON.parse(first.stdout);
    expect(result).toMatchObject({ status: "completed", session: { id: expect.any(String), durable: true, restoredMessages: 0 } });
    expect(resolveMemoryOptions(requestedMemory())).toMatchObject({ scope: "default", auto: true, ...policy });
    const before = await state(root, result.session.id);
    expect(before.config.features).toEqual(automatic);
    const next = await cli(root, "--session", result.session.id);
    expect(next.code, next.stderr).toBe(0);
    expect(JSON.parse(next.stdout)).toMatchObject({ session: { id: result.session.id, durable: true, restoredMessages: 2 } });
    expect((await state(root, result.session.id)).fingerprint).toBe(before.fingerprint);
  });

  it("keeps explicit memory manual and its grant scoped to the named session", async () => {
    const root = await workspace();
    const first = await cli(root, "--session", "manual", "--memory", "notes");
    expect(first.code, first.stderr).toBe(0);
    const before = await state(root, "manual");
    const next = await cli(root, "--session", "manual", "--memory", "notes", ...flags);
    expect(next.code, next.stderr).toBe(0);
    expect(JSON.parse(next.stdout)).toMatchObject({ session: { id: "manual", durable: true, restoredMessages: 2 } });
    const memory = requestedMemory();
    expect(memory.auto).toBeUndefined();
    expect(resolveMemoryOptions(memory)).toMatchObject({ scope: "notes", ...policy });
    for (const right of ["read", "write"] as const) {
      expect(memory.gate!.evaluate({ sessionId: "manual", scope: "notes", right }).allowed).toBe(true);
      expect(memory.gate!.evaluate({ sessionId: "other", scope: "notes", right }).allowed).toBe(false);
      expect(memory.gate!.evaluate({ sessionId: "manual", scope: "default", right }).allowed).toBe(false);
    }
    const after = await state(root, "manual");
    expect(after.config.features).toEqual({ memory: { scope: "notes" } });
    expect(after.config).toEqual(before.config);
    expect(after.fingerprint).toBe(before.fingerprint);
  });

  it("still requires --session for an explicit --memory scope", async () => {
    const root = await workspace();
    const result = await cli(root, "--memory", "notes", ...flags);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("--memory requires --session");
    expect(createOmegaAgent).not.toHaveBeenCalled();
    expect(await readdir(root)).toEqual([]);
  });

  it.each(["--no-memory", "--ephemeral"])("rejects %s with tuning before creating an agent or workspace state", async (mode) => {
    const root = await workspace();
    const result = await cli(root, mode, ...flags);
    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Memory tuning flags cannot be combined with --no-memory or --ephemeral");
    expect(createOmegaAgent).not.toHaveBeenCalled();
    expect(await readdir(root)).toEqual([]);
  });
});

it.each([
  ["64k", "--memory-max-bytes requires an integer"],
  ["63999", "memory.maxBytes must be an integer in 64000..256000000"],
  ["256000001", "memory.maxBytes must be an integer in 64000..256000000"],
  ["9007199254740992", "memory.maxBytes must be an integer in 64000..256000000"]
])("MEMORY-002 validates automatic memory cap %s before any workspace state is written", async (value, message) => {
  const root = await workspace();
  const result = await cli(root, "--memory-max-bytes", value);
  expect(result.code).toBe(2);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain(message);
  expect(await readdir(root)).toEqual([]);
});
