import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { MEMORY_LIST_FLAG_TABLE, RUN_FLAG_TABLE } from "./strict-flag-tables.js";
import { parseStrictFlags, suggestFlag, type StrictFlagTable } from "./strict-flags.js";

const table: StrictFlagTable = { command: "omega demo", valueFlags: ["--policy", "--input"], booleanFlags: ["--json", "--durable"] };

describe("parseStrictFlags", () => {
  it("passes known flags through and splits --flag=value", () => {
    expect(parseStrictFlags(["--policy=release", "--input", "hi", "--json", "pos"], table)).toEqual({
      ok: true,
      args: ["--policy", "release", "--input", "hi", "--json", "pos"]
    });
  });

  it("keeps an `=` inside the value, and a value that starts with -- given after the =", () => {
    expect(parseStrictFlags(["--input=a=b", "--policy=--odd"], table)).toEqual({ ok: true, args: ["--input", "a=b", "--policy", "--odd"] });
  });

  it("never checks a value token that does not start with --, and stops checking after a bare --", () => {
    expect(parseStrictFlags(["--input", "-", "--policy", "-x", "--input=--not-a-flag", "--", "--anything"], table)).toEqual({
      ok: true,
      args: ["--input", "-", "--policy", "-x", "--input", "--not-a-flag", "--", "--anything"]
    });
  });

  // An explicit empty token used to pass as the value "", so each reader decided what an empty value meant (lead ruling 428 Q2).
  it('refuses an explicit empty token, `--flag ""`, exactly as `--flag=`, and still checks the token after it', () => {
    const refusal = (flag: string) => `omega demo: ${flag} needs a value.\nNothing was run. \`omega demo --help\` lists its options.\n`;
    const token = parseStrictFlags(["--input", ""], table);
    expect(token).toEqual({ ok: false, command: "omega demo", problems: [{ token: "--input", flag: "--input", kind: "missing-value" }], message: refusal("--input") });
    expect(parseStrictFlags(["--input="], table)).toEqual({ ...token, problems: [{ token: "--input=", flag: "--input", kind: "missing-value" }] });
    const next = parseStrictFlags(["--policy", "", "--polcy", "release"], table);
    expect(next.ok ? [] : next.problems.map((problem) => [problem.kind, problem.flag])).toEqual([["missing-value", "--policy"], ["unknown", "--polcy"]]);
  });

  it("reads a value given either way, as before: the controls for the empty value", () => {
    expect(parseStrictFlags(["--input", "hi"], table)).toEqual({ ok: true, args: ["--input", "hi"] });
    expect(parseStrictFlags(["--input=hi"], table)).toEqual({ ok: true, args: ["--input", "hi"] });
    expect(parseStrictFlags(["--policy=dev"], table)).toEqual({ ok: true, args: ["--policy", "dev"] });
    expect(parseStrictFlags(["--policy=--odd"], table)).toEqual({ ok: true, args: ["--policy", "--odd"] });
  });

  // Given last, a value flag used to pass as a bare flag, so its reader saw none and fell back to its default:
  // `omega release create --spec S --policy` recorded under `development` (PORT-4CD-FOLD3 verify MEDIUM-1).
  it.each([
    ["given last", ["--input", "hi", "--policy"], "--policy"],
    ["followed by another flag", ["--policy", "--json"], "--policy"],
    ["followed by a flag it does not know", ["--policy", "--not-a-flag"], "--policy"],
    ["followed by the bare --", ["--policy", "--", "release"], "--policy"],
    ["written --flag= with nothing after the =", ["--policy=", "--json"], "--policy="],
    ['given an empty token, --flag ""', ["--policy", "", "--json"], "--policy"]
  ] as const)("refuses a value flag %s, never consuming the next flag as its value", (_case, args, token) => {
    const parsed = parseStrictFlags(args, table);
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.problems[0]).toEqual({ token, flag: "--policy", kind: "missing-value" });
    const unknown = (args as readonly string[]).includes("--not-a-flag") ? ["omega demo: unknown flag --not-a-flag."] : [];
    expect(parsed.problems).toHaveLength(1 + unknown.length); // the next flag is checked as a flag, never taken as the value
    expect(parsed.message).toBe(["omega demo: --policy needs a value.", ...unknown, "Nothing was run. `omega demo --help` lists its options.", ""].join("\n"));
  });

  it("refuses an unknown flag with the nearest known one", () => {
    const parsed = parseStrictFlags(["--polcy", "release"], table);
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.problems).toEqual([{ token: "--polcy", flag: "--polcy", kind: "unknown", suggestion: "--policy" }]);
    expect(parsed.message).toContain("omega demo: unknown flag --polcy (did you mean --policy?).");
  });

  it("refuses an unknown flag with no near match without a suggestion, and a value on a switch", () => {
    const parsed = parseStrictFlags(["--zzzzzzzzzz", "--json=yes"], table);
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.problems.map((problem) => [problem.kind, problem.suggestion])).toEqual([["unknown", undefined], ["value-on-switch", undefined]]);
    expect(parsed.message).toContain("--json takes no value");
  });

  it("suggests within two edits for a short flag and three for a long one", () => {
    expect(suggestFlag("--durabel", ["--durable"])).toBe("--durable");
    expect(suggestFlag("--workspace", ["--workspace-id"])).toBe("--workspace-id");
    expect(suggestFlag("--xyz", ["--durable"])).toBeUndefined();
  });
});

