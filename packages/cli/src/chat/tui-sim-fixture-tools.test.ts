import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { EchoModelProvider } from "@omega/core";
import { createChatToolRuntime } from "./tool-runtime.js";
import { loadTuiSimFixtureTools } from "./tui-sim-fixture-tools.js";

const nativeTools = [
  {
    name: "telecom_carrier_enable_roaming",
    nativeName: "enable_roaming",
    requestor: "assistant",
    description: "Enable roaming in the native carrier environment.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    toolType: "write",
    readOnly: false,
  },
  {
    name: "telecom_user_toggle_roaming",
    nativeName: "toggle_roaming",
    requestor: "user",
    description: "Toggle roaming on the native simulated phone.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    toolType: "write",
    readOnly: false,
  },
  {
    name: "telecom_user_run_speed_test",
    nativeName: "run_speed_test",
    requestor: "user",
    description: "Run the native simulated phone speed test.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    toolType: "read",
    readOnly: true,
  },
] as const;

async function createStubFixture(prefix: string) {
  const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), prefix));
  const stateDir = path.join(workspaceRoot, ".fixture");
  await mkdir(stateDir, { recursive: true });
  const statePath = path.join(stateDir, "state.json");
  const fixturePath = path.join(stateDir, "fixture.json");
  const bridgePath = path.join(stateDir, "bridge.mjs");
  await writeFile(statePath, JSON.stringify({ phoneRoaming: false, callLog: [] }, null, 2));
  await writeFile(bridgePath, `
import { readFileSync, writeFileSync } from "node:fs";
const [, , operation, statePath, tool] = process.argv;
if (operation !== "call") process.exit(2);
const state = JSON.parse(readFileSync(statePath, "utf8"));
const input = JSON.parse(readFileSync(0, "utf8") || "{}");
let result;
if (tool === "telecom_user_toggle_roaming") {
  state.phoneRoaming = !state.phoneRoaming;
  result = { phone_roaming_enabled: state.phoneRoaming };
} else if (tool === "telecom_user_run_speed_test") {
  result = state.phoneRoaming
    ? { connected: true, speed_mbps: 200, description: "excellent" }
    : { connected: false, speed_mbps: 0, description: "No Connection" };
} else {
  result = { ok: true };
}
state.callLog.push({ tool, input, result });
writeFileSync(statePath, JSON.stringify(state, null, 2));
console.log(JSON.stringify({ ok: true, result }));
`);
  await writeFile(fixturePath, JSON.stringify({
    kind: "omega-tui-sim-tool-fixture/v2",
    domain: "tau2-telecom",
    bridgePath,
    statePath,
    instructions: "native fixture instructions",
    tools: nativeTools,
  }, null, 2));
  return { workspaceRoot, statePath, fixturePath };
}

