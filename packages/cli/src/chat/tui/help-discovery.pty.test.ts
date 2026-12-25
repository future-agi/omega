import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Terminal } from "@xterm/headless";
import { afterAll, describe, expect, it } from "vitest";
import { CHAT_HELP_MAX_LINES } from "../help-text.js";
import { SLASH_MENU_FIRST } from "./slash-menu-words.js";

/**
 * TUI-B09 (X19; audit PWR-06 and FR-10): what a first session finds when it looks for a command.
 *
 * The real `omega chat`, from this source tree (tsx), in a real pseudo-terminal (scripts/tui-e2e/discovery_pty.py)
 * on a brand-new machine: fresh HOME, OMEGA_HOME and OMEGA_BRAIN_DIR, the offline echo model, no key, no network.
 * The output is replayed in a headless terminal of the same size to read the screen.
 *
 * Before this fix: ⌃P at 60x20 was 21 lines tall, so its search line had scrolled off the top, and it opened on a
 * Basics group of 54 starting with /actions, /activity, /ask and /blockers; searching "perm" ranked /bug, /color and
 * /effort. /now printed 93 lines of release and internal state at 80x24, /yolo a 12-line guidance block, and
 * /help all at 120x40 listed /stickers, /setup-bedrock and nine "(maintainers)" rows.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI_ROOT = path.resolve(here, "../../..");
const ENTRY = path.join(CLI_ROOT, "src", "index.ts");
const DRIVER = path.join(CLI_ROOT, "scripts", "tui-e2e", "discovery_pty.py");
const TSX_LOADER = createRequire(path.join(CLI_ROOT, "package.json")).resolve("tsx");

const roots: string[] = [];
afterAll(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A fresh machine: its own home, Omega home, brain and project folder, and nothing from this process's env. */
function freshMachine(): { readonly env: Record<string, string>; readonly work: string } {
  const root = mkdtempSync(path.join(tmpdir(), "omega-discovery-pty-"));
  roots.push(root);
  const dirs = { home: path.join(root, "home"), work: path.join(root, "work"), brain: path.join(root, "brain"), tmp: path.join(root, "tmp") };
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
  const env: Record<string, string> = {
    PATH: [path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter),
    HOME: dirs.home,
    OMEGA_HOME: path.join(dirs.home, ".omega"),
    OMEGA_BRAIN_DIR: dirs.brain,
    TMPDIR: `${dirs.tmp}/`,
    TERM: "xterm-256color",
    LANG: "en_US.UTF-8",
    TSX_TSCONFIG_PATH: path.join(CLI_ROOT, "tsconfig.json"),
    // Loopback only: no catalog refresh, no update check, no local model server, no license server.
    OMEGA_MODELS_DEV_REFRESH: "0",
    OMEGA_NO_UPDATE_CHECK: "1",
    OMEGA_OFFLINE: "1",
    OLLAMA_HOST: "127.0.0.1:9",
    FUTURE_AGI_LICENSE_URL: "http://127.0.0.1:9",
  };
  return { env, work: dirs.work };
}

type Step = readonly [string, ...(string | number)[]];

/** The composer is up: the trust and setup screens are answered by flags, so this is the first screen. */
const READY: readonly Step[] = [["wait", "type a task, or /help", 150], ["quiet", 1.5, 20]];

/** Type a slash command into the composer and run it (the menu that opens on "/" needs a beat to settle). */
function run(command: string, until: string): Step[] {
  return [["send", command], ["quiet", 0.8, 10], ["send", "\r"], ["wait", until, 40], ["quiet", 1.5, 20]];
}

interface Capture {
  readonly ok: boolean;
  readonly failedWait: string | null;
  readonly marks: readonly number[];
  readonly raw: Buffer;
}

function drive(cols: number, rows: number, steps: readonly Step[]): Capture {
  const { env, work } = freshMachine();
  const spec = {
    argv: [process.execPath, "--import", pathToFileURL(TSX_LOADER).href, ENTRY, "chat", "--backend", "echo", "--no-onboarding", "--trust-directory", "trusted"],
    cwd: work,
    env,
    cols,
    rows,
    steps: [...READY, ...steps],
  };
  const result = spawnSync("python3", ["-I", DRIVER, JSON.stringify(spec)], { encoding: "utf8", timeout: 280_000, maxBuffer: 64 * 1024 * 1024 });
  const parsed = JSON.parse(result.stdout) as { ok: boolean; failedWait: string | null; marks: number[]; raw: string };
  return { ok: parsed.ok, failedWait: parsed.failedWait, marks: parsed.marks, raw: Buffer.from(parsed.raw, "base64") };
}

