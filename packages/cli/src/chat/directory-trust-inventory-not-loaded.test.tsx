/**
 * Project MCP servers are read for the trust list but never started (`mergeChatConfigs` drops them), so the list
 * names them under their own heading and the "Loads from this folder" count leaves them out.
 */
import { render } from "ink-testing-library";
import { describe, expect, it, vi } from "vitest";
import { buildTrustCeremony } from "./directory-trust.js";
import { TrustPrompt } from "./tui/components/TrustPrompt.js";
import { promptTakesEnter } from "./tui/prompt-ready.test-helper.js";
import { defaultTuiTheme } from "./tui/theme.js";
import {
  TRUST_INVENTORY_MCP_NOTE,
  TRUST_INVENTORY_NOT_LOADED_HEADING,
  directoryTrustInventoryLines,
  type DirectoryTrustInventory,
  type DirectoryTrustInventoryGroup,
} from "./directory-trust-inventory.js";

function inventoryOf(groups: readonly DirectoryTrustInventoryGroup[]): DirectoryTrustInventory {
  return {
    directory: "/work/ws",
    groups,
    total: groups.reduce((sum, entry) => sum + entry.items.length, 0),
  };
}

const mcp = (items: readonly string[]): DirectoryTrustInventoryGroup => ({
  kind: "mcpServers",
  label: "MCP servers",
  items,
  ...(items.length > 0 ? { note: TRUST_INVENTORY_MCP_NOTE } : {}),
  notLoaded: true,
});

/** The tracker's repro: a folder whose only item is `mcpServers: [demo]` in `.omega/chat.config.json`. */
const MCP_ONLY = inventoryOf([
  { kind: "instructions", label: "instruction files", items: [] },
  { kind: "skills", label: "skills", items: [] },
  mcp(["demo"]),
  {
    kind: "hooks",
    label: "hooks",
    items: [],
    note: "no workspace hooks configured in .omega/hooks.json",
  },
  { kind: "approvalSettings", label: "approval settings", items: [] },
  { kind: "tools", label: "agents, commands and tools", items: [] },
]);

describe("trust inventory: MCP servers a folder declares", () => {
  it("a folder with only a project MCP server loads nothing, and lists the server as not loaded", () => {
    const inventory = MCP_ONLY;
    for (const compact of [false, true]) {
      // Nothing loads, so the empty groups are left out and the server is not pushed off a short card.
      expect(directoryTrustInventoryLines(inventory, { width: 100, compact })).toEqual([
        "Loads from this folder: nothing",
        TRUST_INVENTORY_NOT_LOADED_HEADING,
        `  MCP servers (1): demo · ${TRUST_INVENTORY_MCP_NOTE}`,
      ]);
    }
  });

  it("the count under 'Loads from this folder' leaves out the servers that never start", () => {
    const inventory = inventoryOf([
      { kind: "instructions", label: "instruction files", items: ["AGENTS.md"] },
      mcp(["repo-db", "docs-search"]),
    ]);
    const lines = directoryTrustInventoryLines(inventory);
    expect(lines).toEqual([
      "Loads from this folder (1 item):",
      "  instruction files (1): AGENTS.md",
      TRUST_INVENTORY_NOT_LOADED_HEADING,
      `  MCP servers (2): repo-db, docs-search · ${TRUST_INVENTORY_MCP_NOTE}`,
    ]);
  });

  it("no MCP servers: no not-loaded heading and no empty MCP line", () => {
    const inventory = inventoryOf([
      { kind: "instructions", label: "instruction files", items: ["AGENTS.md"] },
      { kind: "hooks", label: "hooks", items: [] },
      mcp([]),
    ]);
    expect(directoryTrustInventoryLines(inventory)).toEqual([
      "Loads from this folder (1 item):",
      "  instruction files (1): AGENTS.md",
      "  hooks (0): none",
    ]);
  });
});

describe("the trust card with only a project MCP server (80x24)", () => {
  it("names the server as not loaded within the card's list budget", async () => {
    const { lastFrame, stdin } = render(
      <TrustPrompt
        theme={defaultTuiTheme}
        ceremony={buildTrustCeremony({ workspaceRoot: "/work/ws", homeDir: "/home/dev" })}
        columns={80}
        rows={24}
        inventory={MCP_ONLY}
        maxInventoryRows={24 - 17}
        onDecide={() => {}}
      />,
    );
    // The list is one key away: the card itself names what the folder brings in a sentence.
    await promptTakesEnter();
    stdin.write("p");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Hide what the folder brings"));
    const text = (lastFrame() ?? "").replace(/[│╭╮╰╯─]/gu, " ").replace(/\s+/gu, " ");
    expect(text).toContain(
      "Loads from this folder: nothing Declared here, not loaded: MCP servers (1): demo",
    );
    expect(text).not.toMatch(/Loads from this folder \(\d+ items?\)/u);
  });
});