/**
 * The literal flags `readers` are handed in `source` (from `start` up to `end` when given), and, when
 * `readers` includes `hasFlag`, those tested with `args.includes` or `args.indexOf`.
 */
function flagsRead(source: string, readers: readonly string[], start?: string, end?: string): Set<string> {
  const from = start === undefined ? 0 : source.indexOf(start);
  const to = end === undefined ? source.length : source.indexOf(end, from + 1);
  expect(from, start).toBeGreaterThanOrEqual(0);
  const text = source.slice(from, to < 0 ? source.length : to);
  const pattern = new RegExp(`\\b(?:${readers.join("|")})\\(\\s*[A-Za-z_.]+\\s*,\\s*"(--[A-Za-z0-9-]+)"`, "gu");
  const includes = /\b[A-Za-z_]*[Aa]rgs\.(?:includes|indexOf)\(\s*"(--[A-Za-z0-9-]+)"/gu;
  return new Set([...text.matchAll(pattern), ...(readers.includes("hasFlag") ? text.matchAll(includes) : [])].map((match) => match[1]!));
}

const read = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8");
const known = (t: StrictFlagTable) => new Set([...t.valueFlags, ...t.booleanFlags]);
const missing = (readFlags: Set<string>, t: StrictFlagTable) => [...readFlags].filter((flag) => !known(t).has(flag));

// `omega release` has one generated table per subcommand; release-subcommand-flags.test.ts checks it.
describe("the tables list every flag their command reads", () => {
  it("omega run: runSpec and the helpers it hands its arguments to", () => {
    const cliMain = read("./cli-main.ts");
    const readers = ["valueAfter", "valuesAfter", "hasFlag", "optionalInt"];
    const runFlags = new Set([
      ...flagsRead(cliMain, readers, "async function runSpec(", "\nasync function "),
      ...flagsRead(cliMain, readers, "async function contractPolicyFromArgs(", "\nasync function "),
      ...flagsRead(cliMain, readers, "async function projectRuntimeCapabilities(", "\nfunction "),
      ...flagsRead(read("./backend-provider.ts"), readers),
      ...flagsRead(read("./run-mcp.ts"), readers),
      ...flagsRead(read("./run-context-repair-policies.ts"), readers),
      ...flagsRead(read("./chat/backend-resolution.ts"), readers, "export async function resolveChatBackend(", "\n}\n")
    ]);
    expect(runFlags.size).toBeGreaterThan(15);
    expect(missing(runFlags, RUN_FLAG_TABLE)).toEqual([]);
  });

  // Every "--flag" literal (or flag constant) in memoryList and every function it reaches, however it is
  // read: a flag compared by hand (`arg === "--tenancy"`) must be in the table too, or it is refused.
  it("omega memory list: every flag memoryList and the functions it reaches name", async () => {
    const generator = new URL("../scripts/release-flag-inventory.mjs", import.meta.url).href;
    const { flagLiteralsReachedFrom } = (await import(generator)) as { flagLiteralsReachedFrom: (file: string, roots: string[]) => string[] };
    const listFlags = new Set(flagLiteralsReachedFrom(fileURLToPath(new URL("./memory-command.ts", import.meta.url)), ["memoryList"]));
    expect(listFlags.size).toBeGreaterThanOrEqual(14);
    expect(missing(listFlags, MEMORY_LIST_FLAG_TABLE)).toEqual([]);
  });
});
