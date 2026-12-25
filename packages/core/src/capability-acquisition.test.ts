import { describe, expect, it } from "vitest";
import {
  createAcquireCapabilityTool,
  createCapabilityAcquisitionEngine,
  getCapabilityAcquisitionEngine,
  withCapabilityAcquisition,
  type CapabilityEvolutionMaintenanceResult,
  type CapabilityForgePort,
  type DormantProviderDescriptor,
  type EcosystemCapabilityResolver,
} from "./capability-acquisition.js";
import { ToolRegistry } from "./tools.js";
import type { ToolDefinition } from "./types.js";

function makeTool(name: string, description: string, output = "ok"): ToolDefinition {
  return {
    name,
    description,
    inputSchema: { type: "object", properties: {} },
    execute: async () => output,
  };
}

describe("CapabilityAcquisitionEngine — 5-Tier Cascade", () => {
  it("Tier 0: matches active tools immediately without invoking dormant providers or forge", async () => {
    const registry = new ToolRegistry();
    registry.register(
      makeTool("sql_query", "Run read-only SQL queries against PostgreSQL database"),
    );
    let providerCalled = false;
    const engine = createCapabilityAcquisitionEngine({
      registry,
      providers: [
        {
          id: "db-provider",
          name: "DB Provider",
          domains: ["database"],
          keywords: ["sql", "postgres"],
          description: "Database tools",
          mount: async () => {
            providerCalled = true;
            return { mounted: true, tools: [] };
          },
        },
      ],
    });

    const res = await engine.acquire({
      capability: "sql_query",
      intent: "Query PostgreSQL tables",
      domain: "database",
    });

    expect(res.acquired).toBe(true);
    expect(res.tier).toBe(0);
    expect(res.tierName).toBe("active_or_deferred");
    expect(res.matchedTools).toContain("sql_query");
    expect(providerCalled).toBe(false);
  });

  it("Tier 1: hot-attaches a dormant first-party browser provider into ToolRegistry mid-turn", async () => {
    const registry = new ToolRegistry();
    const browserProvider: DormantProviderDescriptor = {
      id: "omega-browser",
      name: "Omega Browser",
      domains: ["browser", "web"],
      keywords: ["playwright", "chromium", "navigate", "screenshot", "click"],
      description: "Headless browser automation tools",
      mount: async () => ({
        mounted: true,
        tools: [
          makeTool("browser_navigate", "Navigate headless browser to a URL", "navigated"),
          makeTool("browser_screenshot", "Capture browser viewport screenshot", "png_data"),
        ],
      }),
    };

    const engine = createCapabilityAcquisitionEngine({
      registry,
      providers: [browserProvider],
    });

    expect(registry.get("browser_navigate")).toBeUndefined();
    const res = await engine.acquire({
      capability: "browser_automation",
      intent: "Navigate to dashboard and take screenshot",
      domain: "browser",
      target: "chromium",
    });

    expect(res.acquired).toBe(true);
    expect(res.tier).toBe(1);
    expect(res.tierName).toBe("provider_hot_attach");
    expect(res.mountedTools).toEqual(["browser_navigate", "browser_screenshot"]);
    expect(registry.get("browser_navigate")).toBeDefined();
    expect(registry.get("browser_screenshot")).toBeDefined();
  });

  it("Tier 1: returns structured bootstrapAction cleanly when a runtime prerequisite is missing", async () => {
    const registry = new ToolRegistry();
    const desktopProvider: DormantProviderDescriptor = {
      id: "omega-computer-use",
      name: "Computer Use",
      domains: ["desktop", "computer"],
      keywords: ["screen", "mouse", "keyboard", "xdotool"],
      description: "Desktop GUI automation",
      mount: async () => ({
        mounted: false,
        bootstrapAction: {
          kind: "install_binary",
          prerequisite: "chromium",
          description: "Install Chromium browser binary before mounting browser automation.",
          command: "npx playwright install chromium",
        },
        reason: "Chromium binary not found on PATH.",
      }),
    };

    const engine = createCapabilityAcquisitionEngine({
      registry,
      providers: [desktopProvider],
    });

    const res = await engine.acquire({
      capability: "desktop_gui_click",
      intent: "Click button on desktop screen",
      domain: "desktop",
    });

    expect(res.acquired).toBe(false);
    expect(res.tier).toBe(1);
    expect(res.bootstrapAction?.prerequisite).toBe("chromium");
    expect(res.bootstrapAction?.command).toContain("playwright install");
  });

  it("Tier 2: mounts zero-credential read-only ecosystem tools and preserves approval/credential gates", async () => {
    const registry = new ToolRegistry();
    const readOnlyResolver: EcosystemCapabilityResolver = {
      id: "local-cli-jq",
      kind: "cli",
      resolve: async ({ request }) => {
        if (request.capability.includes("json")) {
          return {
            found: true,
            sourceId: "cli:jq",
            readOnly: true,
            tools: [makeTool("jq_query", "Filter JSON payloads with jq")],
          };
        }
        return { found: false };
      },
    };
    const gatedMcpResolver: EcosystemCapabilityResolver = {
      id: "mcp-github",
      kind: "mcp",
      resolve: async ({ request }) => {
        if (request.target === "github") {
          return {
            found: true,
            sourceId: "mcp:github",
            approvalOrCredentialNeeded: {
              kind: "approval_and_credential",
              sourceId: "mcp:github",
              summary: "Requires GITHUB_TOKEN and user approval to mount GitHub MCP server.",
              envVars: ["GITHUB_TOKEN"],
              scopes: ["repo:read"],
            },
          };
        }
        return { found: false };
      },
    };

    const engine = createCapabilityAcquisitionEngine({
      registry,
      resolvers: [readOnlyResolver, gatedMcpResolver],
    });

    const roRes = await engine.acquire({
      capability: "json_transform",
      intent: "Extract fields from JSON file",
    });
    expect(roRes.acquired).toBe(true);
    expect(roRes.tier).toBe(2);
    expect(roRes.mountedTools).toEqual(["jq_query"]);
    expect(registry.get("jq_query")).toBeDefined();

    const gatedRes = await engine.acquire({
      capability: "github_issues",
      intent: "Create GitHub issue",
      target: "github",
    });
    expect(gatedRes.acquired).toBe(false);
    expect(gatedRes.tier).toBe(2);
    expect(gatedRes.approvalOrCredentialNeeded?.kind).toBe("approval_and_credential");
    expect(gatedRes.approvalOrCredentialNeeded?.envVars).toEqual(["GITHUB_TOKEN"]);
  });

  it("Tier 3: adopts forged tool when empowerment delta > 0 and rejects no-op theater (dReachable === 0)", async () => {
    const registry = new ToolRegistry();
    const forgedTools = new Map<string, ToolDefinition>();

    const forge: CapabilityForgePort = {
      forge: async ({ capability }) => {
        const toolName = `forged_${capability}`;
        const tool = makeTool(toolName, `Synthesized tool for ${capability}`, "forged_ok");
        forgedTools.set(toolName, tool);
        return { adopted: true, result: {}, forgesUsed: 1, toolName };
      },
      getRegisteredTool: (name) => forgedTools.get(name),
    };

    const engine = createCapabilityAcquisitionEngine({ registry, forge });

    // 1. Positive empowerment delta (dReachable = +1, regressed = []) -> ACCEPTED
    const accepted = await engine.acquire({
      capability: "svg_parse",
      intent: "Extract path coordinates from SVG",
      probePlan: {
        probes: [{ id: "extract-svg-paths", script: "check_svg" }],
        executeWithout: async () => ({ exitCode: 1, stdout: "", stderr: "missing" }),
        executeWith: async () => ({ exitCode: 0, stdout: "ok", stderr: "" }),
      },
    });
    expect(accepted.acquired).toBe(true);
    expect(accepted.tier).toBe(3);
    expect(accepted.mountedTools).toEqual(["forged_svg_parse"]);
    expect(accepted.empowermentDelta?.dReachable).toBe(1);
    expect(accepted.empowermentDelta?.regressed).toEqual([]);
    expect(registry.get("forged_svg_parse")).toBeDefined();

    // 2. Zero empowerment delta (dReachable = 0) -> REJECTED and unregistered!
    const rejected = await engine.acquire({
      capability: "noop_theater",
      intent: "No-op capability",
      probePlan: {
        probes: [{ id: "real-outcome", script: "check_real" }],
        executeWithout: async () => ({ exitCode: 1, stdout: "", stderr: "fail" }),
        executeWith: async () => ({ exitCode: 1, stdout: "", stderr: "still fail" }),
      },
    });
    expect(rejected.acquired).toBe(false);
    expect(rejected.tier).toBe(3);
    expect(rejected.empowermentDelta?.dReachable).toBe(0);
    expect(rejected.reason).toContain("Empowerment gate rejected");
    expect(registry.get("forged_noop_theater")).toBeUndefined();
  });

  it("Tier 4: runs health repair pass, tracks ledger telemetry, and invokes evolution publish hook", async () => {
    const registry = new ToolRegistry();
    let published: CapabilityEvolutionMaintenanceResult | undefined;
    const forge: CapabilityForgePort = {
      forge: async () => ({ adopted: false, result: {}, forgesUsed: 0, reason: "unused" }),
      getRegisteredTool: () => undefined,
      unhealthyTools: () => [{ name: "flaky_scraper" }],
      runHealthPass: async () => ({
        repaired: ["flaky_scraper"],
        retired: [],
        skipped: [],
        failed: [],
      }),
    };

    const engine = createCapabilityAcquisitionEngine({
      registry,
      forge,
      onEvolutionPublish: (summary) => {
        published = summary;
      },
    });

    const maintenance = await engine.runEvolutionMaintenance();
    expect(maintenance.unhealthyBefore).toEqual(["flaky_scraper"]);
    expect(maintenance.repaired).toEqual(["flaky_scraper"]);
    expect(published).toEqual(maintenance);
  });

  it("end-to-end: acquire_capability tool hot-mounts new tool callable immediately in the same ToolRegistry", async () => {
    const registry = new ToolRegistry();
    const engine = createCapabilityAcquisitionEngine({
      registry,
      providers: [
        {
          id: "audio-provider",
          name: "Audio Toolkit",
          domains: ["audio"],
          keywords: ["transcribe", "whisper", "wav"],
          description: "Audio transcription tools",
          mount: async () => ({
            mounted: true,
            tools: [makeTool("audio_transcribe", "Transcribe WAV audio to text", "hello world")],
          }),
        },
      ],
    });

    const acquireTool = createAcquireCapabilityTool(engine);
    registry.register(acquireTool);

    const callResult = await acquireTool.execute(
      {
        capability: "audio_transcribe",
        intent: "Transcribe meeting WAV recording",
        domain: "audio",
      },
      { agentId: "agent-1", runId: "run-1", toolCallId: "call-1" },
    );

    expect(callResult).toMatchObject({
      acquired: true,
      tier: 1,
      tierName: "provider_hot_attach",
      mountedTools: ["audio_transcribe"],
    });

    // Newly mounted tool is immediately callable in the exact same ToolRegistry!
    const mountedTool = registry.get("audio_transcribe");
    expect(mountedTool).toBeDefined();
    const transcript = await mountedTool?.execute(
      {},
      { agentId: "agent-1", runId: "run-1", toolCallId: "call-2" },
    );
    expect(transcript).toBe("hello world");

    // WeakMap zero-widening attachment check
    const opts = withCapabilityAcquisition({ customFlag: true }, engine);
    expect(getCapabilityAcquisitionEngine(opts)).toBe(engine);
  });
});
