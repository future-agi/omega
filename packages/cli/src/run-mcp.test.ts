import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "./cli-main.js";
import { mcpCommand } from "./mcp-command.js";
import { WORKER_EXIT_RUN_FAILED } from "./worker-exit-code.js";
import type { ToolRegistry } from "@omega/core";
import { bridgeRunMcpServers, bridgeWorkerMcpServers, connectRunMcpServers, gatewayNameHints } from "./run-mcp.js";
import { readStoreFile } from "../../../scripts/lib/store-text.mjs";

/** A one-tool stdio MCP server: `lookup` answers "order <id>: shipped". */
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

let dir: string;
let env: NodeJS.ProcessEnv;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-run-mcp-"));
  env = { ...process.env, OMEGA_HOME: path.join(dir, "home"), HOME: dir };
  delete env.OMEGA_PROFILE;
  const server = path.join(dir, "server.mjs");
  await writeFile(server, FIXTURE_SERVER, "utf8");
  // `omega mcp add` records the server at user scope, as a user would.
  const added = await mcpCommand(["add", "orders", process.execPath, server, "--trusted"], { env, cwd: dir, stdout: () => {} });
  expect(added).toBe(0);
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});


const specFile = (tools: string[]) => JSON.stringify({ id: "support", name: "Support", instructions: "Answer.", model: "echo", tools });

/** Runs `main` with OMEGA_HOME pointed at the test home and stdout/stderr captured; restores everything after. */
async function runMain(_argv: string[], body: (out: string[]) => Promise<void>): Promise<void> {
  const saved = { home: process.env.OMEGA_HOME, profile: process.env.OMEGA_PROFILE, exitCode: process.exitCode };
  process.env.OMEGA_HOME = env.OMEGA_HOME;
  delete process.env.OMEGA_PROFILE;
  const out: string[] = [];
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => { out.push(String(chunk)); return true; });
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => { out.push(String(chunk)); return true; });
  try {
    process.exitCode = undefined;
        await body(out);
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
    if (saved.home === undefined) delete process.env.OMEGA_HOME;
    else process.env.OMEGA_HOME = saved.home;
    if (saved.profile !== undefined) process.env.OMEGA_PROFILE = saved.profile;
    process.exitCode = saved.exitCode;
  }
}

