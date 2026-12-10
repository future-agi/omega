import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { memoryCommand } from "./memory-command.js";

// A bare `omega memory list` keeps the operator view (every tenant's records), and says so: its first
// line in text, an `allTenants` field in --json.
const ALL_TENANTS_LINE = "Listing records of ALL tenants (no --org-id, --workspace-id, --owner-id, --user-id, --agent-id or --session-id given).";

describe("a bare omega memory list says it lists ALL tenants", () => {
  let tmp: string;
  let store: string;
  beforeEach(async () => {
    tmp = await mkdtemp(path.join(tmpdir(), "omega-memory-list-all-tenants-"));
    store = path.join(tmp, "memory.json");
    for (const [workspace, kind] of [["ws_1", "semantic"], ["ws_2", "procedural"]] as const) {
      const code = await memoryCommand(
        ["put", "--store", store, "--scope", "workspace", "--workspace-id", workspace, "--kind", kind, "--importance", "0.5", "--content", `${workspace} roadmap`, "--json"],
        { stdout: { write: () => true }, stdin: process.stdin }
      );
      expect(code).toBe(0);
    }
  });
  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true });
  });

  async function list(args: string[]): Promise<{ code: number; stdout: string }> {
    let stdout = "";
    const code = await memoryCommand(["list", "--store", store, ...args], { stdout: { write: (chunk: string) => ((stdout += chunk), true) }, stdin: process.stdin });
    return { code, stdout };
  }

  it("with no tenant flag, the first line says so, then every tenant's records follow", async () => {
    const r = await list([]);
    expect(r.code).toBe(0);
    const lines = r.stdout.trimEnd().split("\n");
    expect(lines[0]).toBe(ALL_TENANTS_LINE);
    expect(lines.slice(1).map((line) => line.replace(/^\S+ /u, ""))).toEqual(["workspace/semantic ws_1 roadmap", "workspace/procedural ws_2 roadmap"]);
  });

  it("a filter that names no tenant (--kind) still lists ALL tenants, and says so", async () => {
    const r = await list(["--kind", "procedural"]);
    expect(r.stdout.split("\n")[0]).toBe(ALL_TENANTS_LINE);
    expect(r.stdout.trimEnd().split("\n")).toHaveLength(2);
  });

  it.each([[["--workspace-id", "ws_1"]], [["--org-id", "acme"]], [["--owner-id", "ada"]], [["--user-id", "ada"]], [["--agent-id", "a1"]], [["--session-id", "s1"]]])(
    "%j names a tenant: no ALL-tenants line",
    async (args) => {
      const r = await list([...args]);
      expect(r.code).toBe(0);
      expect(r.stdout).not.toContain("ALL tenants");
    }
  );

  it("--json carries allTenants instead of the line: true with no tenant flag, false with one", async () => {
    const bare = await list(["--json"]);
    const parsed = JSON.parse(bare.stdout) as { allTenants?: boolean; count: number };
    expect(bare.stdout).not.toContain("Listing records");
    expect(parsed.allTenants).toBe(true);
    expect(parsed.count).toBe(2);
    const scoped = JSON.parse((await list(["--workspace-id", "ws_1", "--json"])).stdout) as { allTenants?: boolean; count: number };
    expect(scoped.allTenants).toBe(false);
    expect(scoped.count).toBe(1);
  });

  it("omega memory --help says what a bare list shows", async () => {
    let stdout = "";
    await memoryCommand(["--help"], { stdout: { write: (chunk: string) => ((stdout += chunk), true) }, stdin: process.stdin });
    const at = stdout.split("\n").findIndex((line) => line.startsWith("  omega memory list "));
    expect(stdout.split("\n").slice(at + 1, at + 3)).toEqual([
      "      List memory records. With no --org-id, --workspace-id, --owner-id, --user-id, --agent-id or --session-id it",
      '      lists ALL tenants\' records, and its first line says so (with --json: "allTenants": true).'
    ]);
  });
});
