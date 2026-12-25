// Lead ruling 115 (1): every `omega code-worker` flag in the `--flag=value` form is either refused with a
// usage error that names the flag, before anything runs, or read exactly as its space form is; it is never
// a fall-through to another provider. ONE table-driven test over every flag, in both forms, with a column
// that says which: `refused`, or `read` for the `--spend-*` value flags, whose `=` form the code worker
// already read at ab735ec79 (GATE-CMP-018, `normalizeCodeWorkerSpendArgv`) and still reads.
//
// Lead ruling 181: a `--spend-*` argument is read or refused per subcommand, never ignored. Where the run
// reaches the spend reader (chat, continue, a repl task turn, each delivery mailbox-run or daemon runs), that
// reader checks it before anything runs: a declared member is read in either form, any other shape is refused
// with the reader's own message. Every other subcommand, and every REPL slash command but `/help` and `/fresh
// <task>`, refuses it in either form with exit 2, naming the flag and the subcommands that read it; at ab735ec79
// they ignored it. A guard keeps every form read at ab735ec79 by a subcommand with a spend reader read.
// Lead ruling 228: help runs nothing, so it never refuses: `omega code-worker help` and the REPL's `/help` print
// the help whatever flags follow. `/exit` and `/quit` read only the first word after them, so no text can throw.
// Lead ruling 244: a refusal names a flag, never its value, so `--spend-warn=x` is refused as `--spend-warn=<value>`.
// Lead ruling 273: a name the CLI does not declare (`--spend-bogus`, in either form) is never shown; the refusal says
// "an unrecognised option" and its position, the subcommand or slash command being argument 1
// (code-worker-refusal-names.test.ts has the secret-shaped rows).
//
// The flags are enumerated from the parser, not listed by hand: every `"--flag"` literal that a module the
// code-worker command loads (code-worker-command.ts and its relative imports, transitively) passes to a
// reader of its arguments (`valueAfter(args, "--x")`, `hasFlag(input.args, "--x")`, `args.includes("--x")`,
// `hasAnyValueFlag(args, ["--x", ...])`), plus the Claude Code route's own flag tables (`*_FLAGS = new
// Set([...])`) and the spend family's declaration (`CODE_WORKER_SPEND_FLAGS`, which its reader iterates).
// The walk also follows `import type` / `export type` statements, which TypeScript erases: a flag read only in a
// module reached that way is not read by `omega code-worker` at run time. Its row stays, and checks that both forms
// are refused before anything runs, naming the flag only when the CLI declares it (lead ruling 273).
// A stand-in `claude` in a temporary directory records how it was started; nothing leaves this machine.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { FileAgentMailboxStore } from "@omega/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { codeWorkerCommand } from "./code-worker-command.js";
import { CODE_WORKER_DECLARED_FLAGS } from "./code-worker-declared-flags.js";
import { CODE_WORKER_SPEND_FLAGS, CODE_WORKER_SPEND_FLAG_NAMES } from "./code-worker-spend-argv.js";
import { CODE_WORKER_COMMANDS } from "./family-command-lines.js";

const SRC = path.dirname(fileURLToPath(import.meta.url));
const FLAG = "--[a-z0-9][a-z0-9-]*";
const READER_CALL = new RegExp(`\\b[A-Za-z]+\\(\\s*(?:[A-Za-z_$][\\w$]*\\.)*(?:args|argv|rest)\\s*,\\s*"(${FLAG})"`, "g");
const INCLUDES_CALL = new RegExp(`\\b(?:args|argv|rest)\\.(?:includes|indexOf)\\(\\s*"(${FLAG})"`, "g");
const LIST_CALL = /\b[A-Za-z]+\(\s*(?:[A-Za-z_$][\w$]*\.)*(?:args|argv|rest)\s*,\s*\[([^\]]*)\]/g;
const FLAG_TABLE = /\b([A-Z_]*FLAGS) = new Set\(\[([^\]]*)\]\)/g;
const RELATIVE_IMPORT = /(?:from\s+|import\(\s*)"(\.{1,2}\/[^"]+)\.js"/g;
const QUOTED_FLAG = new RegExp(`"(${FLAG})"`, "g");
/** A whole `import type ... from "..."` or `export type ... from "..."` statement: erased by TypeScript, so it loads nothing. */
const TYPE_ONLY_IMPORT = /^[ \t]*(?:import|export)[ \t]+type[ \t][^;]*?from[ \t]+"[^"]+";?/gm;

/**
 * Each module the code-worker command loads, and the flags the parser reads. With `loadedOnly`, the walk skips the
 * type-only statements TypeScript erases, so it holds the modules the command loads at run time and no other.
 */
function codeWorkerParserFlags(loadedOnly = false): { readonly flags: string[]; readonly routeValueFlags: Set<string>; readonly routeBooleanFlags: Set<string>; readonly modules: number } {
  const flags = new Set<string>();
  const routeValueFlags = new Set<string>();
  const routeBooleanFlags = new Set<string>();
  const seen = new Set<string>();
  const pending = [path.join(SRC, "code-worker-command.ts")];
  while (pending.length > 0) {
    const file = pending.pop()!;
    if (seen.has(file) || !existsSync(file)) continue;
    seen.add(file);
    const source = readFileSync(file, "utf8");
    const text = loadedOnly ? source.replace(TYPE_ONLY_IMPORT, "") : source;
    for (const match of text.matchAll(READER_CALL)) flags.add(match[1]!);
    for (const match of text.matchAll(INCLUDES_CALL)) flags.add(match[1]!);
    for (const match of text.matchAll(LIST_CALL)) for (const item of match[1]!.matchAll(QUOTED_FLAG)) flags.add(item[1]!);
    if (path.basename(file) === "code-worker-claude-code-route.ts") {
      for (const match of text.matchAll(FLAG_TABLE)) {
        const table = match[1]!.includes("BOOLEAN") ? routeBooleanFlags : routeValueFlags;
        for (const item of match[2]!.matchAll(QUOTED_FLAG)) {
          table.add(item[1]!);
          flags.add(item[1]!);
        }
      }
    }
    for (const match of text.matchAll(RELATIVE_IMPORT)) pending.push(path.resolve(path.dirname(file), `${match[1]}.ts`));
  }
  // The spend family is read by iterating its declaration, so it has no literal at a reader call.
  for (const flag of CODE_WORKER_SPEND_FLAG_NAMES) flags.add(flag);
  return { flags: [...flags].sort(), routeValueFlags, routeBooleanFlags, modules: seen.size };
}

