/**
 * `omega chat --forge-tools`: its forge keeps no health ledger or store and does not self-heal, so
 * `RuntimeToolForge.canRepair()` is false and the runtime registers `forge_tool` alone. `framework_status`,
 * `organism_status` and `/forge` report what the runtime registered: the forge is enabled, its tools are
 * `[forge_tool]`, and no `improve_tool` is listed (SOC-F1 verify, item 3).
 *
 * Before (86f6f44406): both status tools counted the forge as enabled only when `forge_tool` AND `improve_tool` were
 * present, so in a session started with `--forge-tools` they told the model "Forge is disabled; do not claim new
 * runtime tools can be forged this session.", and `/forge` listed `improve_tool`, which the session never had.
 *
 * Scripted provider (`functionModel`); nothing runs a model turn.
 */
import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore, InMemoryTraceSink, NoopSandbox } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { frameworkStatusReceipt } from "./framework-status/receipts.js";
import { runForgeStatus } from "./forge-surface.js";
import { createChatOmegaRuntime } from "./omega-runtime.js";
import { organismStatusReceipt } from "./organism-status/receipts.js";
import type { ChatCommandIo } from "./types.js";

function chatRuntime(cfgArgs: string[]) {
  return createChatOmegaRuntime({
    args: [], cfgArgs, provider: functionModel({ id: "model-x", respond: () => "done" }), model: "model-x", tools: [],
    memory: new InMemoryMemoryStore(), approveTool: async () => ({ approved: false, reason: "no" }),
    sandboxFactory: () => new NoopSandbox(), trace: new InMemoryTraceSink(), isTty: false, json: false, io: { env: {} }
  });
}

const common = { workspaceRoot: "/workspace", projectId: "p", sessionId: "s", model: "model-x", providerId: "model-x", tools: [], lastTraceEvents: 0 };

describe("omega chat --forge-tools reports the forge the runtime built", () => {
  it("the runtime registers forge_tool and no improve_tool, and says so (forgeTools)", () => {
    const runtime = chatRuntime(["--forge-tools"]);
    expect(runtime.forgeEnabled).toBe(true);
    expect(runtime.forgeTools).toEqual(["forge_tool"]);
    expect(runtime.app.runtime.tools.get("improve_tool")).toBeUndefined();
  });

  it("framework_status and organism_status report the forge enabled, with forge_tool its only control", () => {
    const runtime = chatRuntime(["--forge-tools"]);
    const framework = frameworkStatusReceipt({ ...common, flags: { forgeEnabled: true }, runtimeManifest: runtime.capabilityManifest });
    expect(framework).toMatchObject({ runtimeOrgans: { toolForge: { enabled: true, visibleTools: ["forge_tool"], howToEnable: null } } });
    expect(JSON.stringify(framework)).not.toContain("Forge is disabled");
    expect(JSON.stringify(framework)).toContain("Use forge_tool only when");
    const organism = organismStatusReceipt({
      ...common, mcpServers: [], route: { mode: "auto" }, taskTreeReceiptCount: 0, backgroundTasks: [],
      flags: { forgeEnabled: true }, runtimeManifest: runtime.capabilityManifest
    });
    expect(JSON.stringify(organism)).toMatch(/"forgeEnabled":true/);
    expect(JSON.stringify(organism)).not.toMatch(/"forgeEnabled":false/);
  });

  it("without --forge-tools: no forge control, and both report the forge off", () => {
    const runtime = chatRuntime([]);
    expect(runtime.forgeTools).toEqual([]);
    const framework = frameworkStatusReceipt({ ...common, flags: { forgeEnabled: false }, runtimeManifest: runtime.capabilityManifest });
    expect(framework).toMatchObject({ runtimeOrgans: { toolForge: { enabled: false } } });
  });

  it("/forge lists the runtime's forge controls: forge_tool, and no improve_tool line", () => {
    const runtime = chatRuntime(["--forge-tools"]);
    const buffer: string[] = [];
    const io: ChatCommandIo = { stdout: { write: (text: string) => (buffer.push(text), true) } };
    runForgeStatus({ io, json: true, forgeEnabled: runtime.forgeEnabled, forgeTools: runtime.forgeTools });
    expect((JSON.parse(buffer.join("").trim()) as { forge: { tools: string[] } }).forge.tools).toEqual(["forge_tool"]);
    buffer.length = 0;
    runForgeStatus({ io, json: false, forgeEnabled: runtime.forgeEnabled, forgeTools: runtime.forgeTools });
    expect(buffer.join("")).not.toContain("improve_tool");
  });
});