/** The terminal after the first `upTo` bytes: every row it holds (scrollback first), and the rows on screen. */
async function screenAt(capture: Capture, cols: number, rows: number, upTo = capture.raw.length): Promise<{ history: string[]; viewport: string[] }> {
  const term = new Terminal({ cols, rows, scrollback: 5000, allowProposedApi: true });
  await new Promise<void>((resolve) => term.write(capture.raw.subarray(0, upTo), resolve));
  const buffer = term.buffer.active;
  const history: string[] = [];
  for (let i = 0; i < buffer.length; i += 1) history.push(buffer.getLine(i)?.translateToString(true) ?? "");
  const viewport = history.slice(buffer.baseY, buffer.baseY + rows);
  term.dispose();
  return { history, viewport };
}

/** The ⌃P palette box on screen: from the border above its search line to the border below it. */
function paletteBox(viewport: readonly string[]): string[] {
  const search = viewport.findIndex((line) => line.includes("⌘ "));
  expect(search, `no palette search line on screen:\n${viewport.join("\n")}`).toBeGreaterThan(0);
  let top = search;
  while (top > 0 && !viewport[top]!.startsWith("╭")) top -= 1;
  let bottom = search;
  while (bottom < viewport.length - 1 && !viewport[bottom]!.startsWith("╰")) bottom += 1;
  return viewport.slice(top, bottom + 1);
}

/** The command names of the palette's rows, in order. */
function paletteRows(box: readonly string[]): string[] {
  return box.map((line) => /^│ (?:▸ | {2})(\/[\w-]+)/u.exec(line)?.[1]).filter((name): name is string => name !== undefined);
}