const PARSER = codeWorkerParserFlags();
/** The flags a module the command loads at run time reads: {@link PARSER} less those reached only through an erased type import. */
const LOADED = codeWorkerParserFlags(true);
const LOADED_FLAGS: ReadonlySet<string> = new Set(LOADED.flags);
const SUBCOMMANDS = CODE_WORKER_COMMANDS.lines.map((line) => line.usage.split(" ")[2]!);
const SPEND_PREFIX = "--spend-";

/**
 * Lead ruling 181. The subcommands, as typed (aliases included), whose run reaches the spend reader, and those
 * whose run never does. A guard below derives both from `codeWorkerCommand`'s dispatch, so they cannot drift.
 */
const SPEND_READERS: Record<string, readonly string[]> = {
  chat: ["chat", "run", "ask", "prototype"],
  continue: ["continue", "next", "session"],
  repl: ["repl", "shell", "terminal", "interactive"],
  "mailbox-run": ["mailbox-run", "mailbox-worker", "worker-loop"],
  daemon: ["daemon", "mailbox-daemon", "worker-daemon"]
};
const NO_SPEND_READER: Record<string, readonly string[]> = {
  status: ["status", "history", "sessions"],
  brief: ["brief", "handoff", "summary"],
  "answer-supervisor-ask": ["answer-supervisor-ask", "answer", "supervisor-answer", "reply-supervisor-ask"],
  proof: ["proof", "readiness", "doctor"],
  eval: ["eval", "evaluate", "score"]
};
const NO_SPEND_READER_ALIASES = Object.values(NO_SPEND_READER).flat();
/** The REPL's slash commands but `/help`, `/fresh <task>` (its whole text is the task), `/exit` and `/quit`: none reads a spend flag. */
const REPL_SLASH_COMMANDS = ["status", "brief", "eval", "evaluate", "proof", "readiness", "doctor"];
/** The REPL's help: it runs nothing, so it never refuses. */
const REPL_HELP = ["help", "?"];

/** The exact refusal of a `--spend-*` argument where no spend reader runs; `where` is `omega code-worker status` or `/status`. */
function unreadSpendError(where: string, flag: string): string {
  return `${where} does not read ${flag}: only omega code-worker chat, continue, repl (in its task turns), mailbox-run ` +
    "and daemon (in each delivery they run) read a --spend-* flag. Nothing was run.";
}

/** The spend reader's refusal of an undeclared member `flag`, in either form, as at ab735ec79 but without its value. */
function undeclaredSpendError(flag: string): string {
  return `omega code-worker does not honor ${flag}: it is not a member of the --spend-* family this runtime reads ` +
    "(--spend-max-tokens, --spend-max-usd, --spend-default-ceiling, --spend-input-per-million-usd, " +
    "--spend-output-per-million-usd, --spend-warn). A spend flag this runtime cannot read is refused, not accepted: " +
    "an unreadable ceiling is no ceiling.";
}

const SWITCH_EQUALS_ERROR = "--spend-warn is a switch and takes no value: write --spend-warn, not --spend-warn=<value>.";

/** How a refusal names `--spend-bogus`, in either form: not declared, so only its position is shown. */
const unrecognised = (position: number): string => `an unrecognised option (argument ${position})`;

/**
 * The `=` forms the code worker read at ab735ec79, before lead ruling 115: `normalizeCodeWorkerSpendArgv`
 * (GATE-CMP-018) read `--spend-x=V` as `--spend-x V` for every value member of the spend family, and refused
 * `--spend-warn=V` (a switch). No other module the command loads read a `--name=value` argument of it.
 */
const READ_AT_AB735EC79 = CODE_WORKER_SPEND_FLAG_NAMES.filter((flag) => CODE_WORKER_SPEND_FLAGS[flag].kind !== "switch");

/** The column: whether `omega code-worker` reads a flag's `=` form as its space form, or refuses it. */
function equalsFormIs(flag: string): "read" | "refused" {
  return (READ_AT_AB735EC79 as readonly string[]).includes(flag) ? "read" : "refused";
}

/**
 * The second column, for a `--spend-*` flag only: in either form it is read where a spend
 * reader runs (the `=` column says how its `=` form is read there) and refused with exit 2 where none runs.
 */
function elsewhereIs(flag: string): string {
  return flag.startsWith(SPEND_PREFIX) ? " (both forms refused with exit 2 where no spend reader runs)" : "";
}

const ROWS = PARSER.flags.flatMap((flag, index) => [
  { flag, form: "space" as const, equals: equalsFormIs(flag), elsewhere: elsewhereIs(flag), index },
  { flag, form: "equals" as const, equals: equalsFormIs(flag), elsewhere: elsewhereIs(flag), index }
]);

/**
 * The exact usage error for `<flag>=x`. The spend family's one switch is refused by the spend reader, with
 * its own message, exactly as at ab735ec79; every other refused flag by the command, before anything runs.
 */
function equalsFormError(flag: string, position?: number): string {
  if (flag === "--spend-warn") return SWITCH_EQUALS_ERROR;
  const name = shownName(flag, position);
  if (name !== flag) {
    return `omega code-worker does not read ${name} in the --name=value form: give each flag and its value as two arguments (--name <value>).`;
  }
  return `omega code-worker does not read ${flag}=<value>: give ${flag} and its value as two arguments ` +
    `(${flag} <value>), or ${flag} alone if it takes no value.`;
}

/**
 * How a refusal names `flag` at `position` (the subcommand being argument 1): a flag a loaded module reads by its name;
 * one reached only through an erased type import by its name when the CLI declares it, else by its position (lead ruling 273).
 */
