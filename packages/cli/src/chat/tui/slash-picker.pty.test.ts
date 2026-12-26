import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Terminal } from "@xterm/headless";
import { afterAll, describe, expect, it } from "vitest";

/**
 * The slash-command picker in the real `omega chat`, from this source tree (tsx), in a real pseudo-terminal
 * (scripts/tui-e2e/discovery_pty.py) on a brand-new machine: fresh HOME, OMEGA_HOME and OMEGA_BRAIN_DIR, the
 * offline echo model, no key, no network. The output is replayed in a headless terminal of the same size.
 *
 * What a person does when they know what they want: type fast, Tab, Enter, without waiting for the screen.
 * Every key sequence here is sent with NO pause between the keys — as one write, or one write per key —
 * and the command the keys name must run. Then the menu's height is read after each keystroke: the
 * composer must sit on the same terminal row the whole time.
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

function freshMachine(): { readonly env: Record<string, string>; readonly work: string } {
  const root = mkdtempSync(path.join(tmpdir(), "omega-slash-picker-pty-"));
  roots.push(root);
  const dirs = {
    home: path.join(root, "home"),
    work: path.join(root, "work"),
    brain: path.join(root, "brain"),
    tmp: path.join(root, "tmp"),
  };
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
const READY: readonly Step[] = [
  ["wait", "What should we do?", 150],
  ["quiet", 1.5, 20],
];

interface Capture {
  readonly ok: boolean;
  readonly failedWait: string | null;
  readonly marks: readonly number[];
  readonly raw: Buffer;
}

function drive(cols: number, rows: number, steps: readonly Step[]): Capture {
  const { env, work } = freshMachine();
  const spec = {
    argv: [
      process.execPath,
      "--import",
      pathToFileURL(TSX_LOADER).href,
      ENTRY,
      "chat",
      "--backend",
      "echo",
      "--no-onboarding",
      "--trust-directory",
      "trusted",
    ],
    cwd: work,
    env,
    cols,
    rows,
    steps: [...READY, ...steps],
  };
  const result = spawnSync("python3", ["-I", DRIVER, JSON.stringify(spec)], {
    encoding: "utf8",
    timeout: 280_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  const parsed = JSON.parse(result.stdout) as {
    ok: boolean;
    failedWait: string | null;
    marks: number[];
    raw: string;
  };
  return {
    ok: parsed.ok,
    failedWait: parsed.failedWait,
    marks: parsed.marks,
    raw: Buffer.from(parsed.raw, "base64"),
  };
}

/** The terminal after the first `upTo` bytes: every row it holds (scrollback first), and the rows on screen. */
async function screenAt(
  capture: Capture,
  cols: number,
  rows: number,
  upTo = capture.raw.length,
): Promise<{ history: string[]; viewport: string[] }> {
  const term = new Terminal({ cols, rows, scrollback: 5000, allowProposedApi: true });
  await new Promise<void>((resolve) => term.write(capture.raw.subarray(0, upTo), resolve));
  const buffer = term.buffer.active;
  const history: string[] = [];
  for (let i = 0; i < buffer.length; i += 1)
    history.push(buffer.getLine(i)?.translateToString(true) ?? "");
  const viewport = history.slice(buffer.baseY, buffer.baseY + rows);
  term.dispose();
  return { history, viewport };
}

/** One write per key, back to back with no pause between them. */
const keys = (...pressed: readonly string[]): Step[] => pressed.map((key): Step => ["send", key]);

describe("slash picker in a real terminal (real PTY, scripted offline model)", () => {
  it("keys typed faster than the screen repaints still run the command they name", async () => {
    const capture = drive(80, 24, [
      // One write: `/mot`, Tab completes /motion, `red` narrows its value list to `reduced`, Enter runs it.
      ["send", "/mot\tred\r"],
      ["wait", "motion → reduced", 40],
      ["quiet", 1.0, 10],
      // One write per key, no pause: the same through Tab, ending on `off`.
      ...keys("/", "m", "o", "t", "\t", "o", "f", "f", "\r"),
      ["wait", "motion → off", 40],
      ["quiet", 1.0, 10],
      // A letter match: `/mdl` is /model by its letters, and Enter runs it (the model picker opens).
      ...keys("/", "m", "d", "l", "\r"),
      ["wait", "Choose a model", 40],
      ["quiet", 1.0, 10],
    ]);
    const screen = await screenAt(capture, 80, 24);
    expect(capture.failedWait, screen.viewport.join("\n")).toBeNull();
    expect(capture.ok).toBe(true);
    const text = screen.history.join("\n");
    // Each command ran exactly as named: no stray Tab in the line, no half-typed token sent as a command.
    expect(text).toContain("motion → reduced");
    expect(text).toContain("motion → off");
    expect(text).not.toMatch(/There is no \/mot/u);
    expect(text).not.toMatch(/Unknown command|isn't a command/u);
  }, 300_000);

  it("the composer stays on the same row while the list narrows, turns into a value list, and hits a typo", async () => {
    const settle: Step = ["quiet", 0.8, 10];
    const capture = drive(80, 24, [
      ["send", "/"],
      settle,
      ["mark"],
      ["send", "m"],
      settle,
      ["mark"],
      ["send", "o"],
      settle,
      ["mark"],
      ["send", "t"],
      settle,
      ["mark"],
      ["send", "z"],
      settle,
      ["mark"], // `/motz` — no such command
      ["send", "\x7f"],
      settle,
      ["mark"], // back to `/mot`
      ["send", "ion "],
      settle,
      ["mark"], // `/motion ` — its value list
    ]);
    expect(capture.failedWait).toBeNull();
    const rows: number[] = [];
    for (const mark of capture.marks) {
      const { viewport } = await screenAt(capture, 80, 24, mark);
      // The line that is typed into: the list above it is as high as it has lines, and the box never moves.
      const prompt =
        viewport
          .map((line, index) => (/^❯ /u.test(line) ? index : -1))
          .filter((index) => index >= 0)
          .pop() ?? -1;
      expect(prompt, viewport.join("\n")).toBeGreaterThan(0);
      rows.push(prompt);
      for (const line of viewport) expect([...line].length).toBeLessThanOrEqual(80);
    }
    expect(new Set(rows).size, `composer rows per keystroke: ${rows.join(",")}`).toBe(1);
  }, 300_000);
});
