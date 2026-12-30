/**
 * The launch trust card inside the app: it fits the terminal at small sizes and for a deep folder in a git repository
 * rooted above it (the title, folder and choices on screen), and a folder name with control characters draws no rows
 * of its own. The card at nine to twelve rows and typing on it: App.trust-card-window.test.tsx.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { cloneElement } from "react";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import stringWidth from "string-width";
import { ChatApp } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createMockTuiController } from "./mock-controller.js";
import { buildTrustCeremony } from "../directory-trust.js";
import type { TuiStatus } from "./types.js";

const tracked = createTrackedInkRenderer();
const scratch: string[] = [];
afterEach(() => {
  tracked.cleanup();
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/** The card's words in one line: frame edges, the marks of a wrapped path and the line breaks go. */
const flat = (frame: string | undefined): string =>
  (frame ?? "")
    .replace(/[│╭╮╰╯─▄▀]/gu, " ")
    .replace(/\s*\n\s*↳\s*/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
/** The card is drawn once its last choice is. */
const CARD = /Not now/u;
const TITLE = /trust the folder/iu;
const STATUS: TuiStatus = {
  model: "echo",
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

function launch(options: { columns: number; rows?: number; fullscreen?: boolean }) {
  const root = mkdtempSync(path.join(tmpdir(), "omega-trust-layout-"));
  scratch.push(root);
  const ws = path.join(root, "deep", "workspace-folder");
  const controller = {
    ...createMockTuiController({ schedule: () => {} }),
    applyDirectoryTrust: () => [] as readonly string[],
  };
  const ui = tracked.render(
    <ChatApp
      controller={controller}
      initialStatus={STATUS}
      columns={options.columns}
      {...(options.rows !== undefined ? { rows: options.rows } : {})}
      {...(options.fullscreen === true ? { fullscreen: true } : {})}
      trustCeremony={buildTrustCeremony({ workspaceRoot: ws, homeDir: "/home/dev" })}
      workspaceRoot={ws}
      env={{ OMEGA_HOME: path.join(root, "alt-omega-home") } as NodeJS.ProcessEnv}
    />,
  );
  return { ...ui, ws };
}

describe("the launch trust card at small sizes (full screen)", () => {
  for (const [columns, rows] of [
    [20, 10],
    [40, 15],
    [50, 15],
  ] as const) {
    it(`${columns}x${rows}: the title, folder and highlighted choice are on screen`, async () => {
      const { lastFrame } = launch({ columns, rows, fullscreen: true });
      // The choice is marked once the card could be read.
      await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/^ *❯ /mu));
      const lines = (lastFrame() ?? "").split("\n").filter((line) => line.trim().length > 0);
      expect(lines.length, lines.join("\n")).toBeLessThanOrEqual(rows);
      for (const line of lines) expect(stringWidth(line)).toBeLessThanOrEqual(columns);
      const text = lines.join("\n");
      expect(text).toMatch(TITLE);
      expect(text).toContain("workspace-folder");
      expect(text).toMatch(/^ *❯ /mu);
    });
  }
});

describe("the launch trust card at small sizes (scrollback, the default)", () => {
  for (const [columns, rows] of [
    [20, 10],
    [40, 15],
  ] as const) {
    it(`${columns}x${rows}: from the title down, the card and footer fit the screen`, async () => {
      const root = mkdtempSync(path.join(tmpdir(), "omega-trust-layout-sb-"));
      scratch.push(root);
      const ws = path.join(root, "deep", "workspace-folder");
      const controller = {
        ...createMockTuiController({ schedule: () => {} }),
        applyDirectoryTrust: () => [] as readonly string[],
      };
      const tree = (
        <ChatApp
          controller={controller}
          initialStatus={STATUS}
          columns={columns}
          rows={rows}
          trustCeremony={buildTrustCeremony({ workspaceRoot: ws, homeDir: "/home/dev" })}
          workspaceRoot={ws}
          env={{ OMEGA_HOME: path.join(root, "home") } as NodeJS.ProcessEnv}
        />
      );
      const view = tracked.render(tree);
      Object.defineProperties(view.stdout, {
        columns: { value: columns, configurable: true },
        rows: { value: rows, configurable: true },
      });
      view.rerender(cloneElement(tree));
      await vi.waitFor(() => expect(view.lastFrame() ?? "").toMatch(CARD));
      const lines = (view.lastFrame() ?? "").split("\n");
      const title = lines.findIndex((line) => TITLE.test(line));
      expect(title, lines.join("\n")).toBeGreaterThanOrEqual(0);
      const card = lines.slice(title).filter((line) => line.trim().length > 0);
      expect(card.length, card.join("\n")).toBeLessThanOrEqual(rows);
      expect(card.join("\n")).toContain("workspace-folder");
    });
  }
});

