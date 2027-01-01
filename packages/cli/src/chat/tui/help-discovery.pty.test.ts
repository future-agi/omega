import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
const READY: readonly Step[] = [["wait", "Ask anything", 150], ["quiet", 1.5, 20]];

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

/** `messageBox: "end"`: the terminal itself keeps the chat, so all of it can be read afterwards. The other form leaves the terminal with its screen. */
function drive(cols: number, rows: number, steps: readonly Step[], messageBox: "bottom" | "end" = "bottom"): Capture {
  const { env, work } = freshMachine();
  mkdirSync(env.OMEGA_HOME!, { recursive: true });
  writeFileSync(path.join(env.OMEGA_HOME!, "tui-preferences.json"), JSON.stringify({ messageBox }));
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

/** The list of ⌃P on the screen: from its title, where what is typed stands too, to the keys below the list. */
function paletteBox(viewport: readonly string[], title: string): string[] {
  const hint = viewport.findIndex((line) => /Enter chooses · .*Esc back/u.test(line));
  // Nothing says the background of this terminal, so the list stands in a frame with its title in the edge.
  const search = viewport.findIndex((line) => line.replace(/^[\s│]*/u, "").startsWith(title));
  expect(search, `no title on the screen:\n${viewport.join("\n")}`).toBeGreaterThanOrEqual(0);
  expect(hint, viewport.join("\n")).toBeGreaterThan(search);
  return viewport.slice(search, hint + 1);
}

/** The command names of the list, in order. */
function paletteRows(box: readonly string[]): string[] {
  return box.slice(1).map((line) => /^ *│?[❯ ]*(\/[\w-]+)/u.exec(line)?.[1]).filter((name): name is string => name !== undefined);
}

const OPEN = "Commands";

describe("finding a command in the full-screen chat (real PTY, scripted offline model)", () => {
  it("⌃P at 60x20 fits the screen, opens on the everyday commands, reaches each of them with ↓, and ranks a name match first", async () => {
    // One press of ↓ a row, from the first everyday command to the last; the screen is read after every press.
    const down: Step[] = SLASH_MENU_FIRST.slice(1).flatMap((name): Step[] => [["send", "\x1b[B"], ["wait", `❯ ${name} `, 20], ["quiet", 0.4, 5], ["mark"]]);
    const capture = drive(60, 20, [
      ["send", "\x10"], ["wait", "Esc back", 20], ["quiet", 1.5, 10], ["mark"],
      ...down,
      ["send", "perm"], ["wait", "Search: perm", 20], ["quiet", 1.5, 10], ["mark"],
    ]);
    expect(capture.failedWait, (await screenAt(capture, 60, 20)).viewport.join("\n")).toBeNull();
    expect(capture.ok).toBe(true);

    const opened = await screenAt(capture, 60, 20, capture.marks[0]);
    const box = paletteBox(opened.viewport, OPEN);
    // The whole palette is on screen with the status line under it: at most rows - 2 lines (it was 21).
    expect(box.length, box.join("\n")).toBeLessThanOrEqual(18);
    const first = paletteRows(box);
    expect(first.length).toBeGreaterThanOrEqual(5);
    expect(first).toEqual(SLASH_MENU_FIRST.slice(0, first.length));
    for (const gone of ["  actions ", "  activity ", "  blockers ", "  claude-api ", "  connectors ", "  disable "]) {
      expect(box.join("\n")).not.toContain(gone);
    }

    // After each ↓ the next everyday command is the selected row, with the rows window scrolled to it; the palette still fits.
    expect(capture.marks.length).toBe(SLASH_MENU_FIRST.length + 1);
    for (const [index, name] of SLASH_MENU_FIRST.entries()) {
      const walked = paletteBox((await screenAt(capture, 60, 20, capture.marks[index])).viewport, OPEN);
      expect(walked.length, walked.join("\n")).toBeLessThanOrEqual(18);
      const selected = walked.filter((line) => /^ *│?❯ /u.test(line));
      expect(paletteRows(["", ...selected]), walked.join("\n")).toEqual([name]);
    }

    const searched = paletteBox((await screenAt(capture, 60, 20, capture.marks.at(-1))).viewport, "Commands   Search: perm");
    const names = paletteRows(searched);
    // The two commands with the word in their name come first. /bug still matches, by its description ("… control permissions,
    // …"), but only after them; /color is gone.
    expect(names.slice(0, 2), searched.join("\n")).toEqual(["/permissions", "/permission-profile"]);
    expect(names).not.toContain("/color");
  }, 300_000);

  it("/now at 80x24 prints three lines; /yolo prints one line naming the real way", async () => {
    const capture = drive(80, 24, [...run("/now", "running"), ...run("/yolo", "/yolo →")], "end");
    expect(capture.failedWait).toBeNull();
    const { history } = await screenAt(capture, 80, 24);
    // Beside the first row of what Omega says stands its star.
    const withoutStar = (line: string): string => line.replace(/^ *✦ (?:Omega)? */u, "").trim();
    const now = history.findIndex((line) => /^ *❯ \/now *$/u.test(line)); // in the block of the person
    expect(now, history.join("\n")).toBeGreaterThan(-1);
    expect(history.slice(now + 1).map(withoutStar).filter((line) => line.length > 0 && !/^└─+┘$|^✦ Omega$/u.test(line)).slice(0, 3)).toEqual([
      "model    echo, the offline stand-in (no real model answers)",
      "next     /getstarted — connect a model, then type a task",
      "running  nothing",
    ]);
    const text = history.join("\n");
    expect(text).not.toMatch(/release|M-1\.R0|organism|lanes:/u);

    // One line of text, which the 80-column screen wraps once.
    const yolo = history.findIndex((line) => withoutStar(line).startsWith("/yolo →"));
    expect(yolo, text).toBeGreaterThan(-1);
    expect(history.slice(yolo, yolo + 2).map(withoutStar).join(" ")).toBe(
      "/yolo → /mode full-access lets Omega act without asking; or start it with omega chat --yolo"
    );
    expect(text).not.toContain("guidance-only");
    expect(text).not.toContain("boundary    :");
  }, 300_000);

  it("/help all at 120x40 names each command that works, once, and none that does nothing", async () => {
    const capture = drive(120, 40, run("/help all", "says how one is typed."), "end");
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
