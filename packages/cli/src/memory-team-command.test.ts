import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { memoryCommand } from "./memory-command.js";

// `omega memory team`: the managed memory scope tree and grants, persisted under <root>/memory-service/
// and replayed by every invocation.

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-memory-team-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function team(...args: string[]): Promise<{ code: number; out: string }> {
  let out = "";
  const code = await memoryCommand(["team", ...args, "--root", root], {
    stdout: { write: (chunk: string) => { out += chunk; return true; } },
    stdin: (async function* () {})()
  });
  return { code, out };
}

describe("omega memory team", () => {
  it("adds nodes, grants and revokes, and every later invocation sees the persisted state", async () => {
    expect((await team("add", "org:acme")).out).toBe("Added org:acme (org).\n");
    expect((await team("add", "org:acme/team:search")).code).toBe(0);
    expect((await team("grant", "org:acme", "writer", "--rights", "read,write")).out)
      .toBe("Granted read, write on org:acme to writer (and its descendants).\n");

    // A separate invocation replays the logs: the inherited grant reaches the child node.
    expect(await team("access", "org:acme/team:search", "writer", "--right", "write")).toMatchObject({ code: 0 });
    expect((await team("grants", "org:acme/team:search")).out).toBe("writer: read, write (from org:acme)\n");

    expect((await team("revoke", "org:acme", "writer", "--rights", "write")).out).toBe("Revoked write on org:acme from writer.\n");
    const denied = await team("access", "org:acme/team:search", "writer", "--right", "write");
    expect(denied.code).toBe(1);
    expect(denied.out).toMatch(/^denied: /);
    expect((await team("access", "org:acme", "writer", "--right", "read")).code).toBe(0);

    const tree = JSON.parse((await team("tree", "--json")).out) as { nodes: { path: string; grantCount: number }[] };
    expect(tree.nodes.map((node) => [node.path, node.grantCount])).toEqual([["org:acme", 1], ["org:acme/team:search", 0]]);

    const grants = (await readFile(path.join(root, "memory-service", "grants.jsonl"), "utf8")).trim().split("\n");
    expect(grants.map((line) => (JSON.parse(line) as { op: string; by: string }).op)).toEqual(["grant", "revoke"]);
    expect(JSON.parse(grants[0]!).by).toBe("local-admin");
  });

  it("refuses a node whose parent does not exist, and an unknown right", async () => {
    await expect(team("add", "org:acme/team:search")).rejects.toThrow(/parent/i);
    await team("add", "org:acme");
    await expect(team("grant", "org:acme", "writer", "--rights", "admin")).rejects.toThrow("Unknown memory right: admin");
    await expect(team("grant", "org:acme", "writer")).rejects.toThrow(/needs --rights/);
  });

  it("prints its usage", async () => {
    let out = "";
    await memoryCommand(["team", "--help"], { stdout: { write: (chunk: string) => (out += chunk) }, stdin: (async function* () {})() });
    expect(out).toContain("omega memory team grant <path> <principal> --rights read,write");
  });
});
