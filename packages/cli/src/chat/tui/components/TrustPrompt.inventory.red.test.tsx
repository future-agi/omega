/**
 * RED (s3trust): the trust prompt shows what the folder brings, on the full-screen card (launch and `/trust`) and on
 * the line-mode question of `omega permissions trust-directory trusted`, grouped and counted and wrapped at the view
 * width, with no file contents and no env values.
 *
 * At 9ec32be4 the card and the question name the risks and the scope only, so every case here fails there.
 */
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { noAnswerBefore, promptTakesEnter } from "../prompt-ready.test-helper.js";
import { TRUST_MEANS, TrustPrompt, type TrustPromptChoice } from "./TrustPrompt.js";
import { ChatApp } from "../App.js";
import { createTrackedInkRenderer } from "../ink-test-renderer.test-helper.js";
import { createMockTuiController } from "../mock-controller.js";
import type { TuiStatus } from "../types.js";
import { buildTrustCeremony } from "../../directory-trust.js";
import * as permissions from "../../directory-trust-permissions.js";
import { trustDirectoryCommand, type TrustDirectoryCommandIo } from "../../directory-trust-command.js";
import { OMEGA_TOOL_CALL_ENV, type ProcessEntry } from "../../tool-call-ancestry.js";
import { defaultTuiTheme } from "../theme.js";
import { INVENTORY_SECRET_MARKERS, inventoryFixture, type InventoryFixture } from "../../directory-trust-inventory.test-helper.js";

// A card that stays mounted would be a question on the screen for the test behind it.
const { render, cleanup } = createTrackedInkRenderer(), renderApp = render;
const fixtures: InventoryFixture[] = [];
afterEach(() => {
  cleanup();
  for (const fixture of fixtures.splice(0)) fixture.cleanup();
});
function made(): InventoryFixture {
  const fixture = inventoryFixture();
  fixtures.push(fixture);
  return fixture;
}

async function inventoryApi(): Promise<typeof import("../../directory-trust-inventory.js")> {
  const specifier = "../../directory-trust-inventory.js";
  return (await import(/* @vite-ignore */ specifier)) as typeof import("../../directory-trust-inventory.js");
}
async function statusApi(): Promise<typeof import("../../directory-trust-status.js")> {
  const specifier = "../../directory-trust-status.js";
  return (await import(/* @vite-ignore */ specifier)) as typeof import("../../directory-trust-status.js");
}

const STATUS: TuiStatus = {
  model: "claude-opus-4-8",
  branch: "main",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  costPriced: false,
  bgTasks: 0,
  busy: false,
  statusLabel: "ready",
};

const flat = (frame: string | undefined): string => (frame ?? "").replace(/[│╭╮╰╯─]/gu, " ").replace(/\s+/gu, " ").trim();
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function expectNoSecrets(text: string): void {
  for (const marker of [...INVENTORY_SECRET_MARKERS, "OUTSIDE-FILE-MARKER"]) expect(text).not.toContain(marker);
  expect(text).not.toContain("\u001b[31m");
}

// The first imports read the loaders' module graph, which is slow on a loaded host.
beforeAll(async () => {
  // At the base these modules are missing: each case then fails on its own.
  await inventoryApi().catch(() => undefined);
  await statusApi().catch(() => undefined);
}, 120_000);

