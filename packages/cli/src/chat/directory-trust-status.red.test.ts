/**
 * RED (s3trust): `omega permissions trust-directory status [<dir>] [--json]` prints a folder's trust decision, where
 * it is recorded, what applies there, and the folder's inventory; `--json` gives the same as one object.
 *
 * At 9ec32be4 `status` is a usage error (exit 2: `trust-directory` takes `trusted` or `reduced` only), so every case
 * here fails there.
 */
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { directoryTrustStorePath, recordDirectoryTrustDecision, resolveDirectoryKey } from "./directory-trust.js";
import { OMEGA_TOOL_CALL_ENV } from "./tool-call-ancestry.js";
import { INVENTORY_SECRET_MARKERS, inventoryFixture, type InventoryFixture } from "./directory-trust-inventory.test-helper.js";

const fixtures: InventoryFixture[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const fixture of fixtures.splice(0)) fixture.cleanup();
});
function made(): InventoryFixture {
  const fixture = inventoryFixture();
  fixtures.push(fixture);
  return fixture;
}

async function statusApi(): Promise<typeof import("./directory-trust-status.js")> {
  const specifier = "./directory-trust-status.js";
  return (await import(/* @vite-ignore */ specifier)) as typeof import("./directory-trust-status.js");
}

function capture(cwd: string, env: NodeJS.ProcessEnv, columns?: number) {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: {
      cwd,
      env,
      stdout: { write: (text: string) => out.push(text) },
      stderr: { write: (text: string) => err.push(text) },
      ...(columns !== undefined ? { columns } : {})
    },
    out,
    err
  };
}

