/**
 * What the consent-question*.test.ts files share: the plugins they add, the real CLI in a real pseudo-terminal, and what a
 * reader saw on its screens. The files are several so that test workers can run them side by side.
 */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { Terminal } from "@xterm/headless";
import { afterAll, describe, expect, it } from "vitest";

const CLI_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DRIVER = path.join(CLI_ROOT, "scripts", "tui-e2e", "screen_pty.py");
const TSX_LOADER = createRequire(path.join(CLI_ROOT, "package.json")).resolve("tsx");

interface Server {
  readonly name: string;
  readonly args: readonly string[];
}
interface Case {
  readonly name: string;
  readonly servers: readonly Server[];
  /** Text printed above the commands. */
  readonly description?: string;
  /** Makes the question itself take several rows. */
  readonly id?: string;
  /** How many prompt commands the plugin adds. */
  readonly prompts?: number;
}

const servers = (count: number, args: (i: number) => readonly string[]): Server[] =>
  Array.from({ length: count }, (_, i) => ({ name: `s${i}`, args: args(i) }));
const TAB = String.fromCharCode(9);

export const CASES: readonly Case[] = [
  { name: "one short command", servers: servers(1, () => ["a.mjs"]) },
  { name: "nine short commands, two rows each", servers: servers(9, (i) => [`a${i}.mjs`]) },
  {
    name: "characters written as code points",
    servers: servers(2, () => ["\u6771\u4eac".repeat(40)]),
  },
  { name: "one long unbroken word", servers: servers(2, () => ["x".repeat(620)]) },
  {
    name: "tabs and spaces",
    servers: servers(3, () => [`${`a${TAB}`.repeat(60)}b${" ".repeat(100)}c`]),
  },
  { name: "a long question", servers: servers(7, () => ["a.mjs"]), id: `acme.${"n".repeat(58)}` },
  {
    name: "long text above the list",
    servers: servers(6, () => ["a.mjs"]),
    description: "word ".repeat(400),
  },
  { name: "prompt commands above the list", servers: servers(1, () => ["a.mjs"]), prompts: 14 },
  { name: "prompt commands and no program", servers: [], prompts: 17 },
];

/** Without white space and without the marks of continued rows: wrapping adds both. */
export const compact = (text: string): string => text.replace(/[\s\u21b3]+/gu, "");
/** The last words of the question a screen of text ends in, and of the question itself. */
const READ_ON = "stop, nothing is installed --";
const ANSWER = "[y/N]";

/** The rows of the visible screen. */
export function visible(terminal: Terminal): string[] {
  const { active } = terminal.buffer;
  return Array.from(
    { length: terminal.rows },
    (_, row) => active.getLine(active.baseY + row)?.translateToString(true) ?? "",
  );
}
export const write = (terminal: Terminal, data: string | Uint8Array): Promise<void> =>
  new Promise((done) => terminal.write(data, done));

/** What the screens showed one after the other, each up to the question under it. */
export function read(screens: readonly string[][]): string {
  let all = "",
    trail = "";
  for (const screen of screens) {
    let text = compact(screen.join(""));
    // The top of a screen can still hold the end of what stood on the one before it, the question asked there included.
    let kept = Math.min(trail.length, text.length);
    while (kept > 0 && !text.startsWith(trail.slice(-kept))) kept -= 1;
    text = text.slice(kept);
    trail += text;
    all += text.slice(
      0,
      Math.max(
        text.endsWith("--") ? text.lastIndexOf("--", text.length - 3) : text.lastIndexOf("Install"),
        0,
      ),
    );
  }
  return all;
}