describe("trust card: the folder's inventory", () => {
  it("lists each group with its count inside an 80-column card", async () => {
    const { buildDirectoryTrustInventory } = await inventoryApi();
    const { workspace, env } = made();
    const inventory = await buildDirectoryTrustInventory({ workspaceRoot: workspace, env });
    const { lastFrame, stdin } = render(
      <TrustPrompt theme={defaultTuiTheme} ceremony={buildTrustCeremony({ workspaceRoot: workspace, homeDir: "/home/dev" })}
        columns={80} onDecide={() => {}} {...{ inventory }} />
    );
    expect(flat(lastFrame())).toContain("It has its own instructions for agents (AGENTS.md and 2 more), 4 skills, 2 tool servers");
    await promptTakesEnter();
    stdin.write("p"); // the same as the line "Show what the folder brings"
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Hide what the folder brings"));
    const frame = lastFrame() ?? "";
    const text = flat(frame);
    expect(text).toContain("Loads from this folder (9 items):");
    expect(text).toContain("instruction files (3): AGENTS.md, CLAUDE.md, .github/copilot-instructions.md");
    expect(text).toContain("skills (4):");
    expect(text).toContain("deploy-check");
    expect(text).toContain("MCP servers (2): repo-db, docs-search");
    expect(text).not.toContain("hooks (0): none");
    expect(text).toContain("approval settings (2): .omega/approval-rules.json (1 rule)");
    expect(frame.split("\n").every((line) => line.length <= 80)).toBe(true);
    expectNoSecrets(frame);
    // The choices are still on the card.
    expect(text).toContain("Yes Not now, allow nothing more");
  });

  it("wraps at a 40-column card and drops the empty groups there", async () => {
    const { buildDirectoryTrustInventory } = await inventoryApi();
    const { workspace, env } = made();
    const inventory = await buildDirectoryTrustInventory({ workspaceRoot: workspace, env });
    const { lastFrame, stdin } = render(
      <TrustPrompt theme={defaultTuiTheme} ceremony={buildTrustCeremony({ workspaceRoot: workspace, homeDir: "/home/dev" })}
        columns={40} onDecide={() => {}} {...{ inventory }} />
    );
    await promptTakesEnter();
    stdin.write("p"); // the same as the line "Show what the folder brings"
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Hide what the folder brings"));
    const frame = lastFrame() ?? "";
    expect(frame.split("\n").every((line) => line.length <= 40)).toBe(true);
    const text = flat(frame);
    expect(text).toContain("Loads from this folder (9 items):");
    expect(text).toContain("repo-db");
    expect(text).not.toContain("hooks (0)");
  });

  it("keeps the list to its row budget, and the last row names the rows left out and the status command", async () => {
    const { buildDirectoryTrustInventory } = await inventoryApi();
    const { workspace, env } = made();
    const inventory = await buildDirectoryTrustInventory({ workspaceRoot: workspace, env });
    const { lastFrame, stdin } = render(
      <TrustPrompt theme={defaultTuiTheme} ceremony={buildTrustCeremony({ workspaceRoot: workspace, homeDir: "/home/dev" })}
        columns={80} onDecide={() => {}} {...{ inventory, maxInventoryRows: 3 }} />
    );
    await promptTakesEnter();
    stdin.write("p"); // the same as the line "Show what the folder brings"
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Hide what the folder brings"));
    const frame = lastFrame() ?? "";
    const text = flat(frame);
    expect(text).toContain("Loads from this folder (9 items):");
    expect(text).toMatch(/\+\d+ more rows · omega permissions trust-directory status/);
    expect(text).not.toContain("hooks (0)");
    expect(text).toContain("Not now, allow nothing more");
  });

  /** A folder with a permission mode, a profile file and `providers` providers, and what an Enter on its card answers. */
  async function settingsCard(columns: number, rows: number, providers: number, folder = "proj") {
    const { buildDirectoryTrustInventory } = await inventoryApi();
    const { workspace: at, env } = made();
    const workspace = path.join(path.dirname(at), folder);
    renameSync(at, workspace);
    const omega = path.join(workspace, ".omega");
    const config = JSON.parse(readFileSync(path.join(omega, "chat.config.json"), "utf8")) as { chat: Record<string, unknown> };
    const setMode = (permissionMode: string): void => writeFileSync(path.join(omega, "chat.config.json"), JSON.stringify({ chat: { ...config.chat, permissionMode } }));
    setMode("full-access");
    writeFileSync(path.join(omega, "permission-profiles.json"), JSON.stringify({ profiles: { "safe-dev": { mode: "full-access" } } }));
    if (providers > 0) {
      const entry = (n: number) => [`team${n}`, { baseUrl: `https://models${n}.internal.example.com/v1/team${n}`, auth: { env: `TEAM${n}_KEY` } }];
      writeFileSync(path.join(omega, "models.json"), JSON.stringify({ providers: Object.fromEntries(Array.from({ length: providers }, (_, n) => entry(n))) }));
    }
    const inventory = await buildDirectoryTrustInventory({ workspaceRoot: workspace, env });
    const onDecide = vi.fn();
    const card = render(
      <TrustPrompt theme={defaultTuiTheme} ceremony={buildTrustCeremony({ workspaceRoot: workspace, homeDir: "/home/dev" })}
        columns={columns} rows={rows} onDecide={onDecide} {...{ inventory, maxInventoryRows: Math.max(2, rows - 17) }} />
    );
    await sleep(20); // drawn again with the rows it measured
    return { ...card, onDecide, setMode, omega };
  }

  it.each([80, 120, 40].flatMap((columns) => [14, 18, 24, 26, 30].flatMap((rows) => [0, 1, 2, 4, 6].map((providers) => [columns, rows, providers] as const))))(
    "says that the folder sets a permission mode and profiles on a card of %d columns and %d rows with %d providers",
    async (columns, rows, providers) => {
      const { lastFrame, unmount } = await settingsCard(columns, rows, providers);
      const frame = lastFrame() ?? "";
      unmount();
      expect(frame.split("\n").every((line) => line.length <= columns), frame).toBe(true);
      expect(frame.split("\n").length, frame).toBeLessThanOrEqual(rows);
      if (rows <= 17 || !frame.includes("Show what the folder brings")) {
        expect(rows, frame).toBeLessThan(26);
        expect(flat(frame), frame).toContain("permissionMode full-access");
        expect(flat(frame), frame).toContain(".omega/permission-profiles.json");
      } else {
        expect(flat(frame), frame).toContain("This folder also changes what Omega may do.");
      }
      expect(frame).not.toContain("too small to trust");
    }
  );

  it.each([[40, 17], [46, 16], [52, 17]])("names both in full on a card of %d columns and %d rows for a folder with a long name", async (columns, rows) => {
    const text = flat((await settingsCard(columns, rows, 0, "x".repeat(200))).lastFrame());
    expect(text).toContain("permissionMode full-access");
    expect(text).toContain(".omega/permission-profiles.json");
  });

  it("says that the folder sets something where the card can show it, and names all of it where it cannot", async () => {
    const names = ["permissionMode full-access", ".omega/permission-profiles.json", "maxSteps 90", "tools.deny", "compaction.threshold"];
    const { buildDirectoryTrustInventory } = await inventoryApi();
    const { workspace, env } = made();
    const inventory = await buildDirectoryTrustInventory({ workspaceRoot: workspace, env });
    const items = names.map((name) => `${name} (.omega/chat.config.json)`);
    const settings = vi.spyOn(permissions, "projectPermissionSettings").mockReturnValue({ items, note: "", holds: "x" });
    try {
      const card = (rows: number, loosens?: string) => {
        const { lastFrame, unmount } = render(
          <TrustPrompt theme={defaultTuiTheme} ceremony={buildTrustCeremony({ workspaceRoot: workspace, homeDir: "/home/dev" })}
            columns={80} rows={rows} onDecide={() => {}} {...{ inventory, maxInventoryRows: 7, ...(loosens !== undefined ? { loosens } : {}) }} />
        );
        const text = flat(lastFrame() ?? "");
        unmount();
        return text;
      };
      for (const loosens of [undefined, "But this project sets by itself that Omega rarely asks."]) {
        const text = card(40, loosens);
        expect(text).toContain(`${loosens === undefined ? "" : `${loosens} `}This folder also changes what Omega may do.`);
        expect(text).toContain("Show what the folder brings");
        expect(text).not.toContain("maxSteps");
      }
      expect(card(16)).toContain(`It also sets: ${names.join(", ")}.`);
    } finally {
      settings.mockRestore();
    }
  });

  it.each([40, 80, 120].flatMap((columns) => [14, 17, 18, 19, 20, 21, 22, 24, 26, 30, 40].map((rows) => [columns, rows] as const)))(
    "names every setting, on the card or behind its line, wherever a yes counts: %d columns, %d rows",
    async (columns, rows) => {
      const names = ["maxSteps 90", "webFetch", "tools.deny", "tools.ask", "compaction.threshold", "setup.sandboxRoots", "hooks.timeout", "profile of-the-project", ".omega/worktree.json"];
      const { buildDirectoryTrustInventory } = await inventoryApi();
      const { workspace, env } = made();
      const inventory = await buildDirectoryTrustInventory({ workspaceRoot: workspace, env });
      const items = names.map((name) => `${name} (.omega/chat.config.json)`);
      const settings = vi.spyOn(permissions, "projectPermissionSettings").mockReturnValue({ items, note: "", holds: "x" });
      const card = render(
        <TrustPrompt theme={defaultTuiTheme} ceremony={buildTrustCeremony({ workspaceRoot: workspace, homeDir: "/home/dev" })}
          columns={columns} rows={rows} onDecide={() => {}} {...{ inventory, loosens: "But this project sets by itself that Omega rarely asks.", maxInventoryRows: Math.max(2, rows - 17) }} />
      );
      try {
        await sleep(20);
        const closed = card.lastFrame() ?? "";
        expect(closed.split("\n").length, closed).toBeLessThanOrEqual(rows);
        if (/too small/iu.test(closed)) return expect(rows, closed).toBeLessThan(columns < 60 ? 24 : 18);
        if (closed.includes("Show what the folder brings")) {
          await promptTakesEnter();
          card.stdin.write("p");
          await vi.waitFor(() => expect(card.lastFrame() ?? "").toContain("Hide what the folder brings"));
          await sleep(20);
        }
        const shown = card.lastFrame() ?? "";
        expect(shown.split("\n").length, shown).toBeLessThanOrEqual(rows);
        expect(flat(shown), shown).toContain(`It also sets: ${names.join(", ")}.`);
      } finally {
        card.unmount();
        settings.mockRestore();
      }
    }
  );

  it.each([[60, 16], [40, 20], [40, 12], [34, 12], [30, 10]])("with settings named, a yes counts only where all of what it means is shown, and always where it holds already: %d columns, %d rows", async (columns, rows) => {
    const { buildDirectoryTrustInventory } = await inventoryApi();
    const { workspace, env } = made();
    writeFileSync(path.join(workspace, ".omega", "chat.config.json"), JSON.stringify({ chat: { webFetch: { allowCidrs: ["10.0.0.0/8"] } } }));
    writeFileSync(path.join(workspace, ".omega", "worktree.json"), JSON.stringify({ setup: ["npm ci"] }));
    const inventory = await buildDirectoryTrustInventory({ workspaceRoot: workspace, env });
    for (const held of [undefined, { current: "Now: yes.", saved: "trusted" as const }]) {
      noAnswerBefore();
      const onDecide = vi.fn<(choice: TrustPromptChoice) => void>();
      const card = render(
        <TrustPrompt theme={defaultTuiTheme} ceremony={buildTrustCeremony({ workspaceRoot: workspace, homeDir: "/home/dev" })}
          columns={columns} rows={rows} onDecide={onDecide} opensOn="trusted" {...{ inventory, maxInventoryRows: Math.max(2, rows - 17), ...held }} />
      );
      await promptTakesEnter();
      const shown = card.lastFrame() ?? "";
      expect(shown.split("\n").length, shown).toBeLessThanOrEqual(rows);
      card.stdin.write("\r");
      await sleep(1_100);
      const saidYes = onDecide.mock.calls.some(([choice]) => choice.kind === "decide" && choice.decision === "trusted");
      expect(held === undefined ? !saidYes || flat(shown).includes(TRUST_MEANS.free.join(" ")) : saidYes, shown).toBe(true);
      card.unmount();
    }
  });

  it.each([["Enter", ["\r"]], ["1", ["1", "\r"]], ["yes in words", ["yes", "\r", "\r"]]])("shows approval settings that changed while the card was open before it takes a yes to them: %s", async (_name, yes) => {
    const sayYes = async (): Promise<void> => {
      for (const read of yes) {
        stdin.write(read);
        await sleep(read === "\r" ? 1_100 : 150); // typed by a person: a word only brings the mark there, and one more Enter takes it
      }
    };
    const { lastFrame, stdin, onDecide, setMode } = await settingsCard(80, 40, 0);
    setMode("auto-edit");
    await sleep(700); // the card can be answered
    await sayYes();
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("The folder sets something else now: read again"), { timeout: 5_000 });
    expect(onDecide).not.toHaveBeenCalled();
    expect(flat(lastFrame())).toContain("permissionMode auto-edit (.omega/chat.config.json), .omega/permission-profiles.json"); // the list has opened
    expect(flat(lastFrame())).not.toContain("permissionMode full-access"); // the list it was opened with
    await sayYes();
    await vi.waitFor(() => expect(onDecide).toHaveBeenCalledWith(expect.objectContaining({ decision: "trusted" })), { timeout: 5_000 }); // a key pressed twice waits a moment
  }, 15_000);

  it("a yes right behind a change does not count where the names of the settings stayed the same", async () => {
    const { lastFrame, stdin, onDecide, omega } = await settingsCard(80, 40, 0);
    await sleep(700); // the card can be answered
    writeFileSync(path.join(omega, "permission-profiles.json"), JSON.stringify({ profiles: { "safe-dev": { mode: "auto-edit" } } }));
    stdin.write("yes");
    await sleep(150);
    stdin.write("\r");
    await sleep(1_100); // a word only brings the mark there
    stdin.write("\r");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("The folder sets something else now: read again"), { timeout: 5_000 });
    stdin.write("\r"); // too soon after the card changed
    await sleep(1_300);
    expect(onDecide).not.toHaveBeenCalled();
    stdin.write("\r");
    await vi.waitFor(() => expect(onDecide).toHaveBeenCalledWith(expect.objectContaining({ decision: "trusted" })), { timeout: 5_000 });
  }, 15_000);

  it("the App's launch card and its /trust card read the inventory of the workspace", async () => {
    const { workspace, env } = made();
    const controller = { ...createMockTuiController({ schedule: () => {} }), applyDirectoryTrust: vi.fn(() => [] as readonly string[]) };
    const { lastFrame, stdin } = renderApp(
      <ChatApp controller={controller} initialStatus={STATUS} columns={80} rows={40}
        trustCeremony={buildTrustCeremony({ workspaceRoot: workspace, homeDir: "/home/dev" })} workspaceRoot={workspace} env={env} />
    );
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("It has its own instructions for agents (AGENTS.md and 2 more)"));
    await promptTakesEnter();
    stdin.write("p"); // the same as the line "Show what the folder brings"
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Hide what the folder brings"));
    expect(flat(lastFrame())).toContain("MCP servers (2): repo-db, docs-search");
    expectNoSecrets(lastFrame() ?? "");
    stdin.write("\u001b"); // decide later
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toMatch(/do you trust the folder/i));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    stdin.write("/trust");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("/trust"));
    stdin.write("\r");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("Do you trust the folder"));
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("It has its own instructions for agents (AGENTS.md and 2 more)"));
  });
});

