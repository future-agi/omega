import { describe, expect, it } from "vitest";
import { ToolRegistry, type ToolDefinition } from "@omega/core";
import {
  createChatCapabilityAcquisitionEngine,
  registerChatAcquireCapabilityTool,
} from "./capability-acquisition-wiring.js";
import { renderOmegaTuiSelfAwareness } from "./tui-self-awareness.js";

function makeTool(name: string, description: string): ToolDefinition {
  return {
    name,
    description,
    inputSchema: { type: "object", properties: {} },
    async execute() {
      return { ok: true };
    },
  };
}

describe("capability-acquisition-wiring (5-tier demand-driven engine)", () => {
  it("Tier 1 hot-attaches dormant browser & computer-use providers into ToolRegistry on demand", async () => {
    const registry = new ToolRegistry();
    const engine = createChatCapabilityAcquisitionEngine({
      registry,
      browserProviderLoader: async () => [makeTool("browser_navigate", "Navigate to URL")],
      computerUseProviderLoader: async () => [
        makeTool("computer_click", "Click desktop coordinates"),
      ],
    });
    registerChatAcquireCapabilityTool(registry, engine);
    expect(registry.get("acquire_capability")).toBeDefined();

    const browserRes = await engine.acquire({
      capability: "browser",
      domain: "browser",
      intent: "browser webpage playwright automation",
    });
    expect(browserRes.acquired).toBe(true);
    expect(browserRes.tier).toBe(1);
    expect(registry.get("browser_navigate")).toBeDefined();

    const desktopRes = await engine.acquire({
      capability: "computer-use",
      domain: "desktop",
      intent: "desktop computer-use click window",
    });
    expect(desktopRes.acquired).toBe(true);
    expect(desktopRes.tier).toBe(1);
    expect(registry.get("computer_click")).toBeDefined();
  });

  it("Tier 1 returns structured bootstrapAction when browser runtime is unavailable", async () => {
    const registry = new ToolRegistry();
    const engine = createChatCapabilityAcquisitionEngine({
      registry,
      browserProviderLoader: async () => {
        throw new Error("chromium missing");
      },
      checkBinaryAvailable: async () => false,
    });
    const res = await engine.acquire({ capability: "browser", intent: "open webpage" });
    expect(res.acquired).toBe(false);
    expect(res.bootstrapAction?.command).toContain("playwright install chromium");
  });

  it("Tier 2 preserves approval/credential gates for mutating local CLI discovery", async () => {
    const registry = new ToolRegistry();
    const engine = createChatCapabilityAcquisitionEngine({
      registry,
      checkBinaryAvailable: async (bin) => bin === "gh",
    });
    const res = await engine.acquire({ capability: "github", intent: "open a pull request" });
    expect(res.acquired).toBe(false);
    expect(res.tier).toBe(2);
    expect(res.approvalOrCredentialNeeded).toBeDefined();
  });

  it("tui-self-awareness reports computer-use as hot-attachable when acquire_capability is mounted", () => {
    const prompt = renderOmegaTuiSelfAwareness(
      {
        surface: "tui",
        activeTools: ["shell", "file_read", "acquire_capability"],
        deferredTools: [],
        registeredSlashCommands: ["/help", "/apex"],
        model: "claude-opus-5-5",
        cwd: "/tmp/ws",
        memory: { enabled: true },
      },
      { detail: "detailed" },
    );
    expect(prompt).toContain("acquire_capability");
    expect(prompt).toContain("hot-attaches desktop/computer-use tools");
  });
});
