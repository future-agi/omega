import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "./cli-main.js";
import { mcpCommand } from "./mcp-command.js";
import { readStoreFile } from "../../../scripts/lib/store-text.mjs";
import { shortRunId } from "./runs-list-table.js";

/**
 * `omega run --durable --queued|--paused --no-mcp` with a spec that names a tool of a user-scope MCP server
 * (`<server>_<tool>`, recorded with `omega mcp add`) is stored as asked, with a warning on stderr in the
 * code/cause/next shape. The worker that claims it fails it with an error that names --no-mcp, and
 * `omega runs list` shows the reason code. The harness is the one of run-durable-no-mcp.test.ts.
 */

const FIXTURE_SERVER = `
import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (!message.id) return;
  const respond = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\\n");
  if (message.method === "initialize") {
    respond({ protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "orders", version: "1" } });
  } else if (message.method === "tools/list") {
    respond({ tools: [{ name: "lookup", description: "Looks up an order.", inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] }, annotations: { readOnlyHint: true } }] });
  } else if (message.method === "tools/call") {
    respond({ content: [{ type: "text", text: "order " + message.params.arguments.id + ": shipped" }] });
  } else {
    respond({});
  }
});
`;

const CODE = "RUN_NO_MCP_TOOLS_MISSING";

type StoredRun = { id: string; status: string; error?: string };

let dir: string;
let env: NodeJS.ProcessEnv;
let spec: string;
let plainSpec: string;
let runStore: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-run-no-mcp-warning-"));
  env = { ...process.env, OMEGA_HOME: path.join(dir, "home"), HOME: dir };
  delete env.OMEGA_PROFILE;
  const server = path.join(dir, "server.mjs");
  await writeFile(server, FIXTURE_SERVER, "utf8");
  expect(await mcpCommand(["add", "orders", process.execPath, server, "--trusted"], { env, cwd: dir, stdout: () => {} })).toBe(0);
  spec = path.join(dir, "agent.json");
  plainSpec = path.join(dir, "plain.json");
  runStore = path.join(dir, "runs.json");
  await writeFile(spec, JSON.stringify({ id: "support", name: "Support", instructions: "Answer.", model: "echo", tools: ["orders_lookup"] }), "utf8");
  await writeFile(plainSpec, JSON.stringify({ id: "plain", name: "Plain", instructions: "Answer.", model: "echo" }), "utf8");
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

type Captured = { stdout: string; stderr: string; exitCode: number };

/** Runs main once with OMEGA_HOME at the test home and stdout and stderr captured apart. */
async function run(args: string[]): Promise<Captured> {
  const saved = { home: process.env.OMEGA_HOME, profile: process.env.OMEGA_PROFILE, exitCode: process.exitCode };
  process.env.OMEGA_HOME = env.OMEGA_HOME;
  delete process.env.OMEGA_PROFILE;
  let stdout = "", stderr = "";
  const out = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => { stdout += String(chunk); return true; });
  const err = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => { stderr += String(chunk); return true; });
  try {
    process.exitCode = undefined;
    await main(args);
    return { stdout, stderr, exitCode: Number(process.exitCode ?? 0) };
  } finally {
    out.mockRestore();
    err.mockRestore();
    if (saved.home === undefined) delete process.env.OMEGA_HOME;
    else process.env.OMEGA_HOME = saved.home;
    if (saved.profile !== undefined) process.env.OMEGA_PROFILE = saved.profile;
    process.exitCode = saved.exitCode;
  }
}

const submit = (specPath: string, extra: string[]) => run(["run", "--spec", specPath, "--input", "Where is A-1?", "--durable", ...extra, "--run-store", runStore]);

async function storedRuns(): Promise<StoredRun[]> {
  return JSON.parse(await readStoreFile(runStore)) as StoredRun[];
}

describe("omega run --durable --queued|--paused --no-mcp warns when the spec names a user-scope MCP tool", { timeout: 60_000 }, () => {
  it("a --queued --no-mcp run is stored with exit 0 and a cause line naming --no-mcp, the tool and the server, then a Next: line", async () => {
    const result = await submit(spec, ["--queued", "--no-mcp"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/Durable run: \S+/);
    const lines = result.stderr.split("\n");
    const cause = lines.findIndex((line) => line.includes("--no-mcp") && line.includes("orders_lookup") && line.includes("orders"));
    expect(cause).toBeGreaterThanOrEqual(0);
    expect(lines[cause + 1]).toMatch(/^Next: .*without --no-mcp/);
    const runs = await storedRuns();
    expect(runs.map((record) => record.status)).toEqual(["queued"]);
  });

  it("a --paused --no-mcp run gets the same warning and is stored paused", async () => {
    const result = await submit(spec, ["--paused", "--no-mcp"]);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toMatch(/--no-mcp[^\n]*orders_lookup[^\n]*\nNext: /);
    expect((await storedRuns()).map((record) => record.status)).toEqual(["paused"]);
  });

  it("with --json stdout stays one JSON document and stderr carries { code, cause, next }", async () => {
    const result = await submit(spec, ["--queued", "--no-mcp", "--json"]);
    expect(result.exitCode).toBe(0);
    const document = JSON.parse(result.stdout) as { run: { status: string } };
    expect(document.run.status).toBe("queued");
    const notice = result.stderr.split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((entry) => entry.code === CODE);
    expect(notice).toBeDefined();
    expect(Object.keys(notice!).sort()).toEqual(["cause", "code", "next"]);
    expect(String(notice!.cause)).toContain("--no-mcp");
    expect(String(notice!.cause)).toContain("orders_lookup");
    expect(String(notice!.next)).toContain("without --no-mcp");
  });

  it("no warning for a run queued without --no-mcp, or for a --no-mcp spec that names no MCP tool", async () => {
    const plain = await submit(spec, ["--queued"]);
    expect(plain.stderr).not.toContain("--no-mcp");
    expect(plain.stderr).not.toContain(CODE);
    const noTools = await submit(plainSpec, ["--queued", "--no-mcp"]);
    expect(noTools.stderr).not.toContain("--no-mcp");
    expect(noTools.stderr).not.toContain("Next: ");
  });

  it("the worker fails the run with an error that names --no-mcp and runs list shows NO_MCP_TOOL_MISSING", async () => {
    const queued = await submit(spec, ["--queued", "--no-mcp"]);
    const id = /Durable run: (\S+)/.exec(queued.stdout)?.[1];
    expect(id).toBeDefined();
    await run(["worker", "--run-store", runStore, "--max-runs", "1"]);
    const record = (await storedRuns()).find((entry) => entry.id === id);
    expect(record?.status).toBe("failed");
    expect(record?.error ?? "").toContain("orders_lookup");
    expect(record?.error ?? "").toContain("saved with --no-mcp");
    const list = await run(["runs", "list", "--run-store", runStore]);
    // Agents QC step 5 ("`omega runs list` rows wrap and show no status or cost"): a list row is a table row with a short id (RED: runs-list-table.test.ts).
    expect(list.stdout).toMatch(new RegExp(`${shortRunId(id!)}  failed [^\\n]*\\n  reason NO_MCP_TOOL_MISSING\\n`));
  });
});