function shownName(flag: string, position?: number, options: { readonly glued?: boolean } = {}): string {
  if (LOADED_FLAGS.has(flag) || CODE_WORKER_DECLARED_FLAGS.has(flag) || position === undefined) return flag;
  if (options.glued === true) {
    // A whole argument (space form) that runs on from a declared name with no `-` after it reads as that name with a
    // value glued to it (lead ruling 244): `--checkpoint` is `--check` and the text `point`, which is not shown.
    for (let end = flag.length - 1; end >= 3; end -= 1) {
      if (flag.charAt(end) !== "-" && CODE_WORKER_DECLARED_FLAGS.has(flag.slice(0, end))) return `${flag.slice(0, end)} with text glued to it (not shown)`;
    }
  }
  return unrecognised(position);
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** How a command ends: its exit code and output, or the message it throws. */
async function outcome(args: readonly string[], options: { readonly stdin?: string } = {}): Promise<{ readonly exit?: number; readonly error?: string; readonly out: string }> {
  const run = io(options);
  return codeWorkerCommand(args, run.io).then(
    (exit) => ({ exit, out: run.out.join("") }),
    (caught: unknown) => ({ error: (caught as Error).message, out: run.out.join("") })
  );
}

/** As {@link outcome}, with what the command wrote to standard error: an exit-2 refusal is printed there. */
async function outcomeWithStderr(args: readonly string[]): Promise<{ readonly exit?: number; readonly error?: string; readonly out: string; readonly err: string }> {
  const err: string[] = [];
  const write = process.stderr.write;
  process.stderr.write = ((chunk: string | Uint8Array) => (err.push(String(chunk)), true)) as typeof process.stderr.write;
  try {
    const ended = await outcome(args);
    return { ...ended, err: err.join("") };
  } finally {
    process.stderr.write = write;
  }
}

/** The command refuses a `--spend-*` argument it does not read: exit 2, nothing on stdout, the exact message on stderr. */
async function expectUnreadSpend(args: readonly string[], where: string, flag: string): Promise<void> {
  expect(await outcomeWithStderr(args), `${args.join(" ")}`).toEqual({ exit: 2, out: "", err: `${unreadSpendError(where, flag)}\n` });
}

/** The native code worker on the offline echo provider: what the spend reader sees and refuses comes first. */
function echoChat(subcommand: string, ...flags: string[]): string[] {
  return [subcommand, "--provider", "echo", "--task", "say hi", "--sandbox-root", work, "--json", "--no-memory", ...flags];
}

let root: string;
let bin: string;
let work: string;
let record: string;
let taskFile: string;

beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-code-worker-equals-form-"));
  bin = path.join(root, "bin");
  work = path.join(root, "work");
  record = path.join(root, "record.json");
  taskFile = path.join(root, "task.txt");
  mkdirSync(bin);
  mkdirSync(work);
  writeFileSync(taskFile, "fix greet.sh from a file");
  writeFileSync(path.join(bin, "claude"), [
    `#!${process.execPath}`,
    "const fs = require('node:fs');",
    "let input = '';",
    "process.stdin.setEncoding('utf8');",
    "process.stdin.on('data', (chunk) => { input += chunk; });",
    "process.stdin.on('end', () => {",
    "  fs.writeFileSync(process.env.FAKE_CLAUDE_RECORD, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), input }));",
    "  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'done', num_turns: 1, session_id: 's' }));",
    "});",
    ""
  ].join("\n"));
  chmodSync(path.join(bin, "claude"), 0o755);
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function io(options: { readonly stdin?: string; readonly env?: Record<string, string> } = {}) {
  const out: string[] = [];
  return {
    out,
    io: {
      stdout: { write: (value: string) => (out.push(value), true) } as unknown as NodeJS.WriteStream,
      ...(options.stdin !== undefined ? { stdin: Readable.from([options.stdin]) as unknown as NodeJS.ReadStream } : {}),
      env: { PATH: bin, HOME: root, OMEGA_HOME: path.join(root, ".omega"), OMEGA_NO_UPDATE_CHECK: "1", FAKE_CLAUDE_RECORD: record, ...options.env },
      cwd: root
    }
  };
}

/** The command fails with exactly `message`. */
async function expectUsageError(run: Promise<number>, message: string): Promise<void> {
  const error = await run.then(() => undefined, (caught: unknown) => caught);
  expect(error, `expected the usage error: ${message}`).toBeInstanceOf(Error);
  expect((error as Error).message).toBe(message);
}

interface Seen {
  readonly argv: string[];
  readonly cwd: string;
  readonly input: string;
}

function seen(): Seen | undefined {
  return existsSync(record) ? JSON.parse(readFileSync(record, "utf8")) as Seen : undefined;
}

/** One REPL session over `input` (lines), started with `extra` arguments: its exit code, stopping reason and each turn's command, exit code and text. */
async function replSession(input: string, ...extra: string[]): Promise<{ readonly exit: number; readonly stoppedReason: string; readonly turns: [string, number, string][] }> {
  const stdin = new PassThrough();
  const out: string[] = [];
  const running = codeWorkerCommand(["repl", "--sandbox-root", work, "--json", ...extra], {
    stdin: stdin as unknown as NodeJS.ReadStream,
    stdout: { write: (value: string) => (out.push(value), true) } as unknown as NodeJS.WriteStream,
    env: { HOME: root, OMEGA_HOME: path.join(root, ".omega"), OMEGA_NO_UPDATE_CHECK: "1" },
    cwd: root
  });
  stdin.end(input);
  const exit = await running;
  const session = JSON.parse(out.join("")) as { stoppedReason: string; turns: { command: string; exitCode: number; content: string }[] };
  return { exit, stoppedReason: session.stoppedReason, turns: session.turns.map((turn): [string, number, string] => [turn.command, turn.exitCode, turn.content]) };
}

/** One REPL session that runs `line` and exits: its exit code and each turn's command, exit code and text. */
async function replTurns(line: string): Promise<{ readonly exit: number; readonly turns: [string, number, string][] }> {
  const { exit, turns } = await replSession(`${line}\n/exit\n`);
  return { exit, turns };
}

/** A mailbox store (session `s1`) holding one delivery `d1` for the code worker, for mailbox-run and daemon. */
async function mailboxWithOneDelivery(): Promise<string> {
  const file = path.join(mkdtempSync(path.join(root, "mailbox-")), "agent-mailboxes.json");
  const store = new FileAgentMailboxStore(file);
  const main = { id: "agent:main", kind: "agent", agentId: "main" } as const;
  const worker = { id: "omega-code-worker", kind: "agent", agentId: "omega-code-worker" } as const;
  await store.saveSession({
    id: "s1",
    objective: "Assign work to the native code worker.",
    participants: [{ endpoint: main, role: "main", required: true }, { endpoint: worker, role: "worker", required: true }]
  });
  await store.appendDelivery({
    id: "d1",
    sessionId: "s1",
    message: { from: main, to: worker, intent: "delegation", content: "say hi", timestamp: "2026-06-03T00:00:00.000Z" }
  });
  return file;
}

/** The arguments of `mailbox-run` or `daemon` (or an alias of either) over `mailboxStore`, session `s1`, then `extra`. */
function deliveryArgs(subcommand: string, mailboxStore: string, ...extra: string[]): string[] {
  return [
    subcommand, "s1", "--mailbox-store", mailboxStore, "--sandbox-root", work, "--provider", "echo", "--no-memory", "--json",
    ...(SPEND_READERS.daemon!.includes(subcommand) ? ["--max-deliveries", "1", "--poll-ms", "0", "--max-idle-polls", "1"] : []),
    ...extra
  ];
}

/** `mailbox-run` or `daemon` (or an alias) over a one-delivery store (a fresh one by default), with `extra` arguments: its exit code and the claimed run. */
async function deliveryRun(subcommand: string, ...extra: string[]): Promise<{ readonly exit: number; readonly run: unknown; readonly acknowledgement: string; readonly claimed: string }> {
  return deliveryRunIn(subcommand, await mailboxWithOneDelivery(), ...extra);
}

async function deliveryRunIn(subcommand: string, mailboxStore: string, ...extra: string[]): Promise<{ readonly exit: number; readonly run: unknown; readonly acknowledgement: string; readonly claimed: string }> {
  const run = io();
  const exit = await codeWorkerCommand(deliveryArgs(subcommand, mailboxStore, ...extra), run.io);
  const result = JSON.parse(run.out.join("")) as { run: unknown; claimedDelivery: { id: string }; acknowledgedDelivery: { acknowledgement: { status: string } } };
  return { exit, run: result.run, acknowledgement: result.acknowledgedDelivery.acknowledgement.status, claimed: result.claimedDelivery.id };
}

/**
 * How the Claude Code route reads each of its own flags in the space form: the arguments to add after
 * `chat --provider claude-code`, and what Claude Code (the stand-in) or the output shows for them.
 */
const ROUTE_SPACE_FORM: Record<string, {
  readonly args: () => string[];
  readonly stdin?: string;
  readonly env?: () => Record<string, string>;
  readonly check: (seen: Seen, out: string) => void;
}> = {
  "--provider": { args: () => ["--task", "t", "--sandbox-root", work], check: (s) => expect(s.input).toBe("t") },
  "--task": { args: () => ["--task", "fix it", "--sandbox-root", work], check: (s) => expect(s.input).toBe("fix it") },
  "--input": { args: () => ["--input", "fix it", "--sandbox-root", work], check: (s) => expect(s.input).toBe("fix it") },
  "--prompt": { args: () => ["--prompt", "fix it", "--sandbox-root", work], check: (s) => expect(s.input).toBe("fix it") },
  "--task-file": { args: () => ["--task-file", taskFile, "--sandbox-root", work], check: (s) => expect(s.input).toBe("fix greet.sh from a file") },
  "--input-file": { args: () => ["--input-file", taskFile, "--sandbox-root", work], check: (s) => expect(s.input).toBe("fix greet.sh from a file") },
  "--prompt-file": { args: () => ["--prompt-file", taskFile, "--sandbox-root", work], check: (s) => expect(s.input).toBe("fix greet.sh from a file") },
  "--stdin": { args: () => ["--stdin", "--sandbox-root", work], stdin: "fix it from stdin", check: (s) => expect(s.input).toBe("fix it from stdin") },
  "--sandbox-root": { args: () => ["--task", "t", "--sandbox-root", work], check: (s) => expect(s.cwd).toBe(realpathSync(work)) },
  "--cwd": { args: () => ["--task", "t", "--cwd", "work"], check: (s) => expect(s.cwd).toBe(realpathSync(work)) },
  "--model": { args: () => ["--task", "t", "--sandbox-root", work, "--model", "sonnet"], check: (s) => expect(s.argv.join(" ")).toContain("--model sonnet") },
  "--max-turns": { args: () => ["--task", "t", "--sandbox-root", work, "--max-turns", "3"], check: (s) => expect(s.argv.join(" ")).toContain("--max-turns 3") },
  "--permission-mode": { args: () => ["--task", "t", "--sandbox-root", work, "--permission-mode", "plan"], check: (s) => expect(s.argv.slice(3, 5)).toEqual(["--permission-mode", "plan"]) },
  "--allow-accept-edits": {
    args: () => ["--task", "t", "--sandbox-root", work, "--permission-mode", "acceptEdits", "--allow-accept-edits"],
    check: (s) => expect(s.argv.slice(3, 5)).toEqual(["--permission-mode", "acceptEdits"])
  },
  "--allow-bypass-permissions": {
    args: () => ["--task", "t", "--sandbox-root", work, "--permission-mode", "bypassPermissions", "--allow-bypass-permissions"],
    check: (s) => expect(s.argv.slice(3, 5)).toEqual(["--permission-mode", "bypassPermissions"])
  },
  "--claude-bin": {
    // No `claude` on PATH: only the named file (relative to the command's directory) can start.
    args: () => ["--task", "t", "--sandbox-root", work, "--claude-bin", path.join("bin", "claude")],
    env: () => ({ PATH: path.join(root, "empty") }),
    check: (s) => expect(s.argv[0]).toBe("-p")
  },
  "--json": { args: () => ["--task", "t", "--sandbox-root", work, "--json"], check: (_s, out) => expect(JSON.parse(out)).toMatchObject({ status: "success" }) },
  "--out": {
    args: () => ["--task", "t", "--sandbox-root", work, "--out", "run.json"],
    check: () => expect(JSON.parse(readFileSync(path.join(root, "run.json"), "utf8"))).toMatchObject({ status: "success" })
  }
};

describe("omega code-worker reads every flag in the space form, and reads or refuses its --flag=value form", () => {
  it("enumerates the flags from the parser", () => {
    expect(PARSER.flags.length).toBeGreaterThan(100);
    // The run-time walk is a subset of the full one, and every flag it finds is declared, so each refusal of it names it.
    expect(LOADED.modules).toBeGreaterThan(100);
    expect(LOADED.flags.filter((flag) => !PARSER.flags.includes(flag))).toEqual([]);
    expect(LOADED.flags.filter((flag) => !CODE_WORKER_DECLARED_FLAGS.has(flag))).toEqual([]);
    expect(PARSER.flags).toEqual(expect.arrayContaining([...CODE_WORKER_SPEND_FLAG_NAMES]));
    expect(PARSER.routeValueFlags).toContain("--provider");
    expect(PARSER.routeBooleanFlags).toContain("--allow-bypass-permissions");
    expect(SUBCOMMANDS).toEqual(expect.arrayContaining(["chat", "continue", "status", "proof", "daemon"]));
    // Every flag of the Claude Code route has a space-form example below.
    expect(Object.keys(ROUTE_SPACE_FORM).sort()).toEqual([...PARSER.routeValueFlags, ...PARSER.routeBooleanFlags].sort());
  });

  it.each(ROWS)("$flag in the $form form (= form $equals)$elsewhere", async ({ flag, form, equals, index }) => {
    rmSync(record, { force: true });
    if (flag.startsWith(SPEND_PREFIX)) {
      // Lead ruling 181: where no spend reader runs, every alias of every such subcommand refuses the flag in this
      // form with exit 2, naming it, before anything runs (at ab735ec79 each ignored it).
      const isSwitch = (CODE_WORKER_SPEND_FLAGS as Record<string, { kind: string }>)[flag]!.kind === "switch";
      const given = form === "space" ? (isSwitch ? [flag] : [flag, "5"]) : [`${flag}=${isSwitch ? "x" : "5"}`];
      for (const subcommand of NO_SPEND_READER_ALIASES) {
        await expectUnreadSpend([subcommand, "--sandbox-root", work, "--json", ...given], `omega code-worker ${subcommand}`, flag);
      }
    }
    if (form === "equals" && equals === "read") {
      // Read exactly as the space form: the route refuses both by name, and the native code worker's spend
      // reader reads the value (here one it cannot use, so the run stops at the reader with its own message).
      for (const args of [
        ["chat", "--provider", "claude-code", "--task", "t", "--sandbox-root", work],
        echoChat("chat"),
        echoChat("continue")
      ]) {
        const space = await outcome([...args, flag, "abc"]);
        expect(space.error).toBeDefined();
        expect(space.error).not.toBe(equalsFormError(flag));
        expect(await outcome([...args, `${flag}=abc`])).toEqual(space);
      }
      expect(seen(), `${flag}=: Claude Code started`).toBeUndefined();
      return;
    }
    if (form === "space") {
      const example = ROUTE_SPACE_FORM[flag];
      if (example !== undefined) {
        // A route flag is read: Claude Code starts and shows its effect.
        const run = io({ ...(example.stdin !== undefined ? { stdin: example.stdin } : {}), ...(example.env !== undefined ? { env: example.env() } : {}) });
        expect(await codeWorkerCommand(["chat", "--provider", "claude-code", ...example.args()], run.io)).toBe(0);
        const started = seen();
        expect(started, `${flag}: Claude Code did not start`).toBeDefined();
        example.check(started!, run.out.join(""));
      } else {
        // Any other flag is read and refused by name: the route cannot honour it.
        const error = await codeWorkerCommand(["chat", "--provider", "claude-code", "--task", "t", "--sandbox-root", work, flag, "x"], io().io)
          .then(() => undefined, (caught: unknown) => caught as Error);
        expect(error?.message).toMatch(new RegExp(`^--provider claude-code runs Claude Code's own agent loop and cannot honour ${escapeRegExp(shownName(flag, 8, { glued: true }))}\\. `));
        expect(seen()).toBeUndefined();
      }
      return;
    }
    const message = equalsFormError(flag);
    if (flag === "--spend-warn") {
      // The spend family's switch: where a spend reader runs, it refuses the `=` form with its own message, as
      // at ab735ec79, before anything runs. With --provider claude-code it now does so before the route, which
      // refused it by name ("cannot honour --spend-warn") at 9924f84f9; the route never starts either way.
      const routeArgs = ["chat", "--provider", "claude-code", "--task", "t", "--sandbox-root", work];
      await expectUsageError(codeWorkerCommand([...routeArgs, `${flag}=x`], io().io), message);
      expect(seen(), `${flag}=: Claude Code started`).toBeUndefined();
      await expectUsageError(codeWorkerCommand(echoChat("chat", `${flag}=x`), io().io), message);
      await expectUsageError(codeWorkerCommand(echoChat("continue", `${flag}=x`), io().io), message);
      return;
    }
    if (flag === "--provider") {
      // Lead ruling 337 (5): --provider=<name> is refused as before, before the route or any provider starts, but with
      // exit code 2 and the message on standard error, as an unknown --provider name is (at 28d5ec701: exit 1, thrown).
      // --provider=claude-code must not fall through to the default (OpenAI) provider.
      // eval reads no --provider at all, so it refuses one in any form with its own exit-2 message (follow-up of 2026-10-26).
      const eval_ = "omega code-worker eval reads no --provider, so nothing was run: it scores a stored session and runs no model. " +
        "Give --provider to a subcommand that runs one (chat, continue, repl, mailbox-run or daemon), as in: omega code-worker chat --provider <name> --task <task>";
      for (const args of [["chat", "--provider=claude-code", "--task", "t", "--sandbox-root", work], ["chat", "--task", "t", `${flag}=x`], [SUBCOMMANDS[index % SUBCOMMANDS.length]!, `${flag}=x`]]) {
        expect(await outcomeWithStderr(args), args.join(" ")).toEqual({ exit: 2, out: "", err: `${args[0] === "eval" ? eval_ : message}\n` });
      }
      expect(seen(), `${flag}=: Claude Code started`).toBeUndefined();
      return;
    }
    // The Claude Code route: refused before Claude Code starts.
    const routeArgs = ["chat", "--provider", "claude-code", "--task", "t", "--sandbox-root", work, `${flag}=x`];
    await expectUsageError(codeWorkerCommand(routeArgs, io().io), equalsFormError(flag, 8));
    expect(seen(), `${flag}=: Claude Code started`).toBeUndefined();
    // The native code worker, and one more subcommand (each subcommand is covered across the rows).
    await expectUsageError(codeWorkerCommand(["chat", "--task", "t", `${flag}=x`], io().io), equalsFormError(flag, 4));
    const subcommand = SUBCOMMANDS[index % SUBCOMMANDS.length]!;
    await expectUsageError(codeWorkerCommand([subcommand, `${flag}=x`], io().io), equalsFormError(flag, 2));
  });

  // Lead ruling 181: where no spend reader runs, a `--spend-*` argument is refused in either form with exit 2, never
  // ignored (at ab735ec79 these exited 0 as if it were not there, so a user could believe a cap they did not have).
  it.each([
    { where: "status", arg: ["--spend-warn=x"], flag: "--spend-warn" },
    { where: "status", arg: ["--spend-bogus=1"], flag: unrecognised(5) },
    { where: "status", arg: ["--spend-max-usd", "5"], flag: "--spend-max-usd" },
    { where: "status", arg: ["--spend-bogus", "1"], flag: unrecognised(5) },
    { where: "repl /status", arg: ["--spend-warn=x"], flag: "--spend-warn" },
    { where: "repl /status", arg: ["--spend-bogus=1"], flag: unrecognised(2) },
    { where: "repl /status", arg: ["--spend-max-usd", "5"], flag: "--spend-max-usd" },
    { where: "repl /status", arg: ["--spend-max-usd=5"], flag: "--spend-max-usd" }
  ])("$where refuses $arg with exit 2, naming $flag and the subcommands that read it", async ({ where, arg, flag }) => {
    if (where === "status") {
      await expectUnreadSpend(["status", "--sandbox-root", work, "--json", ...arg], "omega code-worker status", flag);
      return;
    }
    // A refused turn exits 2 and the REPL goes on; the session exits 1 because a turn failed.
    expect(await replTurns(`/status ${arg.join(" ")}`)).toEqual({ exit: 1, turns: [["status", 2, unreadSpendError("/status", flag)]] });
  });

  it("every REPL slash command but /help and /fresh <task> refuses a --spend-* argument in either form, naming the command", async () => {
    const lines = REPL_SLASH_COMMANDS.flatMap((command) => [`/${command} --spend-max-usd=5`, `/${command} --spend-max-tokens 11`]);
    const session = await replSession(`${lines.join("\n")}\n/exit\n`);
    expect(session.exit).toBe(1);
    expect(session.turns).toEqual(REPL_SLASH_COMMANDS.flatMap((command) => [
      [command, 2, unreadSpendError(`/${command}`, "--spend-max-usd")],
      [command, 2, unreadSpendError(`/${command}`, "--spend-max-tokens")]
    ]));
    // The arguments the REPL was started with go to its task turns, which read them; a slash command reads only its own line.
    const started = await replSession("/status\n/exit\n", "--spend-max-usd", "5");
    expect([started.exit, started.turns.map(([command, exitCode]) => [command, exitCode])]).toEqual([0, [["status", 0]]]);
  });

  it("help runs nothing, so it never refuses: /help and /? print the help whatever flags follow, exit 0, as omega code-worker help does", async () => {
    // The CLI's help: dispatched before any argument check, so any --spend-* argument, in either form, or any
    // --flag=value prints the same help as `help` alone, with exit 0 and nothing on standard error.
    const help = await outcomeWithStderr(["help"]);
    expect(help.exit).toBe(0);
    expect(help.out).toContain("omega code-worker");
    for (const args of [["help", "--spend-max-usd", "5"], ["help", "--spend-max-usd=5"], ["help", "--spend-warn=x"], ["help", "--spend-bogus", "1"], ["--help", "--spend-max-tokens=11"], ["help", "--recent=3"]]) {
      expect(await outcomeWithStderr(args), args.join(" ")).toEqual(help);
    }
    // The REPL's /help and /?: the same turn as /help alone (at 1cfc693f6 each refused with a turn of exit code 2,
    // or exit code 1 for --recent=3), and the session exits 0.
    const given = ["--spend-max-usd 5", "--spend-max-usd=5", "--spend-warn", "--spend-warn=x", "--spend-bogus=1", "--spend-max-tokens 11", "--recent=3"];
    const lines = REPL_HELP.flatMap((command) => given.map((arg) => `/${command} ${arg}`));
    const session = await replSession(`${lines.join("\n")}\n/help\n/exit\n`);
    const [alone] = session.turns.slice(-1);
    expect(alone).toEqual(["help", 0, "Commands: /status, /brief, /eval [record], /proof [flags], /fresh <task>, /exit, /quit"]);
    expect(session).toEqual({ exit: 0, stoppedReason: "operator_exit", turns: [...lines, "/help"].map(() => alone) });
    // Started with a --spend-* argument (its task turns read it), /help is the same.
    expect(await replSession("/help --spend-max-usd 5\n/exit\n", "--spend-max-usd", "5")).toEqual({ exit: 0, stoppedReason: "operator_exit", turns: [alone] });
  });

  it("a subcommand with a spend reader refuses an undeclared --spend-* member before anything runs, with the spend reader's own message", async () => {
    // chat and continue: the message of ab735ec79, now before the sandbox root is made.
    for (const subcommand of ["chat", "continue"]) {
      const fresh = path.join(root, `never-made-${subcommand}`);
      await expectUsageError(
        codeWorkerCommand([subcommand, "--provider", "echo", "--task", "say hi", "--sandbox-root", fresh, "--json", "--no-memory", "--spend-bogus=1"], io().io),
        undeclaredSpendError(unrecognised(10))
      );
      expect(existsSync(fresh), `${subcommand}: the sandbox root was made`).toBe(false);
    }
    // mailbox-run and daemon: refused before they claim a delivery, which stays claimable (at 9924f84f9 they claimed it
    // and acknowledged it failed), and with no delivery to claim (at 9924f84f9 they exited 0).
    for (const subcommand of ["mailbox-run", "daemon"]) {
      const store = await mailboxWithOneDelivery();
      // deliveryArgs' extra arguments start at argument 11 for mailbox-run and 17 for daemon (the subcommand is argument 1).
      const position = deliveryArgs(subcommand, store).length + 1;
      for (const spend of [["--spend-bogus=1"], ["--spend-bogus", "1"], ["--spend-warn=x"]]) {
        const error = await codeWorkerCommand(deliveryArgs(subcommand, store, ...spend), io().io).then(() => undefined, (caught: unknown) => (caught as Error).message);
        expect(error).toBe(spend[0] === "--spend-warn=x" ? SWITCH_EQUALS_ERROR : undeclaredSpendError(unrecognised(position)));
      }
      expect(await deliveryRunIn(subcommand, store)).toMatchObject({ exit: 0, claimed: "d1" });
      const empty = path.join(mkdtempSync(path.join(root, "mailbox-empty-")), "agent-mailboxes.json");
      await expectUsageError(codeWorkerCommand(deliveryArgs(subcommand, empty, "--spend-bogus", "1"), io().io), undeclaredSpendError(unrecognised(position)));
    }
    // repl: refused when it starts, before it reads a line (at 9924f84f9 each task turn failed and slash commands ran).
    const stdin = new PassThrough();
    const running = codeWorkerCommand(["repl", "--sandbox-root", work, "--json", "--spend-bogus=1"], {
      stdin: stdin as unknown as NodeJS.ReadStream,
      stdout: { write: () => true } as unknown as NodeJS.WriteStream,
      env: { HOME: root, OMEGA_HOME: path.join(root, ".omega"), OMEGA_NO_UPDATE_CHECK: "1" },
      cwd: root
    });
    stdin.end("/status\n/exit\n");
    await expectUsageError(running, undeclaredSpendError(unrecognised(5)));
  });

  it("every --flag=value form the code worker read at ab735ec79 is still read by every subcommand with a spend reader, and its spend cap still enforced", async () => {
    // The column marks exactly these as read.
    expect(PARSER.flags.filter((flag) => equalsFormIs(flag) === "read")).toEqual([...READ_AT_AB735EC79].sort());
    expect(READ_AT_AB735EC79).toEqual([
      "--spend-max-tokens",
      "--spend-max-usd",
      "--spend-default-ceiling",
      "--spend-input-per-million-usd",
      "--spend-output-per-million-usd"
    ]);
    // GATE-CMP-018, measured: `--spend-max-tokens=11` blocks exactly like `--spend-max-tokens 11`, in every alias.
    const blocked = "Token limit too low (11). The next call to echo could use more than that. Raise the budget (--spend-max-tokens) to go on.";
    for (const subcommand of [...SPEND_READERS.chat!, ...SPEND_READERS.continue!]) {
      expect(await outcome(echoChat(subcommand, "--spend-max-tokens", "11"))).toEqual({ error: blocked, out: "" });
      expect(await outcome(echoChat(subcommand, "--spend-max-tokens=11"))).toEqual({ error: blocked, out: "" });
      // Each value member is read from its `=` form: a value it cannot use stops the run with its reader's message.
      for (const flag of READ_AT_AB735EC79) {
        const space = await outcome(echoChat(subcommand, flag, "abc"));
        expect(space).toEqual({ error: `Expected numeric value for ${flag} (the value given is not shown).`, out: "" });
        expect(await outcome(echoChat(subcommand, `${flag}=abc`))).toEqual(space);
      }
      // The custom price pair is read from the `=` form too: one half alone is refused, as in the space form.
      expect(await outcome(echoChat(subcommand, "--spend-max-usd=1", "--spend-input-per-million-usd=1")))
        .toEqual(await outcome(echoChat(subcommand, "--spend-max-usd", "1", "--spend-input-per-million-usd", "1")));
    }
    // The REPL hands its arguments to each task turn: the same ceiling from either form.
    for (const subcommand of SPEND_READERS.repl!) {
      for (const spend of [["--spend-max-tokens", "11"], ["--spend-max-tokens=11"]]) {
        const stdin = new PassThrough();
        const running = codeWorkerCommand([subcommand, "--sandbox-root", work, "--json", "--provider", "echo", "--no-memory", ...spend], {
          stdin: stdin as unknown as NodeJS.ReadStream,
          stdout: { write: () => true } as unknown as NodeJS.WriteStream,
          env: { HOME: root, OMEGA_HOME: path.join(root, ".omega"), OMEGA_NO_UPDATE_CHECK: "1" },
          cwd: root
        });
        stdin.end("say hi\n/exit\n");
        expect(await running.then(() => undefined, (caught: unknown) => (caught as Error).message)).toBe(blocked);
      }
    }
    // mailbox-run and daemon hand their arguments to the chat run of each delivery they claim: the same ceiling
    // from either form, and the delivery is acknowledged as failed.
    for (const subcommand of [...SPEND_READERS["mailbox-run"]!, ...SPEND_READERS.daemon!]) {
      for (const spend of [["--spend-max-tokens", "11"], ["--spend-max-tokens=11"]]) {
        expect(await deliveryRun(subcommand, ...spend)).toMatchObject({
          exit: 1,
          run: { status: "failed", claimedDeliveryId: "d1", error: blocked },
          acknowledgement: "failed"
        });
      }
    }
  }, 30_000);

  it("the subcommands with a spend reader, and those without, are exactly codeWorkerCommand's dispatch", () => {
    const source = readFileSync(path.join(SRC, "code-worker-command.ts"), "utf8");
    const body = source.slice(source.indexOf("export async function codeWorkerCommand("), source.indexOf("Unknown code-worker command"));
    const dispatch = new Map<string, string>();
    for (const match of body.matchAll(/if \(((?:command === "[a-z-]+"(?: \|\| )?)+)\) \{\s*(?:resolveSurfaceShellConfinement\(rest\); )?return (\w+)\(/g)) {
      for (const alias of match[1]!.matchAll(/"([a-z-]+)"/g)) dispatch.set(alias[1]!, match[2]!);
    }
    // Each of these reaches the chat runtime, whose `readCodeWorkerSpendFlags` is the spend reader: chat directly,
    // continue through chat, repl in each task turn through continue, mailbox-run and daemon in each delivery's chat run.
    const reaches = new Set(["codeWorkerChat", "codeWorkerContinue", "runCodeWorkerRepl", "codeWorkerMailboxRun", "codeWorkerDaemon"]);
    expect([...dispatch].filter(([, run]) => reaches.has(run)).map(([alias]) => alias).sort()).toEqual(Object.values(SPEND_READERS).flat().sort());
    expect([...dispatch].filter(([, run]) => !reaches.has(run)).map(([alias]) => alias).sort()).toEqual([...NO_SPEND_READER_ALIASES].sort());
    // The REPL's slash commands, from its dispatch: every `command === "x"` but fresh, which runs a task.
    const repl = readFileSync(path.join(SRC, "code-worker-repl-command.ts"), "utf8");
    const slash = repl.slice(repl.indexOf("async function codeWorkerReplRunSlashCommand"), repl.indexOf("Unknown REPL command"));
    const named = new Set([...slash.matchAll(/command === "([a-z?]+)"/g)].map((match) => match[1]!));
    named.delete("fresh");
    expect([...named].sort()).toEqual([...REPL_SLASH_COMMANDS, ...REPL_HELP].sort());
    // Help is dispatched before any argument check, in the CLI and in the REPL, so it never refuses.
    const cliHelp = body.indexOf('command === "help"');
    expect(cliHelp).toBeGreaterThan(-1);
    expect(cliHelp).toBeLessThan(body.indexOf("codeWorkerSubcommandArgumentProblem("));
    const replHelp = slash.indexOf('command === "help" || command === "?"');
    expect(replHelp).toBeGreaterThan(-1);
    expect(replHelp).toBeLessThan(slash.indexOf("codeWorkerSpendFlagIn("));
    expect(replHelp).toBeLessThan(slash.indexOf("codeWorkerEqualsFormProblem("));
  });

  it("/exit and /quit end the REPL whatever follows; an argument after them is refused, named only if it is a flag, and the session exits 1", async () => {
    for (const command of ["exit", "quit"]) {
      // Alone: the REPL ends, with no turn and exit 0, as before.
      expect(await replSession(`/${command}\n/status\n`)).toEqual({ exit: 0, stoppedReason: "operator_exit", turns: [] });
      // With a --spend-* argument, or any flag: the REPL ends (the /status after it never runs), and the turn names the flag.
      for (const given of ["--spend-max-usd=5", "--spend-max-usd 5", "--spend-bogus=1", "--now", '--now "unbalanced']) {
        // A name the CLI does not declare is its position, the slash command being argument 1.
        const flag = given === "--spend-bogus=1" ? unrecognised(2) : given.split(/[ =]/)[0]!;
        expect(await replSession(`/${command} ${given}\n/status\n`)).toEqual({
          exit: 1,
          stoppedReason: "operator_exit",
          turns: [[command, 2, `/${command} takes no argument: the REPL ended without reading ${flag}.`]]
        });
      }
      // A word that is not a flag is not repeated: it may be anything, a secret included.
      const secretShaped = ["sk", "live", "0123456789abcdef"].join("-");
      const ended = await replSession(`/${command} ${secretShaped}\n/status\n`);
      expect(ended).toEqual({
        exit: 1,
        stoppedReason: "operator_exit",
        turns: [[command, 2, `/${command} takes no argument: the REPL ended without reading the text after it (not a flag, not shown).`]]
      });
      expect(JSON.stringify(ended)).not.toContain(secretShaped);
      // An open quote ends the REPL the same way, with the turn and the session packet: only the
      // first word is looked at, so nothing can throw. At 1cfc693f6 the REPL threw "Unclosed quote ...", repeating
      // the text, and wrote no packet.
      for (const given of ['"unbalanced', '"x', `"${secretShaped}`]) {
        const quoted = await replSession(`/${command} ${given}\n/status\n`);
        expect(quoted, given).toEqual({
          exit: 1,
          stoppedReason: "operator_exit",
          turns: [[command, 2, `/${command} takes no argument: the REPL ended without reading the text after it (not a flag, not shown).`]]
        });
        if (given !== '"x') expect(JSON.stringify(quoted)).not.toContain(given.slice(1));
      }
    }
  });

  it("a REPL slash command refuses the --flag=value form the same way, and the REPL goes on", async () => {
    const stdin = new PassThrough();
    const out: string[] = [];
    const running = codeWorkerCommand(["repl", "--sandbox-root", work, "--json"], {
      stdin: stdin as unknown as NodeJS.ReadStream,
      stdout: { write: (value: string) => (out.push(value), true) } as unknown as NodeJS.WriteStream,
      env: { HOME: root, OMEGA_HOME: path.join(root, ".omega"), OMEGA_NO_UPDATE_CHECK: "1" },
      cwd: root
    });
    stdin.end("/status --recent=3\n/eval latest --minimum-score=0.9\n/exit\n");
    // The session exits 1 because two of its turns failed; it read all three lines.
    expect(await running).toBe(1);
    const session = JSON.parse(out.join("")) as { turns: { command: string; exitCode: number; content: string }[] };
    expect(session.turns.map((turn) => [turn.command, turn.exitCode, turn.content])).toEqual([
      ["status", 1, equalsFormError("--recent")],
      ["eval", 1, equalsFormError("--minimum-score")]
    ]);
  });

  it("/fresh <task> reads its whole text as the task, by design, so --name=value in it is task text", async () => {
    const stdin = new PassThrough();
    const out: string[] = [];
    const running = codeWorkerCommand(["repl", "--sandbox-root", work, "--json", "--provider", "echo"], {
      stdin: stdin as unknown as NodeJS.ReadStream,
      stdout: { write: (value: string) => (out.push(value), true) } as unknown as NodeJS.WriteStream,
      env: { HOME: root, OMEGA_HOME: path.join(root, ".omega"), OMEGA_NO_UPDATE_CHECK: "1" },
      cwd: root
    });
    stdin.end("/fresh fix the --model=x flag\n/exit\n");
    expect(await running).toBe(0);
    const session = JSON.parse(out.join("")) as { turns: { command: string; exitCode: number; content: string; taskPreview?: string }[] };
    expect(session.turns.map((turn) => [turn.command, turn.exitCode, turn.taskPreview, turn.content])).toEqual([
      ["fresh", 0, "fix the --model=x flag", "Echo: fix the --model=x flag"]
    ]);
  });

  it("--project beside a task is not read, and the task still runs, as in 1.9.0; its = form is refused as every other", async () => {
    // Only the telemetry switch of `omega dev` and `omega serve` reads --project; code-worker declares it to name it.
    const plain = await outcome(echoChat("chat"));
    const named = await outcome(echoChat("chat", "--project", "x"));
    expect([plain.exit, named.exit]).toEqual([0, 0]);
    expect((JSON.parse(named.out) as { content: string }).content).toBe((JSON.parse(plain.out) as { content: string }).content);
    expect((await outcome(echoChat("chat", "--project=x"))).error).toBe(equalsFormError("--project"));
  });
});