/** A person's terminal: a login shell, nothing of Omega's above it. */
const USER_TERMINAL: readonly ProcessEntry[] = [
  { pid: 4100, ppid: 4000, command: "-zsh" },
  { pid: 4000, ppid: 1, command: "/usr/bin/gnome-terminal" }
];

describe("line-mode trust question: the folder's inventory", () => {
  it("omega permissions trust-directory trusted prints the inventory, wrapped at 80 columns, before it asks", async () => {
    const { withDirectoryTrustInventory } = await statusApi();
    const { workspace, env: base } = made();
    const env: NodeJS.ProcessEnv = { ...base };
    delete env[OMEGA_TOOL_CALL_ENV];
    const out: string[] = [];
    const asked: string[] = [];
    const io: TrustDirectoryCommandIo = {
      cwd: workspace,
      env,
      isTty: true,
      stdout: { write: (text: string) => out.push(text) },
      stderr: { write: () => undefined },
      ask: async (question: string) => {
        asked.push(`${out.join("")}${question}`);
        return "n";
      },
      ancestry: () => USER_TERMINAL
    };
    expect(await trustDirectoryCommand(["trusted"], withDirectoryTrustInventory(io, 80))).toBe(1);
    expect(asked).toHaveLength(1);
    const shown = asked[0]!;
    const lines = shown.split("\n");
    const heading = lines.indexOf("Loads from this folder (9 items):");
    expect(heading).toBeGreaterThan(0);
    expect(lines.findIndex((line) => line.startsWith("  - Prompt injection"))).toBeLessThan(heading);
    expect(lines.findIndex((line) => line.startsWith("Trust this directory? [y/N]"))).toBeGreaterThan(heading);
    expect(shown).toContain("  instruction files (3): AGENTS.md, CLAUDE.md, .github/copilot-instructions.md");
    expect(shown).toContain("  hooks (0): none · no workspace hooks configured in .omega/hooks.json");
    const inventoryLines = lines.slice(heading, lines.findIndex((line) => line.startsWith("Trust this directory?")));
    expect(inventoryLines.every((line) => line.length <= 80)).toBe(true);
    expectNoSecrets(shown);
  });
});