const roots: string[] = [];
afterAll(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

type Step = readonly [string, ...(string | number)[]];
type Size = readonly [columns: number, rows: number];
/** Reads the preview to its end, one Enter for each screen, up to the question itself. A small window has a hundred screens. */
const READ: Step = ["read", READ_ON.slice(-20), ANSWER, 300];
/** The same after a change of the window's size. The old question is drawn once more then; only a new one turns this mode on. */
export const READ_AGAIN: readonly Step[] = [["wait", "\u001b[?2004h", 30], READ];
/** Room for all of the text, also with the lines it has where no sandbox works: the next Enter answers the question itself. */
export const TALL: Step = ["resize", 90, 200];

/** `omega plugins add` from this source tree in a pseudo-terminal; the screens of each `read` step, at that step's size. */
export async function drive(
  item: Case,
  first: Size,
  steps: readonly Step[],
): Promise<{ readonly screens: string[][][]; readonly raw: string; readonly installed: boolean }> {
  const root = mkdtempSync(path.join(tmpdir(), "omega-consent-pty-"));
  roots.push(root);
  const home = path.join(root, "home"),
    plugin = path.join(root, "plugin");
  mkdirSync(home);
  mkdirSync(plugin);
  writeFileSync(
    path.join(plugin, "omega.plugin.json"),
    JSON.stringify({
      manifest: "omega-plugin/v1",
      id: item.id ?? "acme.fmt",
      name: "Formatter",
      version: "1.0.0",
      description: item.description ?? "Formats code.",
      publisher: "Acme Works",
      homepage: "https://acme.example/fmt",
      contributes: {
        mcpServers: item.servers.map(({ name, args }) => ({ name, command: "node", args })),
        commands: Array.from({ length: item.prompts ?? 0 }, (_, i) => ({
          name: `p${i}`,
          summary: `does ${i}`,
          prompt: "Do it.",
        })),
      },
    }),
  );
  const spec = {
    argv: [
      // The shell prints how the command ended, once it has.
      ...["sh", "-c", '"$@"; echo "ended with $?"', "sh"],
      process.execPath,
      "--import",
      pathToFileURL(TSX_LOADER).href,
      path.join(CLI_ROOT, "src", "index.ts"),
      "plugins",
      "add",
      plugin,
    ],
    cwd: root,
    env: {
      PATH: [path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter),
      HOME: home,
      OMEGA_HOME: path.join(home, ".omega"),
      TERM: "xterm-256color",
      LANG: "en_US.UTF-8",
      TSX_TSCONFIG_PATH: path.join(CLI_ROOT, "tsconfig.json"),
      OMEGA_TELEMETRY: "0",
      DO_NOT_TRACK: "1",
      OMEGA_NO_UPDATE_CHECK: "1",
      OMEGA_OFFLINE: "1",
    },
    cols: first[0],
    rows: first[1],
    steps: [READ, ...steps],
  };
  const { stdout } = await promisify(execFile)("python3", ["-I", DRIVER, JSON.stringify(spec)], {
    timeout: 380_000,
    maxBuffer: 64 * 1024 * 1024,
  }).catch((error: { readonly stdout: string }) => error); // It ends with 1 when a wait failed, and says which.
  const parsed = JSON.parse(stdout) as {
    ok: boolean;
    failedWait: string | null;
    marks: number[];
    raw: string;
  };
  const raw = Buffer.from(parsed.raw, "base64");
  expect(parsed.failedWait, raw.toString("utf8").slice(-2000)).toBeNull();
  const terminal = new Terminal({
    cols: first[0] || 80,
    rows: first[1] || 24,
    allowProposedApi: true,
  });
  const screens: string[][][] = [];
  let at = 0,
    mark = 0;
  for (const step of spec.steps) {
    if (step[0] === "resize") terminal.resize(step[1] as number, step[2] as number);
    if (step[0] !== "wait" && step[0] !== "read") continue;
    const seen: string[][] = [];
    for (;;) {
      const end = parsed.marks[mark++];
      if (end === undefined)
        throw new Error(`The question did not come back: ${raw.toString("utf8").slice(-2000)}`);
      await write(terminal, raw.subarray(at, end));
      at = end;
      seen.push(visible(terminal));
      if (step[0] === "wait" || compact(seen.at(-1)!.join("")).endsWith(ANSWER)) break;
    }
    if (step[0] === "read") screens.push(seen);
  }
  terminal.dispose();
  return {
    screens,
    raw: raw.toString("utf8"),
    installed: existsSync(path.join(home, ".omega", "plugins.json")),
  };
}

const resizeTo = ([columns, rows]: Size): Step[] => [["resize", columns, rows], ...READ_AGAIN];
const sizeName = ([columns, rows]: Size): string => `${columns}x${rows}`;

/** The whole of each command and prompt command was on the screens, and the question is the last thing on them. */
function expectRead(screens: readonly string[][], item: Case, where: string): void {
  const all = read(screens);
  // Rows of the text as it was read before the window changed can still stand above.
  const shown = all.slice(Math.max(all.lastIndexOf("Formatter("), 0));
  for (const { name, args } of item.servers) {
    const command = args.map((arg) =>
      arg.replace(
        /[^\x20-\x7e]/gu,
        (c) => `<U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}>`,
      ),
    );
    expect(shown.replaceAll("'", ""), `${item.name} at ${where}`).toContain(
      compact(`${item.id ?? "acme.fmt"}.${name}:  node ${command.join(" ")}`),
    );
  }
  // Who made it stands under its name, on the screens the reader is taken through.
  expect(shown, `${item.name} at ${where}`).toContain(
    "(acme.fmt@1.0.0)".replace("acme.fmt", item.id ?? "acme.fmt"),
  );
  expect(shown, `${item.name} at ${where}`).toContain(
    "publisher:AcmeWorkshomepage:https://acme.example/fmt",
  );
  for (let i = 0; i < (item.prompts ?? 0); i += 1)
    expect(shown, `${item.name} at ${where}`).toContain(`:p${i}:does${i}`);
  expect(compact(screens.at(-1)!.join("")).endsWith(`@1.0.0?${ANSWER}`), where).toBe(true);
}

const SIZES: readonly Size[] = [
  [80, 24],
  [40, 24],
  [120, 24],
  [80, 10],
  [30, 8],
  [20, 6],
  [200, 60],
  [80, 24],
];

/** The cases are dealt out in turn to consent-question-sizes-1.test.ts and the files after it, so a new one is never left out. */
const READ_WHOLE_FILES = 3;

/** Every test starts the CLI and then mostly waits for it, so a few of them run at a time. */
export const inPseudoTerminal = (tests: () => void): void =>
  void describe.concurrent("omega plugins add in a pseudo-terminal", tests);

export const readWhole = (file: 0 | 1 | 2): void =>
  inPseudoTerminal(() => {
    it.each(CASES.filter((_, i) => i % READ_WHOLE_FILES === file))(
      "$name: read whole as asked, and again after every change of the window's size",
      async (item) => {
        const { screens } = await drive(item, SIZES[0]!, SIZES.slice(1).flatMap(resizeTo));
        expect(screens).toHaveLength(SIZES.length);
        for (const [i, seen] of screens.entries()) expectRead(seen, item, sizeName(SIZES[i]!));
      },
      400_000,
    );
  });
