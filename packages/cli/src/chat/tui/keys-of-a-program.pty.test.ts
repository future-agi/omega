/** `!vim a.txt` in the real `omega chat` in a real terminal: the program gets every key until it ends, and then the chat stands there again. */
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Terminal } from "@xterm/headless";
import { afterEach, expect, it } from "vitest";

const CLI_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const DRIVER = path.join(CLI_ROOT, "scripts", "tui-e2e", "screen_pty.py");
const TSX = pathToFileURL(createRequire(path.join(CLI_ROOT, "package.json")).resolve("tsx")).href;
const [COLS, ROWS] = [100, 40];
type Step = readonly [string, ...(string | number)[]];

let root: string | undefined;
afterEach(() => {
  if (root !== undefined) rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  root = undefined;
});

/** The screens at the `mark` steps, and the folder. */
async function play(steps: readonly Step[]) {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-keys-pty-")));
  const [home, work, tmp] = ["home", "work", "tmp"].map((name) => path.join(root!, name)) as [
    string,
    string,
    string,
  ];
  for (const folder of [home, work, tmp]) mkdirSync(folder);
  writeFileSync(path.join(work, "a.txt"), "one\n");
  const spec = {
    argv: [
      process.execPath,
      "--import",
      TSX,
      path.join(CLI_ROOT, "src", "index.ts"),
      "chat",
      "--backend",
      "echo",
      "--trust-directory",
      "trusted",
    ],
    cwd: work,
    env: {
      PATH: [path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter),
      HOME: home,
      OMEGA_HOME: path.join(home, ".omega"),
      TMPDIR: `${tmp}/`,
      TERM: "xterm-256color",
      LANG: "en_US.UTF-8",
      TSX_TSCONFIG_PATH: path.join(CLI_ROOT, "tsconfig.json"),
      OMEGA_NO_UPDATE_CHECK: "1",
      OMEGA_MODELS_DEV_REFRESH: "0",
      OMEGA_TELEMETRY: "0",
      DO_NOT_TRACK: "1",
    },
    cols: COLS,
    rows: ROWS,
    steps: [["wait", "Ask anything", 120], ["quiet", 1, 20], ["sleep", 1], ...steps],
  };
  const child = spawn("python3", ["-I", DRIVER, JSON.stringify(spec)], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  let printed = "";
  child.stdout.on("data", (part) => (printed += String(part)));
  await new Promise((done) => child.on("close", done));
  const { marks, raw, failedWait } = JSON.parse(printed) as {
    marks: number[];
    raw: string;
    failedWait: string | null;
  };
  const bytes = Buffer.from(raw, "base64");
  const terminal = new Terminal({ cols: COLS, rows: ROWS, allowProposedApi: true });
  let at = 0;
  const readTo = async (end: number): Promise<string> => {
    await new Promise<void>((done) =>
      terminal.write(new Uint8Array(bytes.subarray(at, end)), done),
    );
    at = end;
    const { active } = terminal.buffer;
    return Array.from(
      { length: ROWS },
      (_, row) =>
        active
          .getLine(active.baseY + row)
          ?.translateToString(true)
          .trimEnd() ?? "",
    ).join("\n");
  };
  const kinds = spec.steps.filter(([kind]) => kind === "wait" || kind === "mark");
  const screens: string[] = [];
  for (const [index, mark] of marks.entries())
    if (kinds[index]?.[0] === "mark") screens.push(await readTo(mark));
  if (failedWait !== null)
    expect.fail(`"${failedWait}" never came:\n${await readTo(bytes.length)}`);
  terminal.dispose();
  return { screens, work };
}
const typed = (text: string): readonly Step[] => [
  ["send", text],
  ["sleep", 1],
  ["send", "\\r"],
];

it.skipIf(process.platform === "win32" || !existsSync("/usr/bin/vim"))(
  "an editor gets every key, and the chat stands there again when it has ended",
  async () => {
    const { screens, work } = await play([
      ...typed("!vim -u NONE a.txt"),
      ["wait", "a.txt", 30],
      ["quiet", 1, 10],
      ["mark"],
      ["send", "iTWO and more words of a person "],
      ["sleep", 0.5],
      ["send", "\\x1b"],
      ["sleep", 0.5],
      ["send", ":wq\\r"],
      ["wait", "exit 0", 30],
      ["quiet", 1, 10],
      ["mark"],
      ...typed("!expr 1230 + 4"),
      ["wait", "1234", 30],
      ["quiet", 1, 10],
      ["mark"],
    ]);
    // The editor alone stands on the screen: nothing of the chat.
    expect(screens[0]).toMatch(/^one\n~\n~/u);
    expect(readFileSync(path.join(work, "a.txt"), "utf8")).toBe(
      "TWO and more words of a person one\n",
    );
    expect(screens[1]).toContain("exit 0");
    expect(screens[1]).not.toMatch(/^~$/mu);
    expect(screens[1]).not.toContain("words of a person");
    expect(screens[2]).toContain("1234");
  },
  240_000,
);

it.skipIf(process.platform === "win32")(
  "Ctrl-C ends a program that waits for an answer, and not the chat",
  async () => {
    const { screens } = await play([
      // The question of the program, not the line as it was typed.
      ...typed("!read -p your_name\\x5c? x"),
      ["wait", "your_name?", 30],
      ["sleep", 1],
      ["send", "\\x03"],
      ["quiet", 2, 15],
      ["mark"],
      ...typed("!expr 1230 + 4"),
      ["wait", "1234", 30],
      ["quiet", 1, 10],
      ["mark"],
    ]);
    expect(screens[0]).toMatch(/stopped|cancelled/u);
    expect(screens[0]).toContain("Ask anything");
    expect(screens[1]).toContain("1234");
  },
  240_000,
);