describe("omega run --mcp config", () => {
  it("bridges the servers omega mcp add recorded, and reports each on stderr", async () => {
    const lines: string[] = [];
    const connection = await connectRunMcpServers(["--spec", "a.json", "--mcp", "config"], { env, stderr: (text) => lines.push(text) });
    try {
      expect(connection?.tools.map((tool) => tool.name)).toEqual(["orders_lookup"]);
      expect(lines.join("")).toBe("mcp: orders connected, 1 tool(s): orders_lookup\n");
      const result = await connection!.tools[0]!.execute({ id: "A-1" }, {} as never);
      expect(JSON.stringify(result)).toContain("order A-1: shipped");
    } finally {
      await connection?.close();
    }
  });

  it("loads them by default, and --mcp takes only `config`", async () => {
    const connection = await connectRunMcpServers(["--spec", "a.json"], { env, stderr: () => {} });
    try {
      expect(connection?.tools.map((tool) => tool.name)).toEqual(["orders_lookup"]);
    } finally {
      await connection?.close();
    }
    await expect(connectRunMcpServers(["--mcp", "all"], { env })).rejects.toThrow(/--mcp takes `config`/);
  });

  it("omega run --no-mcp loads no configured servers", async () => {
    const lines: string[] = [];
    expect(await connectRunMcpServers(["--spec", "a.json", "--no-mcp"], { env, stderr: (text) => lines.push(text) })).toBeUndefined();
    expect(lines).toEqual([]);
    await expect(connectRunMcpServers(["--spec", "a.json", "--no-mcp", "--mcp", "config"], { env })).rejects.toThrow(/--mcp and --no-mcp/);
    const spec = path.join(dir, "agent.json");
    await writeFile(spec, specFile(["orders_lookup"]), "utf8");
    await runMain([], async (out) => {
      // Without the servers, the spec's MCP tool does not resolve.
      await expect(main(["run", "--spec", spec, "--input", "Where is A-1?", "--no-mcp"])).rejects.toThrow(/orders_lookup/);
      expect(out.join("")).not.toContain("mcp: orders");
    });
  });

  it("connects without --mcp when the spec names a bridged tool; --no-mcp turns it off; --mcp takes only `config`", async () => {
    const registered: string[] = [];
    const registry = {
      get: () => undefined,
      register(tool: { readonly name: string }) { registered.push(tool.name); return registry; }
    } as unknown as ToolRegistry;
    const base = { id: "support", name: "Support", instructions: "Answer.", model: "echo" };
    const auto = await bridgeRunMcpServers(["--spec", "a.json"], registry, { ...base, tools: ["orders_lookup"] }, { env, stderr: () => {} });
    try {
      expect(auto).toBeDefined();
      expect(registered).toEqual(["orders_lookup"]);
    } finally {
      await auto?.close();
    }
    expect(await bridgeRunMcpServers(["--spec", "a.json", "--no-mcp"], registry, { ...base, tools: ["orders_lookup"] }, { env, stderr: () => {} })).toBeUndefined();
    await expect(connectRunMcpServers(["--mcp", "all"], { env })).rejects.toThrow(/--mcp takes `config`/);
    await expect(bridgeRunMcpServers(["--mcp", "config", "--no-mcp"], registry, { ...base, tools: [] }, { env })).rejects.toThrow(/--mcp and --no-mcp cannot be used together/);
  });

  it("with --durable --queued or --paused, starts no server here and says the worker will", async () => {
    for (const flag of ["--queued", "--paused"]) {
      const lines: string[] = [];
      await expect(
        connectRunMcpServers(["--spec", "a.json", "--mcp", "config", "--durable", flag], { env, stderr: (text) => lines.push(text) })
      ).resolves.toBeUndefined();
      expect(lines.join("")).toContain("the queued run's servers start in the `omega worker`");
    }
  });

  it("omega run --durable --queued --mcp config stores a queued run, and omega worker runs it with the server bridged", async () => {
    const spec = path.join(dir, "agent.json");
    const runStore = path.join(dir, "runs.json");
    await writeFile(spec, specFile(["orders_lookup"]), "utf8");
    await runMain([], async (out) => {
      await main(["run", "--spec", spec, "--input", "Where is A-1?", "--mcp", "config", "--durable", "--queued", "--run-store", runStore]);
      expect(existsSync(runStore)).toBe(true);
      expect(JSON.stringify(JSON.parse(await readStoreFile(runStore)))).toContain("queued");
      out.length = 0;
      process.exitCode = undefined;
      await main(["worker", "--run-store", runStore, "--max-runs", "1"]);
      expect(process.exitCode ?? 0).toBe(0);
      expect(out.join("")).toContain("mcp: orders connected, 1 tool(s): orders_lookup");
    });
  });

  it("omega run --durable --queued without --mcp stores the run; omega worker bridges the user-scope server for it", async () => {
    const spec = path.join(dir, "agent.json");
    const runStore = path.join(dir, "runs.json");
    await writeFile(spec, specFile(["orders_lookup"]), "utf8");
    await runMain([], async (out) => {
      await main(["run", "--spec", spec, "--input", "Where is A-1?", "--durable", "--queued", "--run-store", runStore]);
      out.length = 0;
      process.exitCode = undefined;
      await main(["worker", "--run-store", runStore, "--max-runs", "1"]);
      expect(process.exitCode ?? 0).toBe(0);
      expect(out.join("")).toContain("mcp: orders connected, 1 tool(s): orders_lookup");
      expect(await readStoreFile(runStore)).not.toContain("\"failed\"");
    });
  });

  it("omega worker --no-mcp leaves a run that names orders_lookup failing on the unknown tool", async () => {
    const spec = path.join(dir, "agent.json");
    const runStore = path.join(dir, "runs.json");
    await writeFile(spec, specFile(["orders_lookup"]), "utf8");
    await runMain([], async () => {
      await main(["run", "--spec", spec, "--input", "Where is A-1?", "--durable", "--queued", "--run-store", runStore]);
      process.exitCode = undefined;
      await main(["worker", "--run-store", runStore, "--max-runs", "1", "--no-mcp"]);
      expect(process.exitCode).toBe(WORKER_EXIT_RUN_FAILED);
      const stored = await readStoreFile(runStore);
      expect(stored).toContain("failed");
      expect(stored).toContain("orders_lookup");
    });
  });

  it("omega run accepts --no-mcp as a flag", async () => {
    const spec = path.join(dir, "agent.json");
    await writeFile(spec, specFile([]), "utf8");
    await runMain([], async () => {
      await main(["run", "--spec", spec, "--input", "hi", "--no-mcp"]);
      expect(process.exitCode ?? 0).toBe(0);
    });
  });

  it("a tool name no configured server could provide (a typo) starts no server", async () => {
    const lines: string[] = [];
    const registry = { get: () => undefined, register: () => registry } as unknown as ToolRegistry;
    const base = { id: "support", name: "Support", instructions: "Answer.", model: "echo" };
    const bridged = await bridgeRunMcpServers(["--spec", "a.json"], registry, { ...base, tools: ["ordres_lookup"] }, { env, stderr: (text) => lines.push(text) });
    expect(bridged).toBeUndefined();
    expect(lines.join("")).not.toContain("connected");
    const worker = bridgeWorkerMcpServers(["--max-runs", "1"], registry, { env, stderr: (text) => lines.push(text) });
    await worker?.ensure({ ...base, tools: ["ordres_lookup"] });
    await worker?.close();
    expect(lines.join("")).not.toContain("connected");
  });

  it("starts only the servers whose names prefix a missing tool, not every user-scope server", async () => {
    const server = path.join(dir, "server.mjs");
    expect(await mcpCommand(["add", "crm", process.execPath, server, "--trusted"], { env, cwd: dir, stdout: () => {} })).toBe(0);
    const lines: string[] = [];
    const registered: string[] = [];
    const registry = { get: () => undefined, register(tool: { readonly name: string }) { registered.push(tool.name); return registry; } } as unknown as ToolRegistry;
    const base = { id: "support", name: "Support", instructions: "Answer.", model: "echo" };
    const bridged = await bridgeRunMcpServers(["--spec", "a.json"], registry, { ...base, tools: ["orders_lookup"] }, { env, stderr: (text) => lines.push(text) });
    try {
      expect(registered).toEqual(["orders_lookup"]);
      expect(lines.join("")).toContain("mcp: orders connected");
      expect(lines.join("")).not.toContain("crm");
    } finally {
      await bridged?.close();
    }
  });

  it("a spec whose tools all resolve starts no server and writes no mcp line, without --mcp", async () => {
    const spec = path.join(dir, "agent.json");
    await writeFile(spec, specFile([]), "utf8");
    await runMain([], async (out) => {
      await main(["run", "--spec", spec, "--input", "hi"]);
      expect(out.join("")).not.toContain("mcp:");
    });
  });

  it("registers the bridged tools but offers the agent only those its spec names, and says which it left out", async () => {
    const registered: string[] = [];
    const registry = {
      get: () => undefined,
      register(tool: { readonly name: string }) {
        registered.push(tool.name);
        return registry;
      }
    } as unknown as ToolRegistry;
    const base = { id: "support", name: "Support", instructions: "Answer.", model: "echo" };

    const named = await bridgeRunMcpServers(["--mcp", "config"], registry, { ...base, tools: ["orders_lookup"] }, { env, stderr: () => {} });
    try {
      expect(named?.agent.tools).toEqual(["orders_lookup"]);
    } finally {
      await named?.close();
    }

    const lines: string[] = [];
    const unnamed = await bridgeRunMcpServers(["--mcp", "config"], registry, { ...base, tools: ["search_docs"] }, { env, stderr: (text) => lines.push(text) });
    try {
      expect(unnamed?.agent.tools).toEqual(["search_docs"]);
      expect(lines.join("")).toContain("mcp: not offered to the agent (its spec does not name them): orders_lookup\n");
    } finally {
      await unnamed?.close();
    }
    expect(registered).toEqual(["orders_lookup", "orders_lookup"]);
  });

  it("a spec that names the bridged tool runs without --mcp, and is blocked with --no-mcp", async () => {
    const spec = path.join(dir, "agent.json");
    await writeFile(spec, specFile(["orders_lookup"]), "utf8");
    await runMain([], async (out) => {
      await main(["run", "--spec", spec, "--input", "Where is A-1?"]);
      expect(process.exitCode ?? 0).toBe(0);
      expect(out.join("")).toContain("mcp: orders connected, 1 tool(s): orders_lookup");
      expect(out.join("")).toContain("Where is A-1?");
      await expect(main(["run", "--spec", spec, "--input", "Where is A-1?", "--no-mcp"])).rejects.toThrow(/orders_lookup/);
    });
  });
});

describe("gatewayNameHints: a spec that names a tool in the gateway's <server>__<tool> form", () => {
  it("names the one-underscore local form when a bridged server provides it", () => {
    expect(gatewayNameHints(["cfdocs__search_cloudflare_documentation"], ["cfdocs_search_cloudflare_documentation", "cfdocs_migrate_pages_to_workers_guide"])).toEqual([
      "mcp: the spec names cfdocs__search_cloudflare_documentation, the gateway's <server>__<tool> form; a local spec names this tool cfdocs_search_cloudflare_documentation (<server>_<tool>, one underscore)"
    ]);
  });

  it("says nothing for a name that resolves, a one-underscore name, or a gateway name with no local match", () => {
    expect(gatewayNameHints(["a__b"], ["a__b", "a_b"])).toEqual([]);
    expect(gatewayNameHints(["cfdocs_search"], ["cfdocs_search"])).toEqual([]);
    expect(gatewayNameHints(["cfdocs__missing", "__lead"], ["cfdocs_search", "_lead"])).toEqual([]);
  });
});