/** A deep folder inside a git repository whose root is above it, with an instruction file and a skill. */
function launchDeep(options: { columns: number; rows: number; leaf?: string }) {
  const root = mkdtempSync(path.join(tmpdir(), "omega-trust-layout-deep-"));
  scratch.push(root);
  const ws = path.join(
    root,
    "projects-with-a-long-name",
    "another-quite-long-segment",
    "nested-service-folder",
    options.leaf ?? "workspace-folder",
  );
  mkdirSync(path.join(ws, ".omega", "skills", "deploy-check"), { recursive: true });
  writeFileSync(path.join(ws, "AGENTS.md"), "# agents\n");
  writeFileSync(
    path.join(ws, ".omega", "skills", "deploy-check", "SKILL.md"),
    "---\nname: deploy-check\ndescription: d\n---\nbody\n",
  );
  const controller = {
    ...createMockTuiController({ schedule: () => {} }),
    applyDirectoryTrust: () => [] as readonly string[],
  };
  const ui = tracked.render(
    <ChatApp
      controller={controller}
      initialStatus={STATUS}
      columns={options.columns}
      rows={options.rows}
      fullscreen
      trustCeremony={buildTrustCeremony({ workspaceRoot: ws, gitRoot: root, homeDir: "/home/dev" })}
      workspaceRoot={ws}
      env={{ OMEGA_HOME: path.join(root, "home") } as NodeJS.ProcessEnv}
    />,
  );
  return { ...ui, ws };
}

const screenLines = (frame: string | undefined): string[] =>
  (frame ?? "").split("\n").filter((line) => line.trim().length > 0);

describe("the full trust card keeps to the screen (18 rows and up)", () => {
  for (const [columns, rows] of [
    [50, 18],
    [60, 20],
    [80, 22],
  ] as const) {
    it(`${columns}x${rows}, a deep folder in a git repository rooted above it: the title, folder, choices and keys are on screen`, async () => {
      const { lastFrame } = launchDeep({ columns, rows });
      // The keys row comes once the card could be read.
      await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/Enter/u));
      await sleep(100);
      const lines = screenLines(lastFrame());
      expect(lines.length, lines.join("\n")).toBeLessThanOrEqual(rows);
      for (const line of lines) expect(stringWidth(line)).toBeLessThanOrEqual(columns);
      const text = lines.join("\n");
      expect(text).toMatch(TITLE);
      expect(text).toContain("workspace-folder");
      expect(text).toMatch(/^[ ❯]*Yes *$/mu);
      expect(text).toMatch(/Enter/u);
    });
  }

  it("80x40: the card shows the whole folder", async () => {
    const { lastFrame } = launchDeep({ columns: 80, rows: 40 });
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(CARD));
    const lines = screenLines(lastFrame());
    expect(lines.length, lines.join("\n")).toBeLessThanOrEqual(40);
    expect(flat(lastFrame())).toContain(
      "projects-with-a-long-name/another-quite-long-segment/nested-service-folder/workspace-folder",
    );
  });
});

describe("a folder name with control characters cannot draw rows of its own", () => {
  const leaf = "x\nSelected: Run reduced\u001b[2J\u001b[1A";
  for (const [columns, rows] of [
    [60, 15],
    [100, 40],
  ] as const) {
    it(`${columns}x${rows}: the newline and escape sequence show as plain text on the folder row`, async () => {
      const { lastFrame } = launchDeep({ columns, rows, leaf });
      await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(CARD));
      await sleep(100);
      const frame = lastFrame() ?? "";
      expect(frame).not.toContain("\u001b[2J");
      expect(frame).not.toContain("\u001b[1A");
      const lines = screenLines(frame);
      expect(lines.length, lines.join("\n")).toBeLessThanOrEqual(rows);
      // The fake row's words stay on the folder row, after the `x`: no row of the screen starts with them.
      expect(
        lines.some((line) => /^[\s│]*Selected: Run reduced/u.test(line)),
        lines.join("\n"),
      ).toBe(false);
      expect(flat(frame)).toContain("x\\u000aSelected: Run reduced");
    });
  }
});