describe("finding a command in the full-screen chat (real PTY, scripted offline model)", () => {
  it("⌃P at 60x20 fits the screen, opens on the everyday commands, reaches each of them with ↓, and ranks a name match first", async () => {
    // One press of ↓ a row, from the first everyday command to the last; the screen is read after every press.
    const down: Step[] = SLASH_MENU_FIRST.slice(1).flatMap((name): Step[] => [["send", "\x1b[B"], ["wait", `▸ ${name} `, 20], ["quiet", 0.4, 5], ["mark"]]);
    const capture = drive(60, 20, [
      ["send", "\x10"], ["wait", "esc close", 20], ["quiet", 1.5, 10], ["mark"],
      ...down,
      ["send", "perm"], ["wait", "⌘ perm", 20], ["quiet", 1.5, 10],
    ]);
    expect(capture.failedWait, (await screenAt(capture, 60, 20)).viewport.join("\n")).toBeNull();
    expect(capture.ok).toBe(true);

    const opened = await screenAt(capture, 60, 20, capture.marks[0]);
    const box = paletteBox(opened.viewport);
    // The whole palette is on screen with the status line under it: at most rows - 2 lines (it was 21).
    expect(box.length, box.join("\n")).toBeLessThanOrEqual(18);
    expect(box[1]).toContain("⌘ search commands");
    expect(box.join("\n")).toMatch(/\[All \d+\] {2}Chat {2}Code {2}Agents {2}Settings/u);
    const first = paletteRows(box);
    expect(first.length).toBeGreaterThanOrEqual(5);
    expect(first).toEqual(SLASH_MENU_FIRST.slice(0, first.length));
    for (const gone of ["/actions", "/activity", "/blockers", "/claude-api", "/connectors", "/disable"]) {
      expect(box.join("\n")).not.toContain(gone);
    }

    // After each ↓ the next everyday command is the selected row, with the rows window scrolled to it; the palette still fits.
    expect(capture.marks.length).toBe(SLASH_MENU_FIRST.length);
    for (const [index, name] of SLASH_MENU_FIRST.entries()) {
      const walked = paletteBox((await screenAt(capture, 60, 20, capture.marks[index])).viewport);
      expect(walked.length, walked.join("\n")).toBeLessThanOrEqual(18);
      const selected = walked.filter((line) => line.startsWith("│ ▸ "));
      expect(selected.map((line) => /^│ ▸ (\/[\w-]+) /u.exec(line)?.[1]), walked.join("\n")).toEqual([name]);
    }

    const searched = paletteBox((await screenAt(capture, 60, 20)).viewport);
    const names = paletteRows(searched);
    // The two commands with the word in their name come first. /bug still matches, by its description ("… control permissions,
    // …"), but only after them; /color is gone.
    expect(names.slice(0, 2), searched.join("\n")).toEqual(["/permissions", "/permission-profile"]);
    expect(names).not.toContain("/color");
  }, 300_000);

  it("/now at 80x24 prints three lines; /yolo prints one line naming the real way", async () => {
    const capture = drive(80, 24, [...run("/now", "running"), ...run("/yolo", "/yolo →")]);
    expect(capture.failedWait).toBeNull();
    const { history } = await screenAt(capture, 80, 24);
    const now = history.findIndex((line) => line.trim() === "/now");
    expect(now, history.join("\n")).toBeGreaterThan(-1);
    expect(history.slice(now + 1).map((line) => line.trim()).filter((line) => line.length > 0).slice(0, 3)).toEqual([
      "model    echo, the offline stand-in (no real model answers)",
      "next     /getstarted — connect a model, then type a task",
      "running  nothing",
    ]);
    const text = history.join("\n");
    expect(text).not.toMatch(/release|M-1\.R0|organism|lanes:/u);

    // One line of text, which the 80-column screen wraps once.
    const yolo = history.findIndex((line) => line.trim().startsWith("/yolo →"));
    expect(yolo, text).toBeGreaterThan(-1);
    expect(history.slice(yolo, yolo + 2).map((line) => line.trim()).join(" ")).toBe(
      "/yolo → /mode full-access lets Omega act without asking; or start it with omega chat --yolo"
    );
    expect(text).not.toContain("guidance-only");
    expect(text).not.toContain("boundary    :");
  }, 300_000);

  it("/help all at 120x40 names each command that works, once, and none that does nothing", async () => {
    const capture = drive(120, 40, run("/help all", "In-session:"));
    expect(capture.failedWait).toBeNull();
    const { history } = await screenAt(capture, 120, 40);
    const rows = history.map((line) => /^ {4,6}(\/[a-z][\w-]*) {2,}\S/u.exec(line)?.[1]).filter((name): name is string => name !== undefined);
    expect(rows.length, history.join("\n")).toBeGreaterThan(100);
    expect(new Set(rows).size).toBe(rows.length);
    expect(rows).toEqual(expect.arrayContaining(["/model", "/login", "/permissions", "/mode", "/exit"]));
    for (const gone of ["/stickers", "/setup-bedrock", "/yolo", "/tui", "/desktop", "/release", "/dogfood", "/retry-start"]) {
      expect(rows, gone).not.toContain(gone);
    }
    const text = history.join("\n");
    expect(text).not.toContain("(maintainers)");
    expect(text).not.toContain("Release proof:");
    expect(text).not.toContain("(aliases:");
  }, 300_000);

  it("omega chat --help has no operator reference or release path, and every option line fits in 100 columns", () => {
    const { env, work } = freshMachine();
    const result = spawnSync(process.execPath, ["--import", pathToFileURL(TSX_LOADER).href, ENTRY, "chat", "--help"], {
      cwd: work, env, encoding: "utf8", timeout: 120_000,
    });
    expect(result.status, result.stderr).toBe(0);
    const lines = result.stdout.trimEnd().split("\n");
    // Approved disclosures: the help copy and its unit cap, approved and composed together.
    // The approval records are kept outside this repository; this test keeps the output
    // inside what was approved: no line beyond the shared approved line budget, and none
    // of the operator-only lines that the assertions below refuse.
    // The cap is CHAT_HELP_MAX_LINES.
    expect(lines.length).toBeLessThanOrEqual(CHAT_HELP_MAX_LINES);
    expect(result.stdout).not.toContain("Operator reference");
    expect(result.stdout).not.toContain("Release v1 path");
    expect(lines.filter((line) => line.startsWith("  --") && line.length > 100)).toEqual([]);
  }, 150_000);
});