describe("omega permissions trust-directory status", () => {
  // The first imports read the loaders' and the CLI's module graphs, which are slow on a loaded host.
  beforeAll(async () => {
    await statusApi().catch(() => undefined); // at the base the module is missing: each case then fails on its own
    await import("../cli-main.js");
  }, 120_000);

  it("prints an undecided folder's decision, the log it is recorded in, its scope and its inventory", async () => {
    const { trustDirectoryStatusCommand } = await statusApi();
    const { workspace, env } = made();
    const run = capture(workspace, env, 80);
    expect(await trustDirectoryStatusCommand([], run.io)).toBe(0);
    const text = run.out.join("");
    const lines = text.split("\n");
    expect(lines[0]).toBe(`directory  ${resolveDirectoryKey(workspace)}`);
    expect(text).toContain("decision   undecided (no decision is recorded for this directory)");
    expect(text).toContain(`recorded   ${directoryTrustStorePath(env)}`);
    expect(text).toContain("scope      Not a git repository");
    expect(text).toContain("Loads from this folder (11 items):");
    expect(text).toContain("  skills (4):");
    expect(text).toContain("  MCP servers (2): repo-db, docs-search");
    expect(lines.slice(lines.indexOf("Loads from this folder (11 items):")).every((line) => line.length <= 80)).toBe(true);
    for (const marker of INVENTORY_SECRET_MARKERS) expect(text).not.toContain(marker);
    expect(run.err).toEqual([]);
  });

  it("names a recorded decision with its time, and what a reduced folder withholds", async () => {
    const { trustDirectoryStatusCommand } = await statusApi();
    const { workspace, env } = made();
    recordDirectoryTrustDecision({ workspaceRoot: workspace, decision: "trusted", sessionId: "s", env });
    const trusted = capture(workspace, env);
    expect(await trustDirectoryStatusCommand([], trusted.io)).toBe(0);
    expect(trusted.out.join("")).toMatch(/decision {3}trusted, recorded \d{4}-\d\d-\d\dT/);
    expect(trusted.out.join("")).toContain("applies    saved approvals and its instruction files apply");
    expect(trusted.out.join("")).toContain("(verifies)");

    recordDirectoryTrustDecision({ workspaceRoot: workspace, decision: "reduced", sessionId: "s", env });
    const reduced = capture(path.dirname(workspace), env);
    expect(await trustDirectoryStatusCommand([path.basename(workspace)], reduced.io)).toBe(0);
    expect(reduced.out.join("")).toMatch(/decision {3}reduced, recorded /);
    expect(reduced.out.join("")).toContain("applies    saved approvals and its instruction files are withheld");
  });

  it("--json gives the decision, the log, what applies and the grouped inventory as one object", async () => {
    const { trustDirectoryStatusCommand } = await statusApi();
    const { workspace, env } = made();
    const run = capture(workspace, env);
    expect(await trustDirectoryStatusCommand(["--json"], run.io)).toBe(0);
    expect(run.out).toHaveLength(1);
    const parsed = JSON.parse(run.out[0]!) as Record<string, unknown> & { inventory: { total: number; groups: { kind: string; count: number; items: string[] }[] } };
    expect(parsed).toMatchObject({
      directory: resolveDirectoryKey(workspace),
      state: "undecided",
      decision: null,
      decidedAt: null,
      log: { path: directoryTrustStorePath(env), verifies: true }
    });
    expect(parsed.inventory.total).toBe(11);
    expect(parsed.inventory.groups.map((group) => [group.kind, group.count])).toEqual([
      ["instructions", 3], ["skills", 4], ["mcpServers", 2], ["hooks", 0], ["approvalSettings", 2], ["tools", 0]
    ]);
    for (const marker of INVENTORY_SECRET_MARKERS) expect(run.out[0]).not.toContain(marker);
  });

  it("reports a trust log that fails verification as unknown", async () => {
    const { trustDirectoryStatusCommand } = await statusApi();
    const { workspace, env } = made();
    recordDirectoryTrustDecision({ workspaceRoot: workspace, decision: "trusted", sessionId: "s", env });
    const file = directoryTrustStorePath(env);
    const log = JSON.parse(readFileSync(file, "utf8")) as { entries: { hash: string }[] };
    log.entries[0]!.hash = (log.entries[0]!.hash.startsWith("a") ? "b" : "a") + log.entries[0]!.hash.slice(1);
    writeFileSync(file, JSON.stringify(log));
    const run = capture(workspace, env);
    expect(await trustDirectoryStatusCommand(["--json"], run.io)).toBe(0);
    expect(JSON.parse(run.out[0]!)).toMatchObject({ state: "unverified", decision: null, relaxations: "withheld", log: { verifies: false } });
  });

  it("reads under an Omega tool call too, since it records nothing", async () => {
    const { trustDirectoryStatusCommand } = await statusApi();
    const { workspace, env } = made();
    const run = capture(workspace, { ...env, [OMEGA_TOOL_CALL_ENV]: "1" });
    expect(await trustDirectoryStatusCommand(["--json"], run.io)).toBe(0);
    expect(JSON.parse(run.out[0]!)).toMatchObject({ state: "undecided" });
  });

  it("exits 2 with the usage on an unknown option, two directories or a path that is not a directory", async () => {
    const { trustDirectoryStatusCommand } = await statusApi();
    const { workspace, env } = made();
    for (const args of [["--yes"], [".", ".."], ["AGENTS.md"], ["missing-dir"]]) {
      const run = capture(workspace, env);
      expect(await trustDirectoryStatusCommand(args, run.io), args.join(" ")).toBe(2);
      expect(run.err.join(""), args.join(" ")).toContain("usage: omega permissions trust-directory status [<dir>] [--json]");
      expect(run.out).toEqual([]);
    }
  });

  it("the omega CLI routes `permissions trust-directory status <dir> --json` to it", async () => {
    const { workspace, env } = made();
    vi.stubEnv("OMEGA_HOME", env.OMEGA_HOME!);
    const written: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array) => {
      written.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);
    const previous = process.exitCode;
    const { main } = await import("../cli-main.js");
    try {
      await main(["permissions", "trust-directory", "status", workspace, "--json"]);
      expect(process.exitCode ?? 0).toBe(0);
    } finally {
      process.exitCode = previous;
    }
    const line = written.join("").split("\n").find((entry) => entry.startsWith("{"));
    expect(line).toBeDefined();
    expect(JSON.parse(line!)).toMatchObject({ directory: resolveDirectoryKey(workspace), state: "undecided", inventory: { total: 11 } });
  });
});
