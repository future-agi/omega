import { describe, expect, it } from "vitest";
import {
  orderSlashDiscoveryEntries,
  SLASH_CORE_TIER,
  slashDiscoveryCategorySafeNext,
  slashDiscoveryFlow,
  slashDiscoveryFlowGuide,
  slashDiscoveryGuidance,
  slashDiscoveryJourneyGuide,
  slashDiscoveryKeywords,
  slashDiscoveryMenuGroup,
  slashDiscoveryRank,
  slashDiscoverySearchText,
  slashDiscoverySuggestions,
  slashDiscoveryUsesFlowTabs,
  slashDiscoveryVisibility,
  type SlashDiscoveryEntry,
} from "./slash-discovery.js";

const BANNED_DISPLAY_JARGON = /\bsociety\b|\borganisms?\b|\blanes?\b|\breceipts?\b|\bpostures?\b|M-1|\borgans?\b|\bcockpit\b|\belastic\b/i;

describe("slash discovery ranking", () => {
  it("promotes the user core tier (not operator commands) when the full catalog is present", () => {
    const entries: readonly SlashDiscoveryEntry[] = [
      { name: "/zebra", summary: "extension command", category: "extension" },
      { name: "/permissions", summary: "safety settings", category: "operator" },
      { name: "/memory", summary: "inspect memory", category: "memory" },
      { name: "/home", summary: "command center", category: "core" },
      { name: "/workflow", summary: "choose route", category: "workflow" },
      { name: "/society", summary: "agent team", category: "team" },
      { name: "/tasks", summary: "background work", category: "team" },
      { name: "/capabilities", summary: "tools and MCP", category: "capabilities" },
      { name: "/connect", summary: "connect apps", category: "setup" },
      { name: "/realtime", summary: "continuity", category: "capabilities" },
      { name: "/quickstart", summary: "first run", category: "setup" },
    ];

    const ordered = orderSlashDiscoveryEntries(entries).map((entry) => entry.name);
    // Core-tier commands outrank everything else, in the curated order.
    expect(ordered.indexOf("/connect")).toBeLessThan(ordered.indexOf("/memory"));
    expect(ordered.indexOf("/memory")).toBeLessThan(ordered.indexOf("/tasks"));
    expect(ordered.indexOf("/tasks")).toBeLessThan(ordered.indexOf("/workflow"));
    expect(ordered.indexOf("/workflow")).toBeLessThan(ordered.indexOf("/permissions"));
    // Operator/extension commands sink to the bottom band.
    expect(ordered.indexOf("/permissions")).toBeLessThan(ordered.indexOf("/society"));
    expect(ordered[ordered.length - 1]).toBe("/zebra");
  });

  it("does not reorder tiny local menus that are not the full command catalog", () => {
    const entries: readonly SlashDiscoveryEntry[] = [
      { name: "/memory", summary: "inspect memory", category: "memory" },
      { name: "/model", summary: "switch model", category: "core" },
    ];

    expect(orderSlashDiscoveryEntries(entries).map((entry) => entry.name)).toEqual(["/memory", "/model"]);
  });

  it("search text includes command categories, aliases, examples, and safety metadata", () => {
    const text = slashDiscoverySearchText({
      name: "/agents",
      summary: "agent roster",
      aliases: ["/team"],
      usage: "/agents --json",
      category: "team",
      categoryLabel: "Agents and Background",
      effectLabel: "instant — nothing sent to the AI",
      safetyLabel: "No model turn",
      examples: ["/agents"],
      safeNext: ["/society --json"],
    });

    expect(text).toContain("team");
    expect(text).toContain("agents and background");
    expect(text).toContain("agent teams, fixed society, and elastic delegation");
    expect(slashDiscoverySearchText({
      name: "/society",
      summary: "inspect or propose a team of agents — form does not launch; live toggle is /society-mode",
      category: "team",
    })).toContain("form does not launch");
    expect(text).toContain("/society --json");
    expect(slashDiscoveryRank({ name: "/agents", summary: "agent roster", category: "team" })).toBeLessThan(
      slashDiscoveryRank({ name: "/zebra", summary: "extension command", category: "extension" })
    );
  });

  it("adds runnable fallback examples and next commands for high-value flows", () => {
    expect(slashDiscoveryGuidance({ name: "/workflow", summary: "route work" })).toEqual({
      examples: ["/workflow elastic", "/workflow organism"],
      safeNext: ["/task-tree --json", "/route last --json"],
    });
    expect(slashDiscoveryGuidance({ name: "/permissions", summary: "safety" })).toEqual({
      examples: ["/permissions --json", "/permissions queue --json"],
      safeNext: ["/sandbox --json", "/approve <command>"],
    });
    expect(slashDiscoveryGuidance({ name: "/connect", summary: "connectors" })).toEqual({
      examples: ["/connect --json", "/connect apps --json"],
      safeNext: ["/channels --json", "/notifications --json"],
    });
    expect(slashDiscoveryGuidance({ name: "/realtime", summary: "continuity" })).toEqual({
      examples: ["/realtime --json", "/realtime notifications --once --json"],
      safeNext: ["/channels --json", "/framework --json"],
    });
    expect(slashDiscoveryGuidance({ name: "/unknown", summary: "unknown" })).toEqual({ examples: [], safeNext: [] });
  });

  it("includes fallback guidance in search text", () => {
    const text = slashDiscoverySearchText({ name: "/workflow", summary: "route work" });
    expect(text).toContain("/workflow elastic");
    expect(text).toContain("/task-tree --json");
  });

  it("adds safe connector keywords without implying live connector execution", () => {
    expect(slashDiscoveryKeywords({ name: "/platforms", summary: "platform parity" })).toEqual(expect.arrayContaining(["whatsapp", "integration", "parity"]));
    expect(slashDiscoverySearchText({ name: "/connect", summary: "connection handoff" })).toContain("whatsapp");
    expect(slashDiscoverySearchText({ name: "/realtime", summary: "session continuity" })).toContain("live");
  });

  it("provides category-level safe next commands for sparse catalog records", () => {
    expect(slashDiscoveryCategorySafeNext({
      name: "/color",
      summary: "prompt color posture",
      category: "operator",
    })).toEqual(["/permissions --json", "/doctor --json", "/help /color"]);
    expect(slashDiscoverySearchText({
      name: "/color",
      summary: "prompt color posture",
      category: "operator",
    })).toContain("/permissions --json");
    expect(slashDiscoveryCategorySafeNext({ name: "/unknown", summary: "unknown" })).toEqual([]);
  });

  it("suggests close slash commands and safe intent routes for typo recovery", () => {
    const entries: readonly SlashDiscoveryEntry[] = [
      { name: "/home", summary: "command center" },
      { name: "/workflow", summary: "choose route" },
      { name: "/connect", summary: "connector posture" },
      { name: "/platforms", summary: "platform parity" },
      { name: "/channels", summary: "local messaging channels" },
      { name: "/realtime", summary: "session continuity" },
    ];

    expect(slashDiscoverySuggestions("/worflow", entries).map((entry) => entry.name)).toEqual(["/workflow"]);
    expect(slashDiscoverySuggestions("/watsap", entries).map((entry) => entry.name)).toEqual([
      "/connect",
      "/platforms",
      "/channels",
    ]);
    expect(slashDiscoverySuggestions("/zzzzzz", entries)).toEqual([]);
  });

  it("assigns user-facing command-center flows to key Omega capability commands", () => {
    expect(slashDiscoveryFlow({ name: "/workflow", summary: "route work" })).toEqual({
      id: "route",
      label: "Route",
      detail: "direct answer, full Omega task tree, fixed society, or elastic society execution",
    });
    expect(slashDiscoveryFlow({ name: "/permissions", summary: "sandbox" })?.label).toBe("Safety");
    expect(slashDiscoveryFlow({ name: "/capabilities", summary: "tool inventory" })?.label).toBe("Tools");
    expect(slashDiscoveryFlow({ name: "/connect", summary: "connectors" })?.label).toBe("Connect");
    expect(slashDiscoveryFlow({ name: "/realtime", summary: "continuity" })?.label).toBe("Realtime");
    expect(slashDiscoveryFlow({ name: "/unknown", summary: "unknown" })).toBeUndefined();
  });

  it("aggregates an active command-center flow guide from visible commands", () => {
    const entries: readonly SlashDiscoveryEntry[] = [
      { name: "/home", summary: "command center" },
      { name: "/workflow", summary: "route work" },
      { name: "/route", summary: "route receipt" },
      { name: "/connect", summary: "connectors" },
      { name: "/realtime", summary: "continuity" },
    ];

    expect(slashDiscoveryFlowGuide("flow:route", entries)).toEqual({
      id: "route",
      label: "Route",
      detail: "direct answer, full Omega task tree, fixed society, or elastic society execution",
      commands: ["/workflow", "/route"],
      examples: ["/workflow elastic", "/workflow organism", "/route elastic"],
      safeNext: ["/task-tree --json", "/route last --json"],
    });
    expect(slashDiscoveryFlowGuide("connect", entries)).toEqual(expect.objectContaining({
      label: "Connect",
      commands: ["/connect"],
      examples: ["/connect --json", "/connect apps --json"],
      safeNext: ["/channels --json", "/notifications --json"],
    }));
    expect(slashDiscoveryFlowGuide("missing", entries)).toBeUndefined();
  });

  it("builds a plain-language journey for the full command center", () => {
    const entries: readonly SlashDiscoveryEntry[] = [
      { name: "/home", summary: "command center" },
      { name: "/workflow", summary: "route work" },
      { name: "/society", summary: "society posture" },
      { name: "/task-tree", summary: "task-tree progress" },
      { name: "/permissions", summary: "safety posture" },
    ];

    expect(slashDiscoveryJourneyGuide(entries, "flow:route")).toEqual({
      summary: "type the task normally; Omega brings in a team of agents when it helps",
      steps: [
        {
          flowId: "start",
          commandToken: "/home",
          command: "/home",
          label: "Start",
          detail: "see session state",
          active: false,
        },
        {
          flowId: "route",
          commandToken: "/workflow",
          command: "/workflow elastic",
          label: "Route",
          detail: "choose how tasks run",
          active: true,
        },
        {
          flowId: "society",
          commandToken: "/society",
          command: "/society --json",
          label: "Team",
          detail: "see the agent team",
          active: false,
        },
        {
          flowId: "tasks",
          commandToken: "/task-tree",
          command: "/task-tree --json",
          label: "Tasks",
          detail: "check task progress",
          active: false,
        },
        {
          flowId: "safety",
          commandToken: "/permissions",
          command: "/permissions --json",
          label: "Safety",
          detail: "check guardrails",
          active: false,
        },
      ],
    });
    expect(slashDiscoveryJourneyGuide(entries.slice(0, 2), "flow:start")).toBeUndefined();
  });

  it("defines a ~14-command core tier with plain-language one-liners", () => {
    expect(SLASH_CORE_TIER.length).toBeGreaterThanOrEqual(12);
    expect(SLASH_CORE_TIER.length).toBeLessThanOrEqual(15);
    expect(SLASH_CORE_TIER.map((command) => command.token)).toEqual(
      expect.arrayContaining(["/help", "/new", "/resume", "/model", "/login", "/add", "/stop", "/exit"])
    );
    for (const command of SLASH_CORE_TIER) {
      expect(command.summary, command.token).not.toMatch(BANNED_DISPLAY_JARGON);
      expect(command.summary.length, command.token).toBeLessThanOrEqual(60);
    }
  });

  it("tiers visibility: core commands surface first, operator/release tooling is advanced", () => {
    expect(slashDiscoveryVisibility({ name: "/model", summary: "choose model" })).toBe("core");
    expect(slashDiscoveryVisibility({ name: "/review", summary: "review a diff" })).toBe("standard");
    for (const advanced of ["/release", "/dogfood", "/readiness", "/heapdump", "/stickers", "/yolo", "/setup-vertex"]) {
      expect(slashDiscoveryVisibility({ name: advanced, summary: "x" }), advanced).toBe("advanced");
    }
  });

  it("maps every command to exactly one of the 7 menu groups (+ More fallback)", () => {
    expect(slashDiscoveryMenuGroup({ name: "/model", summary: "" })).toBe("basics");
    expect(slashDiscoveryMenuGroup({ name: "/add", summary: "" })).toBe("files");
    expect(slashDiscoveryMenuGroup({ name: "/review", summary: "" })).toBe("coding");
    expect(slashDiscoveryMenuGroup({ name: "/agents", summary: "" })).toBe("agents");
    expect(slashDiscoveryMenuGroup({ name: "/mcp", summary: "" })).toBe("apps");
    expect(slashDiscoveryMenuGroup({ name: "/sessions", summary: "" })).toBe("session");
    expect(slashDiscoveryMenuGroup({ name: "/theme", summary: "" })).toBe("settings");
    // Unmapped commands fall into "more" instead of leaking internal category labels.
    expect(slashDiscoveryMenuGroup({ name: "/zzz-unknown", summary: "" })).toBe("more");
    // Category fallback still routes sensibly.
    expect(slashDiscoveryMenuGroup({ name: "/custom", summary: "", category: "operator" })).toBe("settings");
  });

  it("uses flow tabs only when the menu looks like the full command center", () => {
    expect(slashDiscoveryUsesFlowTabs([
      { name: "/home", summary: "command center" },
      { name: "/workflow", summary: "route work" },
      { name: "/society", summary: "team routes" },
      { name: "/tasks", summary: "background tasks" },
    ])).toBe(true);
    expect(slashDiscoveryUsesFlowTabs([
      { name: "/home", summary: "command center" },
      { name: "/workflow", summary: "route work" },
    ])).toBe(false);
    expect(slashDiscoveryUsesFlowTabs([
      { name: "/memory", summary: "memory" },
      { name: "/model", summary: "model" },
    ])).toBe(false);
  });
});
