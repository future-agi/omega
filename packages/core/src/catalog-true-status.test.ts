import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  OMEGA_CONNECTOR_CATALOG,
  OMEGA_DEFAULT_PERSONAL_CONNECTOR_IDS,
  createPersonalAgentKit,
  resolveOmegaConnectors
} from "./connectors.js";
import { OMEGA_BUILTIN_PERSONAL_TOOLS, builtInPersonalToolManifest, createCorePersonalTools } from "./personal-tools.js";

/**
 * True status: the connector catalog's planned connectors and the planned personal tool
 * groups state their status in neutral words ("planned", "in this release"), in the kit's output and on the docs pages,
 * and the behaviour matches: nothing planned reaches an agent. The cross-package check that every shipped name has an
 * executor is packages/cli/src/catalog-executors.test.ts; this file holds the wording and the core-only behaviour.
 */
const PLANNING = /\byet\b|coming soon|roadmap|later phase|follow-up/iu;
const page = (relative: string) => readFileSync(fileURLToPath(new URL(`../../../docs/public-docs/${relative}`, import.meta.url)), "utf8");

describe("true status: planned connectors say so, and reach no agent", () => {
  it("the kit gives the agent no planned tool and marks each planned connector in neutral words", () => {
    const planned = OMEGA_CONNECTOR_CATALOG.filter((connector) => connector.status === "planned");
    expect(planned.length).toBeGreaterThan(0);
    const kit = createPersonalAgentKit({ id: "true_status", model: "echo", connectors: OMEGA_CONNECTOR_CATALOG.map((connector) => connector.id) });
    const plannedNames = new Set(OMEGA_CONNECTOR_CATALOG.flatMap((connector) => connector.plannedTools ?? []));
    expect((kit.agent.tools ?? []).filter((tool) => plannedNames.has(tool) && !OMEGA_CONNECTOR_CATALOG.some((c) => (c.tools ?? []).includes(tool)))).toEqual([]);
    const agentsMd = kit.bootstrapFiles.find((file) => file.path === "AGENTS.md")!.content;
    for (const connector of planned) {
      expect(connector.tools ?? [], connector.id).toEqual([]);
      expect(agentsMd, connector.id).toContain(`- ${connector.id} (planned: no package in this release exports anything behind it):`);
    }
    const toolsMd = kit.bootstrapFiles.find((file) => file.path === "TOOLS.md")!.content;
    expect(toolsMd).toContain("## Planned (no package in this release exports an executor for these)");
    for (const file of kit.bootstrapFiles) expect(file.content, file.path).not.toMatch(PLANNING);
  });

  it("the docs state how many default connectors are planned, and the count is the catalog's", () => {
    const defaults = resolveOmegaConnectors(OMEGA_DEFAULT_PERSONAL_CONNECTOR_IDS);
    const planned = defaults.filter((connector) => connector.status === "planned").length;
    const text = page("how-to/agents/build-an-agent-from-a-brief.md");
    expect(text).toContain(`${planned} of the ${defaults.length} default connectors are \`planned\`: the kit records them and gives the agent none of their tools.`);
    expect(text).toContain("Most of them do not ship in this release");
    expect(text).not.toMatch(/do not ship yet/u);
  });
});

describe("true status: planned personal tool groups say so, and build no tool", () => {
  it("no planned group's tool is built by createCorePersonalTools, and the manifest says planned", () => {
    const built = new Set(createCorePersonalTools({ enableViewImage: true }).map((tool) => tool.name));
    const groups = OMEGA_BUILTIN_PERSONAL_TOOLS.filter((group) => group.status === "planned");
    expect(groups.map((group) => group.id)).toEqual(["personal.clipboard", "personal.notifications", "personal.productivity", "personal.shell-sessions", "personal.media-capture", "personal.devices"]);
    const manifest = builtInPersonalToolManifest() as { tools: { id: string; status: string }[] };
    for (const group of groups) {
      expect(group.tools.filter((name) => built.has(name)), group.id).toEqual([]);
      expect(manifest.tools.find((entry) => entry.id === group.id)?.status, group.id).toBe("planned");
    }
  });

  it("each planned group's summary opens with 'Not available in this release', with no 'Planned:' prefix, and the status stays planned", () => {
    const groups = OMEGA_BUILTIN_PERSONAL_TOOLS.filter((group) => group.status === "planned");
    expect(Object.fromEntries(groups.map((group) => [group.id, group.summary]))).toEqual({
      "personal.clipboard": "Not available in this release: reading or writing clipboard contents with explicit permission and redaction-aware evidence.",
      "personal.notifications": "Not available in this release: sending local notifications and user prompts from long-running personal agents.",
      "personal.productivity": "Not available in this release: reading and updating calendar, mail, and document systems through account-scoped connectors.",
      "personal.shell-sessions": "Not available in this release: long-lived shell sessions with transcript replay, interrupts, and resumable command state.",
      "personal.media-capture": "Not available in this release: capturing screen, camera, and audio streams for realtime agents with explicit user consent.",
      "personal.devices": "Not available in this release: inspecting and controlling approved user devices, OS settings, and process state."
    });
    const manifest = builtInPersonalToolManifest() as { tools: { id: string; status: string; summary: string }[] };
    for (const group of groups) {
      const entry = manifest.tools.find((tool) => tool.id === group.id)!;
      expect(entry.status, group.id).toBe("planned");
      expect(entry.summary, group.id).toBe(group.summary);
      expect(entry.summary, group.id).not.toMatch(/^Planned:|\bplanned\b/iu);
      expect(entry.summary, group.id).not.toMatch(PLANNING);
    }
    // A group that ships tools keeps a summary that says what it does.
    for (const group of OMEGA_BUILTIN_PERSONAL_TOOLS.filter((candidate) => candidate.status !== "planned")) {
      expect(group.summary, group.id).not.toContain("not available in this release");
    }
  });

  it("the docs name the planned groups in neutral words", () => {
    const text = page("how-to/agents/run-a-personal-agent.md");
    expect(text).toContain("clipboard, notifications, productivity, shell sessions, media capture and devices are `planned`, with no tools behind them in this release.");
    expect(text).toContain("The example binds `channel.webchat`, a `planned` connector: the record keeps the binding, and no package in this release delivers messages through it.");
    expect(resolveOmegaConnectors(["channel.webchat"])[0]!.status).toBe("planned");
    expect(text).not.toMatch(/no tools behind them yet/u);
  });
});
