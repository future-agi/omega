import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { memoryCommand } from "./memory-command.js";
import { releaseCommand } from "./release-command.js";
import { RELEASE_SUBCOMMAND_FLAGS } from "./release-flag-table.js";
import { releaseSubcommandFlagTable } from "./release-subcommand-flags.js";
import { strictRunArgs } from "./run-spec-file.js";
import { MEMORY_LIST_FLAG_TABLE, RUN_FLAG_TABLE } from "./strict-flag-tables.js";
import { parseStrictFlags, STRICT_FLAG_EXIT_CODE, type StrictFlagTable } from "./strict-flags.js";

/**
 * Every flag that takes a value, in every table the shared strict parser checks, given no value: last, followed by
 * another flag, followed by the bare `--`, as `--flag=`, or as an explicit empty token, `--flag ""`. Each is refused
 * through the command's own entry with `<command>: <flag> needs a value.` and exit 2, and the same flag given a value
 * passes. Before, a value flag given last passed as a bare flag (its reader saw no value and used its default:
 * `omega release create --spec S --policy` recorded under `development`), and one followed by a flag took that flag as
 * its value (PORT-4CD-FOLD3 verify MEDIUM-1). An explicit empty token passed as the value "" (lead ruling 428 Q2).
 */

type Writer = { write(chunk: string): unknown };

/** One command that checks its flags with the shared parser, called as the bin calls it. */
interface StrictCaller {
  readonly table: StrictFlagTable;
  readonly call: (args: string[], stdout: Writer) => Promise<number>;
}

const stdin = (async function* () {})();

/** `omega run`: `runSpec` (cli-main.ts) returns as soon as `strictRunArgs` refuses, with the exit code it set. */
async function runRefusal(args: string[]): Promise<number> {
  const before = process.exitCode;
  process.exitCode = undefined;
  try {
    return strictRunArgs(args) === undefined ? Number(process.exitCode) : 0;
  } finally {
    process.exitCode = before;
  }
}

const releaseCallers: StrictCaller[] = Object.keys(RELEASE_SUBCOMMAND_FLAGS).map((name) => ({
  table: releaseSubcommandFlagTable(name)!,
  call: (args, stdout) => releaseCommand([name, ...args], { stdout, stdin })
}));

const callers: StrictCaller[] = [
  { table: RUN_FLAG_TABLE, call: (args) => runRefusal(args) },
  { table: MEMORY_LIST_FLAG_TABLE, call: (args, stdout) => memoryCommand(["list", ...args], { stdout, stdin }) },
  ...releaseCallers
];

/** The exact refusal for one value flag given no value, and nothing else wrong. */
const refusal = (command: string, flag: string) => `${command}: ${flag} needs a value.\nNothing was run. \`${command} --help\` lists its options.\n`;

/** Another flag of the same table, with its value when it takes one: never `--json`, which moves the refusal to stdout. */
function anotherFlag(table: StrictFlagTable, flag: string): string[] {
  const other = table.booleanFlags.find((candidate) => candidate !== "--json");
  if (other !== undefined) return [other];
  const value = table.valueFlags.find((candidate) => candidate !== flag);
  return value === undefined ? [] : [value, "x"];
}

async function captured(call: (stdout: Writer) => Promise<number>): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const err = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => ((stderr += String(chunk)), true));
  const out = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => ((stdout += String(chunk)), true));
  try {
    const code = await call({ write: (chunk: string) => void (stdout += chunk) });
    return { code, stdout, stderr };
  } finally {
    err.mockRestore();
    out.mockRestore();
  }
}