describe("TUI simulation fixture tools", () => {
  it("executes schema-driven Tau2 tools through the fixture bridge and logs calls", async () => {
    const { workspaceRoot, statePath, fixturePath } = await createStubFixture("omega-tui-fixture-");
    const fixture = loadTuiSimFixtureTools({
      args: [],
      workspaceRoot,
      env: { OMEGA_TUI_SIM_TOOL_FIXTURE: fixturePath },
    });
    const byName = new Map(fixture.tools.map((tool) => [tool.name, tool]));

    expect(fixture.instructions).toBe("native fixture instructions");
    expect([...byName.keys()]).toEqual(nativeTools.map((tool) => tool.name));

    const before = await byName.get("telecom_user_run_speed_test")!.execute({}, {} as never);
    expect(before).toMatchObject({ connected: false, description: "No Connection" });
    await byName.get("telecom_user_toggle_roaming")!.execute({}, {} as never);
    const after = await byName.get("telecom_user_run_speed_test")!.execute({}, {} as never);
    expect(after).toMatchObject({ connected: true, speed_mbps: 200, description: "excellent" });

    const state = JSON.parse(await readFile(statePath, "utf8")) as {
      readonly phoneRoaming: boolean;
      readonly callLog: readonly { readonly tool: string; readonly input: Record<string, unknown> }[];
    };
    expect(state.phoneRoaming).toBe(true);
    expect(state.callLog.map((entry) => entry.tool)).toEqual([
      "telecom_user_run_speed_test",
      "telecom_user_toggle_roaming",
      "telecom_user_run_speed_test",
    ]);
    expect(state.callLog.every((entry) => !("callId" in entry.input))).toBe(true);
  });

  it("strips the runtime callId before calling the private Tau2 service", async () => {
    const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), "omega-tui-fixture-service-"));
    const fixturePath = path.join(workspaceRoot, "fixture.json");
    const calls: unknown[] = [];
    const server = createServer((request, response) => {
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", () => {
        calls.push(JSON.parse(body));
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ ok: true, result: { roaming_enabled: true } }));
      });
    });
    await new Promise<void>((resolveListen, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolveListen);
    });
    try {
      const address = server.address();
      if (address === null || typeof address === "string") throw new Error("fixture service did not bind to TCP");
      await writeFile(fixturePath, JSON.stringify({
        kind: "omega-tui-sim-tool-fixture/v3",
        domain: "tau2-telecom",
        service: {
          transport: "http-loopback",
          url: `http://127.0.0.1:${address.port}`,
          token: "private-fixture-token",
        },
        tools: nativeTools,
      }, null, 2));
      const fixture = loadTuiSimFixtureTools({
        args: ["--tui-sim-tool-fixture", fixturePath],
        workspaceRoot,
        env: {},
      });

      await fixture.tools[0]!.execute({ callId: "call_runtime_only" }, {} as never);

      expect(calls).toEqual([{
        toolName: "telecom_carrier_enable_roaming",
        arguments: {},
      }]);
    } finally {
      await new Promise<void>((resolveClose, reject) => {
        server.close((error) => error === undefined ? resolveClose() : reject(error));
      });
    }
  });

  it("adds native assistant and user tools to the normal chat tool_search index", async () => {
    const { workspaceRoot, fixturePath } = await createStubFixture("omega-tui-fixture-search-");
    const fixture = loadTuiSimFixtureTools({
      args: [],
      workspaceRoot,
      env: { OMEGA_TUI_SIM_TOOL_FIXTURE: fixturePath },
    });
    const runtime = await createChatToolRuntime({
      provider: new EchoModelProvider(),
      config: {},
      workspaceRoot,
      io: {},
      json: true,
      isTty: false,
      buildBaseTools: () => [],
      loadMcpTools: async () => ({ tools: [], notes: [], diagnostics: [] }),
      discoverPlatformTools: async () => ({ tools: [], notes: [] }),
      extraTools: fixture.tools,
    });
    const search = runtime.tools.find((entry) => entry.name === "tool_search")!;
    const out = await search.execute({ query: "native roaming speed test", limit: 10 }, {} as never) as unknown as {
      readonly results: readonly { readonly name: string }[];
    };
    const names = out.results.map((entry) => entry.name);

    expect(names).toContain("telecom_user_run_speed_test");
    expect(names).toContain("telecom_user_toggle_roaming");
    expect(names).toContain("telecom_carrier_enable_roaming");
  });

  it("rejects the obsolete hard-coded Tau2 v1 fixture contract", async () => {
    const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), "omega-tui-fixture-v1-"));
    const fixturePath = path.join(workspaceRoot, "fixture.json");
    await writeFile(fixturePath, JSON.stringify({
      kind: "omega-tui-sim-tool-fixture/v1",
      domain: "tau2-telecom",
    }));

    expect(() => loadTuiSimFixtureTools({
      args: ["--tui-sim-tool-fixture", fixturePath],
      workspaceRoot,
      env: {},
    })).toThrow("must use omega-tui-sim-tool-fixture/v2");
  });

  it("loads instruction-only WebArena fixtures", async () => {
    const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), "omega-tui-fixture-webarena-"));
    const fixturePath = path.join(workspaceRoot, "fixture.json");
    await writeFile(fixturePath, JSON.stringify({
      kind: "omega-tui-sim-tool-fixture/v1",
      domain: "webarena",
      instructions: "Use http://localhost:7780/admin/ for shopping_admin.",
    }, null, 2));

    const fixture = loadTuiSimFixtureTools({
      args: ["--tui-sim-tool-fixture", fixturePath],
      workspaceRoot,
      env: {},
    });

    expect(fixture.path).toBe(fixturePath);
    expect(fixture.instructions).toBe("Use http://localhost:7780/admin/ for shopping_admin.");
    expect(fixture.tools).toEqual([]);
  });
});
