/** `omega run` and the servers of the user's settings file: those of a map, those switched off, and those that rules block. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ToolRegistry, type AgentSpec } from "@omega/core";
import { setManagedSettingsSystemPathForTests } from "./chat/managed-settings.js";
import { bridgeWorkerMcpServers, connectRunMcpServers } from "./run-mcp.js";

const SERVER = `
import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  const result = method === "initialize"
    ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "s", version: "1" } }
    : { tools: [{ name: "ping", inputSchema: { type: "object" } }] };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
});
`;

let home: string;
let env: NodeJS.ProcessEnv;
let good: { command: string; args: string[] };
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-run-written-"));
  env = { ...process.env, OMEGA_HOME: home, HOME: home };
  delete env.OMEGA_PROFILE;
  writeFileSync(path.join(home, "server.mjs"), SERVER);
  writeFileSync(path.join(home, "silent.mjs"), "setInterval(() => {}, 1000);");
  good = { command: process.execPath, args: [path.join(home, "server.mjs")] };
  setManagedSettingsSystemPathForTests(path.join(home, "none.json"));
});
afterEach(() => {
  setManagedSettingsSystemPathForTests(undefined);
  rmSync(home, { recursive: true, force: true });
});
const save = (mcpServers: unknown): void =>
  writeFileSync(path.join(home, "config.json"), JSON.stringify({ mcpServers }));
const rules = (mcp: object): void => {
  writeFileSync(path.join(home, "managed.json"), JSON.stringify({ mcp }));
  setManagedSettingsSystemPathForTests(path.join(home, "managed.json"));
};

async function run(...args: string[]) {
  let stderr = "";
  const connection = await connectRunMcpServers(["--spec", "a.json", ...args], {
    env,
    stderr: (text) => {
      stderr += text;
    },
  });
  await connection?.close();
  return { tools: connection?.tools.map(({ name }) => name), stderr };
}

describe("omega run with the servers of the user's settings file", () => {
  it.each([
    [
      "a list",
      () => [
        { name: "good", ...good },
        { name: "other", ...good },
      ],
    ],
    ["a map", () => ({ good, other: good })],
  ])("starts only what managed settings allow (%s)", async (_name, servers) => {
    save(servers());
    // The same file without a rule: both start.
    expect((await run("--mcp", "config")).tools).toEqual(["good_ping", "other_ping"]);
    rules({ denylist: ["other"] });
    const one = await run("--mcp", "config");
    expect(one.tools).toEqual(["good_ping"]);
    expect(one.stderr).toContain("mcp: other not started: matched managed mcp.denylist\n");
    rules({ allowManagedOnly: true });
    const none = await run("--mcp", "config");
    expect(none.tools).toEqual([]);
    expect(none.stderr).not.toContain("no user-scope server");
    expect(none.stderr).toContain(
      "mcp: good not started: blocked by managed policy (mcp.allowManagedOnly=true)\n",
    );
    rules({ servers: [{ name: "good", command: "managed-program" }] });
    expect((await run("--mcp", "config")).tools).toEqual(["other_ping"]);
    let said = "";
    const tools = new ToolRegistry();
    rules({ allowManagedOnly: true });
    const worker = bridgeWorkerMcpServers([], tools, {
      env,
      stderr: (text) => {
        said += text;
      },
    });
    await worker?.ensure({
      id: "a",
      name: "A",
      instructions: "",
      tools: ["good_ping"],
    } as unknown as AgentSpec);
    expect(said).not.toContain("no user-scope server");
    expect(tools.get("good_ping")).toBeUndefined();
    expect(said).toContain(
      "mcp: good not started: blocked by managed policy (mcp.allowManagedOnly=true)\n",
    );
    await worker?.close();
  });

  it("leaves a server with `disabled: true` off in both forms", async () => {
    save([
      { name: "good", ...good },
      { name: "other", ...good, disabled: true },
    ]);
    expect((await run("--mcp", "config")).tools).toEqual(["good_ping"]);
    save({ good, other: { ...good, disabled: true } });
    expect((await run("--mcp", "config")).tools).toEqual(["good_ping"]);
  });

  it("goes on without a server of a map that does not answer", async () => {
    save({ silent: { command: process.execPath, args: [path.join(home, "silent.mjs")] }, good });
    const started = Date.now();
    const { tools, stderr } = await run("--mcp", "config");
    expect(tools).toEqual(["good_ping"]);
    expect(stderr).toContain("mcp: silent failed: did not answer within 5 seconds");
    expect(Date.now() - started).toBeLessThan(20_000);
  }, 40_000);

  it("waits 30 seconds for a server of a list, and for one of a map whose tool the agent needs", async () => {
    const silent = { command: process.execPath, args: [path.join(home, "silent.mjs")] };
    const started = Date.now();
    save([{ name: "silent", ...silent }]);
    const listed = await run("--mcp", "config");
    save({ silent });
    let said = "";
    const worker = bridgeWorkerMcpServers([], new ToolRegistry(), {
      env,
      stderr: (text) => {
        said += text;
      },
    });
    await worker?.ensure({
      id: "a",
      name: "A",
      instructions: "",
      tools: ["silent_ping"],
    } as unknown as AgentSpec);
    await worker?.close();
    expect(listed.stderr).toContain("mcp: silent failed: did not answer within 30 seconds");
    expect(said).toContain("mcp: silent failed: did not answer within 30 seconds");
    expect(Date.now() - started).toBeLessThan(90_000);
  }, 120_000);
});
