/** What a command printed reaches the model as it was. Only what repeats exactly is left out, only of a long output, and a mark says so. */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createBaselineBashTools } from "./baseline-bash-tools.js";
import {
  COMMAND_OUTPUT_DEFAULT_CHARS,
  type SpilledCommandOutput,
  spillCommandOutput,
} from "./command-output-spill.js";
import { LocalSandbox } from "./sandbox.js";

let root = "";
let sandbox: LocalSandbox;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-as-it-was-"));
  sandbox = new LocalSandbox(root);
});
afterEach(async () => {
  await sandbox.dispose();
  rmSync(root, { recursive: true, force: true });
});

/** As the chat asks for it. */
const spill = (
  output: string,
  budget = COMMAND_OUTPUT_DEFAULT_CHARS,
): Promise<SpilledCommandOutput> =>
  spillCommandOutput(sandbox, output, {
    tool: "shell",
    stream: "stdout",
    budget,
    readToolName: "file_read",
    readLimitBytes: 1_000_000,
    salienceCompression: true,
  });
const rows = (count: number, row: (at: number) => string): string =>
  `${Array.from({ length: count }, (_, at) => row(at)).join("\n")}\n`;

const SALES = `date,amount\n${rows(60, (day) => `2026-11-${String((day % 30) + 1).padStart(2, "0")},${100 + ((day * 37) % 90)}`)}`;
const HOSTS = rows(40, (at) => `web-${at + 1} load ${at === 23 ? "9.99" : "0.42"} up 12 days`);
const COMMITS = rows(
  80,
  (at) => `${(0xabc0000 + at * 7919).toString(16)} Fix the date in report ${at + 1}`,
);
const BUILD = rows(
  2_000,
  (at) => `Compiling crate_${at} v0.${at % 7}.${at % 13} (${at % 97}.${at % 10}s)`,
);

describe("an output that fits is shown as it was", () => {
  it.each([
    ["a table of 60 days", SALES],
    ["40 machines, one of them busy", HOSTS],
    ["80 commits", COMMITS],
    ["58 lines that are the same", "waiting\n".repeat(58)],
    ["progress that writes over itself", "10%\r50%\r100%\ndone\n"],
    ["lines that end as on Windows", "a,1\r\nb,2\r\n".repeat(20)],
    ["a file with old line ends", rows(60, (at) => `row ${at}`).replaceAll("\n", "\r")],
  ])("%s", async (_name, output) => {
    expect(await spill(output)).toEqual({ text: output });
  });

  it("through the shell tool too, so the sum of the file can be told", async () => {
    writeFileSync(path.join(root, "sales.csv"), SALES);
    const shell = createBaselineBashTools({ salienceCompression: true }).find(
      ({ name }) => name === "shell",
    );
    const result = (await shell?.execute({ command: "cat sales.csv" }, {
      sandbox,
    } as never)) as { readonly stdout: string };
    expect(result.stdout).toBe(SALES);
  });
});

describe("a longer output", () => {
  it("keeps lines that differ in a number, and names the lines that are left out and the file", async () => {
    const { text, savedTo } = await spill(BUILD);
    expect(text).toMatch(
      /^\[Output too long to show whole: \d+ chars omitted \(lines \d+-\d+ of 2000\)/u,
    );
    expect(text).toContain(savedTo ?? "no file");
    expect(readFileSync(path.join(root, savedTo ?? ""), "utf8")).toBe(BUILD);
    const [, from, to] = /lines (\d+)-(\d+) of/u.exec(text) ?? [];
    const all = BUILD.split("\n");
    for (const [at, line] of all.entries())
      if (at + 1 < Number(from) || at + 1 > Number(to)) expect(text).toContain(line);
    expect(text).not.toMatch(/similar|collapsed/u);
    expect(text.length).toBeLessThan(COMMAND_OUTPUT_DEFAULT_CHARS + 1_000);
  });

  it("joins only what is exactly the same, and says how much, where, and where the whole is", async () => {
    const output = `start\n${"still waiting for the server\n".repeat(900)}port 8080 is open\nport 8081 is open\n`;
    const { text, savedTo } = await spill(output);
    expect(text).toBe(
      `[Output too long to show whole: what repeats exactly is left out where a mark says so. Full output saved to ${savedTo}.]\n` +
        "start\nstill waiting for the server\n[… the line above 899 times more, lines 3-901 …]\nport 8080 is open\nport 8081 is open\n",
    );
    expect(readFileSync(path.join(root, savedTo ?? ""), "utf8")).toBe(output);
  });

  it("shows the last state of a line that a program wrote over, and says that there were others", async () => {
    const output = `${rows(1_500, (at) => `${at / 15}% of file.iso`)
      .trimEnd()
      .replaceAll("\n", "\r")}\nsaved\n`;
    const { text, savedTo } = await spill(output);
    expect(text).toContain(
      "99.93333333333334% of file.iso\n[… 1499 earlier states of line 1, written over with a carriage return, left out …]\nsaved\n",
    );
    expect(text).toContain(`Full output saved to ${savedTo}.`);
  });

  it("shows the head and the tail of a long file with old line ends, which is no progress", async () => {
    const { text } = await spill(rows(3_000, (at) => `row ${at}`).replaceAll("\n", "\r"));
    expect(text).toContain("row 0\rrow 1\r");
    expect(text).toContain("\rrow 2999\r");
    expect(text).toContain("chars omitted (line 1 of 1)");
    expect(text).not.toContain("written over");
  });

  it("does not fill the context: many lines that are the same and many that differ", async () => {
    const mixed = rows(20_000, (at) => (at % 9 < 6 ? "ok" : `test ${at} passed`));
    const { text } = await spill(mixed);
    expect(text.length).toBeLessThan(COMMAND_OUTPUT_DEFAULT_CHARS + 1_000);
    expect(text).toContain("chars omitted (lines ");
  });
});