describe("a flag that takes a value, given none, exits 2 in every strict table (PORT-4CD-FOLD3 verify MEDIUM-1)", { timeout: 60_000 }, () => {
  // A refused command writes nothing; should one run instead, its default stores land in a scratch folder.
  let cwd: string;
  let scratch: string;
  beforeAll(() => {
    cwd = process.cwd();
    scratch = mkdtempSync(path.join(tmpdir(), "omega-strict-missing-value-"));
    process.chdir(scratch);
  });
  afterAll(() => {
    process.chdir(cwd);
    expect(readdirSync(scratch)).toEqual([]);
    rmSync(scratch, { recursive: true, force: true });
  });

  it("covers omega run, omega memory list and every omega release subcommand: all the tables the shared parser checks", () => {
    expect(callers.map((caller) => caller.table.command)).toEqual([
      "omega run",
      "omega memory list",
      ...Object.keys(RELEASE_SUBCOMMAND_FLAGS).map((name) => `omega release ${name}`)
    ]);
    expect(RUN_FLAG_TABLE.valueFlags.length).toBeGreaterThanOrEqual(15);
    expect(releaseCallers.reduce((sum, caller) => sum + caller.table.valueFlags.length, 0)).toBeGreaterThanOrEqual(400);
  });

  it.each(callers.map((caller) => [caller.table.command, caller] as const))("%s", async (command, caller) => {
    const failures: string[] = [];
    let checked = 0;
    for (const flag of caller.table.valueFlags) {
      for (const args of [[flag], [flag, ...anotherFlag(caller.table, flag)], [flag, "--", "x"], [`${flag}=`], [flag, ""]]) {
        const r = await captured((stdout) => caller.call(args, stdout));
        checked += 1;
        if (r.code !== STRICT_FLAG_EXIT_CODE || r.stderr !== refusal(command, flag) || r.stdout !== "") {
          failures.push(`${command} ${args.join(" ")}: exit ${r.code}, stderr ${JSON.stringify(r.stderr)}, stdout ${JSON.stringify(r.stdout.slice(0, 120))}`);
        }
      }
      // The same flag given a value passes the check, as before, and so does a value that starts with -- after the =.
      for (const [args, read] of [[[flag, "v"], [flag, "v"]], [[`${flag}=--v`], [flag, "--v"]]] as const) {
        const parsed = parseStrictFlags(args, caller.table);
        if (!parsed.ok || JSON.stringify(parsed.args) !== JSON.stringify(read)) failures.push(`${command} ${args.join(" ")}: ${JSON.stringify(parsed)}`);
      }
    }
    expect(failures).toEqual([]);
    expect(checked).toBe(caller.table.valueFlags.length * 5);
  });

  it("with --json, release and memory list put the same refusal on stdout, code unknown-flag and kind missing-value", async () => {
    for (const [command, call] of [
      ["omega release create", (stdout: Writer) => releaseCommand(["create", "--policy", "--json"], { stdout, stdin })],
      ["omega memory list", (stdout: Writer) => memoryCommand(["list", "--workspace-id", "--json"], { stdout, stdin })]
    ] as const) {
      const r = await captured(call);
      const flag = command === "omega memory list" ? "--workspace-id" : "--policy";
      expect(r.code, command).toBe(2);
      expect(r.stderr, command).toBe("");
      expect(JSON.parse(r.stdout), command).toEqual({
        ok: false,
        error: { code: "unknown-flag", command, message: refusal(command, flag).trim(), problems: [{ token: flag, flag, kind: "missing-value" }] }
      });
    }
  });

  it("a release alias names itself in the refusal, as for any other problem", async () => {
    const r = await captured((stdout) => releaseCommand(["ls", "--store"], { stdout, stdin }));
    expect(r).toEqual({ code: 2, stdout: "", stderr: refusal("omega release ls", "--store") });
  });

  // One message format: no command outside these three calls the parser or prints its problems itself.
  it("the shared parser has exactly these callers, and each prints its problems through refuseStrictFlags", () => {
    const src = fileURLToPath(new URL(".", import.meta.url));
    const sources = (readdirSync(src, { recursive: true }) as string[]).filter((file) => /\.tsx?$/u.test(file) && !/\.test\.tsx?$/u.test(file));
    const calling = (pattern: RegExp) => sources.filter((file) => pattern.test(readFileSync(`${src}${file}`, "utf8"))).sort();
    expect(calling(/\bparseStrictFlags\(/u)).toEqual(["eval-flags.ts", "memory-command.ts", "memory-erase-command.ts", "release-subcommand-flags.ts", "run-spec-file.ts", "strict-flags.ts"]);
    expect(calling(/\brefuseStrictFlags\(/u)).toEqual(["eval-flags.ts", "memory-command.ts", "memory-erase-command.ts", "release-command.ts", "run-spec-file.ts", "strict-flags.ts"]);
    expect(calling(/\bformatStrictFlagProblems\(/u)).toEqual(["strict-flags.ts"]);
    expect(calling(/\bparseReleaseSubcommandFlags\(/u)).toEqual(["release-command.ts", "release-subcommand-flags.ts"]);
  });
});
