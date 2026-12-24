/**
 * The launch trust card inside the app: it fits the terminal at small sizes (the title, folder, highlighted choice
 * and keys on screen), names the trust log under the Omega home in use, and the footer row stops offering Enter and
 * remember once typing has taken them off the card.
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
const flat = (frame: string | undefined): string =>
  (frame ?? "")
    .replace(/[│╭╮╰╯─]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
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
  const home = path.join(root, "alt-omega-home");
  const env = { OMEGA_HOME: home } as NodeJS.ProcessEnv;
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
      env={env}
    />,
  );
  return { ...ui, ws, home };
}

describe("the launch trust card at small sizes (full screen)", () => {
  for (const [columns, rows] of [
    [20, 10],
    [40, 15],
    [50, 15],
  ] as const) {
    it(`${columns}x${rows}: the title, folder, highlighted choice and keys are on screen`, async () => {
      const { lastFrame } = launch({ columns, rows, fullscreen: true });
      await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/run reduced/u));
      const lines = (lastFrame() ?? "").split("\n").filter((line) => line.trim().length > 0);
      expect(lines.length, lines.join("\n")).toBeLessThanOrEqual(rows);
      for (const line of lines) expect(stringWidth(line)).toBeLessThanOrEqual(columns);
      const text = lines.join("\n");
      expect(text).toMatch(/Directory trust/u);
      expect(text).toContain("workspace-folder");
      expect(text).toMatch(/Enter/u);
    });
  }

  it("20x10 after typing and a refused Enter: still on screen, with the draft line", async () => {
    const { lastFrame, stdin } = launch({ columns: 20, rows: 10, fullscreen: true });
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/run reduced/u));
    await sleep(50);
    stdin.write("x");
    await sleep(50);
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("you were typing"));
    const lines = (lastFrame() ?? "").split("\n").filter((line) => line.trim().length > 0);
    expect(lines.length, lines.join("\n")).toBeLessThanOrEqual(10);
    expect(lines.join("\n")).toMatch(/Directory trust/u);
  });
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
      await vi.waitFor(() => expect(view.lastFrame() ?? "").toMatch(/run reduced/u));
      const lines = (view.lastFrame() ?? "").split("\n");
      const title = lines.findIndex((line) => /Directory trust/u.test(line));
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
      await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/run reduced/u));
      await sleep(100);
      const lines = screenLines(lastFrame());
      expect(lines.length, lines.join("\n")).toBeLessThanOrEqual(rows);
      for (const line of lines) expect(stringWidth(line)).toBeLessThanOrEqual(columns);
      const text = lines.join("\n");
      expect(text).toMatch(/Directory trust|trust check/u);
      expect(text).toContain("workspace-folder");
      expect(text).toMatch(/Enter/u);
      expect(text).toMatch(/run reduced/u);
    });
  }

  it("80x40: the full bordered card shows the whole folder", async () => {
    const { lastFrame } = launchDeep({ columns: 80, rows: 40 });
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/run reduced/u));
    const lines = screenLines(lastFrame());
    expect(lines.length, lines.join("\n")).toBeLessThanOrEqual(40);
    const text = flat(lastFrame()).replace(/\s+/gu, "");
    expect(text).toContain("Newdirectory");
    expect(text).toContain(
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
      await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/run reduced/u));
      await sleep(100);
      const frame = lastFrame() ?? "";
      expect(frame).not.toContain("\u001b[2J");
      expect(frame).not.toContain("\u001b[1A");
      const lines = screenLines(frame);
      expect(lines.length, lines.join("\n")).toBeLessThanOrEqual(rows);
      // The fake row's words stay on the folder row, after the `x`: no row of the card starts with them.
      expect(
        lines.some((line) => /^[\s│]*Selected: Run reduced/u.test(line)),
        lines.join("\n"),
      ).toBe(false);
      expect(flat(frame)).toContain("x Selected: Run reduced");
    });
  }
});

describe("the launch trust card names the trust log in use", () => {
  it("under a relocated OMEGA_HOME the card names that folder, not ~/.omega", async () => {
    const { lastFrame } = launch({ columns: 200 });
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/trust check/iu));
    const text = flat(lastFrame()).replace(/\s+/gu, "");
    expect(text).toContain("alt-omega-home/directory-trust(out-of-repo)");
    expect(text).not.toContain("~/.omega/directory-trust");
  });
});

describe("the footer row under the card after typing", () => {
  it("drops Enter and space remember while typing holds them, and keeps remember off after the hand-back", async () => {
    const { lastFrame, stdin } = launch({ columns: 120 });
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/trust check/iu));
    const footer = (): string =>
      (lastFrame() ?? "")
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .at(-1) ?? "";
    expect(footer()).toContain("space remember");
    await sleep(50);
    stdin.write("x");
    await vi.waitFor(() => expect(footer()).toContain("hands the keys back"));
    expect(footer()).not.toMatch(/Enter|space remember/u);
    stdin.write("\u001b[A");
    await vi.waitFor(() => expect(footer()).toContain("Enter confirm"));
    expect(footer()).not.toContain("space remember");
  });
});

describe("the full trust card keeps to the screen in scrollback (the default)", () => {
  for (const [columns, rows] of [
    [50, 18],
    [80, 22],
  ] as const) {
    it(`${columns}x${rows}, a deep folder in a git repository rooted above it: from the title down, the card and footer fit`, async () => {
      const root = mkdtempSync(path.join(tmpdir(), "omega-trust-layout-deep-sb-"));
      scratch.push(root);
      const ws = path.join(
        root,
        "projects-with-a-long-name",
        "another-quite-long-segment",
        "nested-service-folder",
        "workspace-folder",
      );
      mkdirSync(ws, { recursive: true });
      writeFileSync(path.join(ws, "AGENTS.md"), "# agents\n");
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
          trustCeremony={buildTrustCeremony({
            workspaceRoot: ws,
            gitRoot: root,
            homeDir: "/home/dev",
          })}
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
      await vi.waitFor(() => expect(view.lastFrame() ?? "").toMatch(/run reduced/u));
      await sleep(100);
      const lines = (view.lastFrame() ?? "").split("\n");
      const title = lines.findIndex((line) => /Directory trust|trust check/u.test(line));
      expect(title, lines.join("\n")).toBeGreaterThanOrEqual(0);
      const card = lines.slice(title).filter((line) => line.trim().length > 0);
      expect(card.length, card.join("\n")).toBeLessThanOrEqual(rows);
      expect(card.join("\n")).toContain("workspace-folder");
      expect(card.join("\n")).toMatch(/Enter/u);
    });
  }
});
