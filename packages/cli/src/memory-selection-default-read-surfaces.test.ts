import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileMemoryStore } from "@omega/memory/stores";
import { setDefaultMemorySelectorSource } from "@omega/memory/machinery";
import { memoryCommand, type MemoryCommandIo } from "./memory-command.js";

// Guard beside the byte pin in memory-selection-default-surfaces.test.ts: the memory-command.ts surfaces that the
// re-pinned bytes add or reroute (the --user and --project read aliases, a multi-tenant search through the tenant
// gate's query copy, the empty-result line, `memory erase` and `memory block delete`) run with a configured
// answer-time selector installed, and none of them calls it. Evidence class: deterministic fixtures through the
// public CLI entry (memoryCommand) on a FileMemoryStore in a temp folder; no provider. Synthetic data only.

const dirs: string[] = [];
afterEach(async () => {
  setDefaultMemorySelectorSource(undefined);
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function run(args: readonly string[]): Promise<{ readonly code: number; readonly stdout: string }> {
  const out: string[] = [];
  const io: MemoryCommandIo = { stdout: { write: (chunk: string) => { out.push(chunk); } }, stdin: (async function* () {})() };
  const quiet = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    return { code: await memoryCommand([...args], io), stdout: out.join("") };
  } finally {
    quiet.mockRestore();
  }
}

describe("re-pinned memory-command read and erase surfaces stay off answer-time selection", () => {
  it("aliased, multi-tenant and empty searches, an aliased list, block delete and erase invoke no configured selector", { timeout: 60_000 }, async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-selection-read-surfaces-")); dirs.push(dir);
    const file = path.join(dir, "memory.json");
    const select = vi.fn(async () => ({ text: "[m1]" }));
    setDefaultMemorySelectorSource(() => ({ select }));
    const store = new FileMemoryStore(file, { embedder: null, lexical: false });
    for (let index = 0; index < 6; index += 1) {
      await store.put({ scope: "user", ownerId: "lee", workspaceId: "acme", orgId: "o", content: `orbit ledger note ${index}`, tags: [], importance: 0.5 });
    }

    const aliased = await run(["search", "--store", file, "--query", "orbit ledger", "--scope", "user", "--user", "lee", "--project", "acme", "--org-id", "o", "--limit", "2", "--json"]);
    expect(aliased.code).toBe(0);
    expect(JSON.parse(aliased.stdout).results.length).toBeGreaterThan(0);

    const tenant = await run(["search", "--store", file, "--query", "orbit ledger", "--scope", "user", "--tenancy", "multi-tenant", "--org-id", "o", "--owner-id", "lee", "--workspace-id", "acme", "--limit", "2", "--json"]);
    expect(tenant.code).toBe(0);
    expect(JSON.parse(tenant.stdout).results.length).toBeGreaterThan(0);

    const empty = await run(["search", "--store", file, "--query", "orbit ledger", "--user", "dana"]);
    expect(empty.code).toBe(0);
    expect(empty.stdout).toMatch(/^0 results /mu);

    const listed = await run(["list", "--store", file, "--user", "lee", "--project", "acme", "--json"]);
    expect(listed.code).toBe(0);
    expect(JSON.parse(listed.stdout).count).toBe(6);

    const created = await run(["block", "create", "--store", file, "--label", "goal", "--content", "orbit goal", "--scope", "workspace", "--workspace-id", "acme", "--json"]);
    expect(created.code).toBe(0);
    const erasedBlock = await run(["block", "delete", "--label", "goal", "--workspace-id", "acme", "--store", file, "--json"]);
    expect(erasedBlock.code).toBe(0);

    const erased = await run(["erase", "--store", file, "--user", "lee", "--receipt-dir", path.join(dir, "receipts"), "--json"]);
    expect(erased.code).toBe(0);
    expect(await new FileMemoryStore(file, { embedder: null, lexical: false }).list()).toEqual([]);

    expect(select).not.toHaveBeenCalled();
  });
});
