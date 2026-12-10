import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { OmegaRuntime, ProviderRegistry, ToolRegistry } from "@omega/core";
import { scriptedModel } from "@omega/core/testing";
import { afterEach, expect, it, vi } from "vitest";
import { mountMcp, resolveMcpOptions } from "./mcp.js";
import { call, cleanup, workspace } from "./phase3.fixture.js";

const fixture = fileURLToPath(new URL("./fixtures/mcp-ledger-server.mjs", import.meta.url));
const dirs: string[] = [];
afterEach(() => cleanup(dirs));

it("withdraws all tools from a mounted MCP child that dies during a call", async () => {
  const root = await workspace(dirs);
  const log = join(root, "ledger.jsonl");
  const config = resolveMcpOptions({ servers: [{
    name: "ledger", command: process.execPath, args: [fixture, join(root, "ledger.txt"), log],
    readOnlyTools: ["count"], requestTimeoutMs: 8_000
  }] }, () => undefined)!;
  const mount = await mountMcp(config, root, new AbortController().signal);
  try {
    const pid = mount.pids[0];
    expect(pid).toBeGreaterThan(0);
    const model = scriptedModel({ turns: [
      { toolCalls: [call("first", "mcp_ledger_append_slow", { entry: "first-entry" })] },
      { toolCalls: [call("interrupted", "mcp_ledger_append_slow", { entry: "kill-marker" })] },
      "done"
    ] });
    const registry = new ToolRegistry();
    for (const def of mount.tools) registry.register(def);
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(model), tools: registry, approveTool: () => ({ approved: true })
    });
    // Wait for the second call to reach the live child. Killing between calls can let callTool
    // reconnect before observing a failure, which would not exercise withdrawal through the wrapper.
    const killDuringCall = async () => {
      await vi.waitFor(async () => {
        expect(await readFile(log, "utf8")).toContain('"kind":"appended","name":"append_slow","entry":"kill-marker"');
      }, { timeout: 5_000, interval: 20 });
      process.kill(pid!, "SIGKILL");
    };
    const names = mount.tools.map(({ name }) => name);
    const [out] = await Promise.all([
      runtime.run({ id: "ledger", name: "ledger", instructions: "Check the ledger.", model: model.id, tools: names },
        { input: "Count, then append." }, { strictToolAllowlist: true }),
      killDuringCall()
    ]);
    expect(out.content).toBe("done");
    expect(out.toolResults.find(({ id }) => id === "first")).toMatchObject({ name: "mcp_ledger_append_slow", ok: true });
    expect(out.toolResults.find(({ id }) => id === "interrupted")).toMatchObject({
      ok: false, error: expect.stringMatching(/MCP stdio server (?:exited with code .*SIGKILL|stdin closed|stdout closed)\./)
    });
    expect(names).toHaveLength(4);
    const offeredLedger = model.requests.map(({ tools }) => tools.map(({ name }) => name).filter((name) => name.startsWith("mcp_ledger_")));
    expect(offeredLedger).toEqual([names, names, []]);
    const withdrawalMessages = model.requests[2]!.messages.filter(({ role, content }) =>
      role === "system" && typeof content === "string" && content.includes("is no longer available"));
    expect(withdrawalMessages.map(({ content }) => content)).toEqual([names.map((name) =>
      `Tool ${name} is no longer available (unavailable); it has been removed from your tools. Do not call it.`
    ).join("\n")]);
  } finally {
    await mount.close();
  }
}, 12_000);
