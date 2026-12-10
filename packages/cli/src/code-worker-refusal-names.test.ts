import { createHash } from "node:crypto";
import { createOmegaCodeWorkerReplSession } from "@omega/core";
// Lead rulings 244 and 287 (release blockers: a credential could land on disk).
//
// (1) Every refusal and notice of `omega code-worker` and of its REPL names a flag by a name the CLI declares only,
// never by any part of its value. Each row gives a secret-shaped value (a key in the style of an Anthropic API key, a
// 40-character token, a 40-character hex token, a JWT, a lowercase UUID and a passphrase of lowercase words, all
// built here from constants) to a flag in four forms: glued to a quoted value (`--api-key"<v>"`), the `=` form, the
// space-separated form, and one token with no separator (`--api-key<v>`). In each, no 6-character substring of the
// value reaches raw standard output, standard error, a thrown error, a turn or the `--repl-out` session packet on disk;
// only independently verified SHA-derived session identity digits are checked by their exact derivation instead,
// and the flag is still named: a value glued with no separator is told apart from a name `omega code-worker` declares
// (code-worker-declared-flags.ts). Lead rulings 273 and 287: a flag name or command word it does not declare is never
// shown, not one character of it, whatever ends it; the refusal says "an unrecognised option" and its position in the
// argument list (the subcommand, or the REPL's slash command, is argument 1), or names the declared command the text is
// glued to. The Claude Code route's `--permission-mode` refusal does not repeat the mode either.
//
// (2) A slash command line with an unclosed quote gives a turn with exit code 2 that shows no part of the line, the
// REPL goes on, and the session packet is written. Before this commit the REPL threw "Unclosed quote in generated
// command: <line>", repeating the line on standard error, and wrote no packet.
//
// No model is called: the native code worker runs the offline echo provider, and the Claude Code route is refused
// before it would start Claude Code (no `claude` is on PATH).
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { codeWorkerCommand } from "./code-worker-command.js";

const SRC = path.dirname(fileURLToPath(import.meta.url));
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const HEX = "0123456789abcdef";
const LETTERS = "abcdefghijklmnopqrstuvwxyz";
/** `length` characters of `alphabet`, stepping by `step`: secret-shaped, but built here, never a literal. */
const fill = (length: number, step: number, alphabet = ALPHABET): string =>
  Array.from({ length }, (_, index) => alphabet[(index * step + 7) % alphabet.length]).join("");
const base64url = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url");

const SECRETS: Record<string, string> = {
  "an sk-ant- style key": ["sk", "ant", "api03", `${fill(40, 7)}_${fill(30, 11)}-${fill(23, 13)}AA`].join("-"),
  "a 40-character token": fill(40, 17),
  "a 40-character hex token": fill(40, 7, HEX),
  "a JWT": [base64url({ alg: "HS256", typ: "JWT" }), base64url({ sub: "omega-refusal-test", iat: 1 }), fill(43, 19)].join("."),
  // Lowercase words of letters and digits of at most 16 characters joined by `-`: shaped like a flag name, so only the
  // CLI's own vocabulary tells it apart from one (verify of 8d1d027f4, HIGH-1 and MEDIUM-1).
  "a lowercase UUID": [fill(8, 3, HEX), fill(4, 5, HEX), fill(4, 7, HEX), fill(4, 9, HEX), fill(12, 11, HEX)].join("-"),
  // Lowercase words of letters only joined by `-`: shaped exactly like a flag name or a command word, so only the
  // CLI's own vocabulary may be shown (final re-check of 416d6e089, LOW-2; lead ruling 287).
  "a passphrase of lowercase words": [fill(7, 3, LETTERS), fill(6, 5, LETTERS), fill(8, 7, LETTERS), fill(6, 11, LETTERS)].join("-")
};
const PASSPHRASE = SECRETS["a passphrase of lowercase words"]!;

type Form = "quoted" | "equals" | "space" | "glued";
const FORMS: readonly Form[] = ["quoted", "equals", "space", "glued"];
/** The flag and the value as arguments: a quoted value glued to the name is one argument, quotes included. */
function given(flag: string, value: string, form: Form): string[] {
  if (form === "quoted") return [`${flag}"${value}"`];
  if (form === "equals") return [`${flag}=${value}`];
  if (form === "space") return [flag, value];
  return [`${flag}${value}`];
}
const ROWS = Object.entries(SECRETS).flatMap(([secret, value]) => FORMS.map((form) => ({ secret, value, form })));

/** How a refusal names the declared `flag` given in `form`: the name, or the name and a note when text is glued to it. */
function named(flag: string, form: Form): string {
  return form === "quoted" || form === "glued" ? `${flag} with text glued to it (not shown)` : flag;
}
/** How a refusal names a flag it cannot name: by its position, the subcommand being argument 1. */
const unrecognised = (position: number): string => `an unrecognised option (argument ${position})`;

/** Canonical SHA-256 input, matching delegated-work.ts's stableFingerprint/stableStringify. */
function canonicalReplShape(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalReplShape).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalReplShape((value as Record<string, unknown>)[key] ?? null)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * A session fingerprint is SHA-256(canonical shape), and its default ID contains the first 16 hex digits
 * (core/delegated-work.ts, createOmegaCodeWorkerReplSession). Random paths and timestamps change the shape:
 * its digest can coincidentally contain a six-character window of the fixed hex credential fixture.
 * Verify BOTH complete derivations before removing only those computed hex digits from the window check.
 * Every raw field, field name, ID prefix and surrounding byte stays checked. Noncanonical output is left intact.
 */
function withVerifiedReplDigests(text: string): string {
  let packet: unknown;
  try { packet = JSON.parse(text); } catch { return text; }
  if (packet === null || typeof packet !== "object" || Array.isArray(packet)) return text;
  const record = packet as Record<string, unknown>;
  if (record.protocol !== "omega-code-worker-repl-session/v0" || record.action !== "code-worker.repl") return text;
  const { fingerprint, replSessionId, ...shape } = record;
  const derived = createHash("sha256").update(canonicalReplShape(shape)).digest("hex");
  const prefix = "code-worker-repl-session-";
  expect(fingerprint === derived, "REPL fingerprint must equal SHA-256 of its complete canonical shape").toBe(true);
  expect(replSessionId === `${prefix}${derived.slice(0, 16)}`, "REPL ID must equal its documented fingerprint derivation").toBe(true);
  // Require byte-identical serialization before substituting; never normalize away raw output.
  for (const indent of [undefined, 2]) {
    const serialized = JSON.stringify(record, null, indent);
    if (text.trim() === serialized) {
      const start = text.indexOf(serialized);
      return text.slice(0, start) + JSON.stringify({ ...record, fingerprint: "", replSessionId: prefix }, null, indent) + text.slice(start + serialized.length);
    }
  }
  return text;
}

/** No credential window in any raw output; computed REPL digests must prove their exact derivation first. */
function expectNotShown(texts: readonly (string | undefined)[], value: string, label: string): void {
  const all = texts.filter((text): text is string => text !== undefined).map(withVerifiedReplDigests).join("\n");
  for (let index = 0; index + 6 <= value.length; index += 1) {
    const part = value.slice(index, index + 6);
    expect(all.includes(part), `${label}: shows ${JSON.stringify(part)}`).toBe(false);
  }
}

let root: string;
let work: string;
let empty: string;

beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-code-worker-refusal-names-"));
  work = path.join(root, "work");
  empty = path.join(root, "empty-path");
  mkdirSync(work);
  mkdirSync(empty);
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function env(): NodeJS.ProcessEnv {
  return { PATH: empty, HOME: root, OMEGA_HOME: path.join(root, ".omega"), OMEGA_BRAIN_DIR: path.join(root, ".omega-brain"), OMEGA_NO_UPDATE_CHECK: "1" };
}

interface Ended {
  readonly exit?: number;
  readonly error?: string;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs `omega code-worker <args>` with `stdin`: its exit code or thrown message, standard output and standard error. */
async function run(args: readonly string[], stdin?: string): Promise<Ended> {
  const out: string[] = [];
  const err: string[] = [];
  const write = process.stderr.write;
  process.stderr.write = ((chunk: string | Uint8Array) => (err.push(String(chunk)), true)) as typeof process.stderr.write;
  try {
    const input = new PassThrough();
    const running = codeWorkerCommand(args, {
      stdin: input as unknown as NodeJS.ReadStream,
      stdout: { write: (value: string) => (out.push(value), true) } as unknown as NodeJS.WriteStream,
      env: env(),
      cwd: root
    });
    input.end(stdin ?? "");
    return await running.then(
      (exit) => ({ exit, stdout: out.join(""), stderr: err.join("") }),
      (caught: unknown) => ({ error: (caught as Error).message, stdout: out.join(""), stderr: err.join("") })
    );
  } finally {
    process.stderr.write = write;
  }
}

interface Session extends Ended {
  /** The `--repl-out` file as written, or undefined when none was. */
  readonly packet?: string;
  readonly turns: [string, number, string][];
}

let sessions = 0;
/** One REPL session (`--json` unless `text`) over `lines`, with `--repl-out` to a fresh file. */
async function repl(lines: readonly string[], options: { readonly text?: boolean; readonly args?: readonly string[] } = {}): Promise<Session> {
  sessions += 1;
  const out = path.join(root, `session-${sessions}.json`);
  const ended = await run(["repl", "--sandbox-root", work, ...(options.text === true ? [] : ["--json"]), "--repl-out", out, ...(options.args ?? [])], `${lines.join("\n")}\n`);
  const packet = existsSync(out) ? readFileSync(out, "utf8") : undefined;
  const parsed = packet !== undefined ? JSON.parse(packet) as { turns: { command: string; exitCode: number; content: string }[] } : undefined;
  return { ...ended, ...(packet !== undefined ? { packet } : {}), turns: parsed?.turns.map((turn): [string, number, string] => [turn.command, turn.exitCode, turn.content]) ?? [] };
}

function texts(ended: Ended | Session): (string | undefined)[] {
  return [ended.stdout, ended.stderr, ended.error, "packet" in ended ? ended.packet : undefined];
}

const UNREAD_SPEND = (where: string, flag: string): string =>
  `${where} does not read ${flag}: only omega code-worker chat, continue, repl (in its task turns), mailbox-run ` +
  "and daemon (in each delivery they run) read a --spend-* flag. Nothing was run.";
const EQUALS_FORM = (flag: string): string =>
  `omega code-worker does not read ${flag}=<value>: give ${flag} and its value as two arguments (${flag} <value>), ` +
  `or ${flag} alone if it takes no value.`;
const EQUALS_FORM_UNNAMED = (position: number): string =>
  `omega code-worker does not read ${unrecognised(position)} in the --name=value form: give each flag and its value as two arguments (--name <value>).`;
const UNDECLARED_SPEND = (flag: string): string =>
  `omega code-worker does not honor ${flag}: it is not a member of the --spend-* family this runtime reads ` +
  "(--spend-max-tokens, --spend-max-usd, --spend-default-ceiling, --spend-input-per-million-usd, " +
  "--spend-output-per-million-usd, --spend-warn). A spend flag this runtime cannot read is refused, not accepted: " +
  "an unreadable ceiling is no ceiling.";
const NOT_SHOWN = "(the value given is not shown)";
/** The REPL's refusal of a word glued to `/status` (lead ruling 287: its position and the declared part, never the text). */
const GLUED_TO_STATUS = "Unknown REPL command: /status with text glued to it (not shown). Try /help.";
const echoChat = (...extra: string[]): string[] => ["chat", "--provider", "echo", "--task", "say hi", "--sandbox-root", work, "--json", "--no-memory", ...extra];

describe("lead ruling 244 (1): a refusal names a flag by its flag-name prefix, never by any part of its value", () => {
  it("the name a refusal may show: a declared flag-name prefix, only where it can be told apart from a value", async () => {
    // Loaded here, so the rest of this file runs (and shows what it shows) on a tree without the module.
    const { codeWorkerArgumentPosition, codeWorkerCommandForMessage, codeWorkerFlagForMessage, codeWorkerGluedDeclaredFlag, codeWorkerShownCommandName,
      codeWorkerShownEnvName, codeWorkerShownFlagName, codeWorkerUnrecognisedOption } = await import("./code-worker-refusal-names.js");
    const uuid = SECRETS["a lowercase UUID"]!;
    const shown = (tokens: readonly string[]) => tokens.map((token) => [token, codeWorkerShownFlagName(token)]);
    // A declared name, alone or ended by =, a quote or a space.
    const named = ["--api-key", "--api-key=x", '--api-key"x"', "--api-key'x'", "--api-key x", "--spend-max-usd="];
    expect(shown(named)).toEqual(named.map((token) => [token, /^--[a-z-]+/.exec(token)![0]]));
    // A value glued with no separator, and any name the CLI does not declare, whatever ends it and whatever its shape
    // (lead ruling 287: lowercase letter-words, a short flag, one that runs on from a declared name): nothing is shown.
    // At 416d6e089 an undeclared name of lowercase letter-words ended by =, a quote or a space was, and a short flag.
    const hidden = [
      "--spend-bogus=1", "--spend-=5", "--spend-bogus'x'", "--spend-bogus x", `--${"ab-".repeat(20)}ab=1`,
      "--api-key.x", "--api-key_x", "--api-key/x", "--Api-key", `--api-key${fill(40, 7, HEX)}`, `--api-key${uuid}`, `--api-key${uuid}=x`,
      `--apikey${uuid}`, `--apikey${uuid}=x`, "--spend-bogus", "--spend-", "--apikey", "--spend-max-usdd=5", "--top5=1",
      `--${"ab-".repeat(21)}abc=1`, `--a-${"b".repeat(17)}=1`, "-n5", "-", "--", "x", "",
      "--spend-bogus=1", "--spend-=5", "--spend-bogus'x'", "--spend-bogus x", "-n", "-n=5", `--${"ab-".repeat(20)}ab=1`,
      `--apikey${PASSPHRASE}=x`, `--apikey${PASSPHRASE}"x"`, `--apikey${PASSPHRASE} x`, `--${PASSPHRASE}=x`
    ];
    expect(shown(hidden)).toEqual(hidden.map((token) => [token, undefined]));
    // Text glued to a declared name is named by that name; a longer name (the text goes on with -) is not.
    expect([`--api-key${uuid}`, `--api-key-env${uuid}`, "--spend-max-usdd", "--api-key_x", "--server-foo", "--apikey", `--api-key-${uuid}`].map(codeWorkerGluedDeclaredFlag))
      .toEqual(["--api-key", "--api-key-env", "--spend-max-usd", "--api-key", undefined, undefined, undefined]);
    // D1-f's signature, (token, what); every caller gives `what` as the option's position.
    const at = (position: number): string => codeWorkerUnrecognisedOption(position);
    expect(codeWorkerFlagForMessage("--api-key=x", at(2))).toBe("--api-key");
    expect(codeWorkerFlagForMessage('--api-key"x"', at(2))).toBe("--api-key with text glued to it (not shown)");
    expect(codeWorkerFlagForMessage(`--api-key${uuid}`, at(2))).toBe("--api-key with text glued to it (not shown)");
    expect(codeWorkerFlagForMessage("--api-key_x", at(2))).toBe("--api-key with text glued to it (not shown)");
    // Lead rulings 273 and 337 (2): what cannot be named is "an unrecognised option" and its position, never any part of its text.
    expect(codeWorkerFlagForMessage(`--apikey${uuid}`, at(7))).toBe("an unrecognised option (argument 7)");
    expect(codeWorkerFlagForMessage("--spend-bogus", at(3))).toBe("an unrecognised option (argument 3)");
    expect(codeWorkerFlagForMessage("--spend-bogus=1", at(12))).toBe("an unrecognised option (argument 12)");
    expect(codeWorkerFlagForMessage(`--apikey${PASSPHRASE}"x"`, at(2))).toBe("an unrecognised option (argument 2)");
    expect(codeWorkerFlagForMessage("-z", at(6))).toBe("an unrecognised option (argument 6)");
    expect([codeWorkerFlagForMessage("--bogus"), codeWorkerFlagForMessage("--api-key")]).toEqual(["an unrecognised option", "--api-key"]);
    expect([codeWorkerUnrecognisedOption(3), codeWorkerArgumentPosition(0), codeWorkerArgumentPosition(4)]).toEqual(["an unrecognised option (argument 3)", 2, 6]);
    // A command word is shown only when it is one the caller declares (the REPL passes its slash commands); a word that
    // is not, letters only among them, never is. A flag in its place is named as a flag is.
    const words = ["bogus", "status", "--api-key=x", 'status"', "status x", `x${fill(17, 7)}`, `status${uuid}`, uuid, "v2", `status${PASSPHRASE}`, PASSPHRASE, `--apikey${PASSPHRASE}=x`];
    expect(words.map((word) => codeWorkerShownCommandName(word, new Set())))
      .toEqual([undefined, undefined, "--api-key", undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined]);
    expect(words.map((word) => codeWorkerShownCommandName(word, new Set(["status"]))))
      .toEqual([undefined, "status", "--api-key", undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined]);
    // An unknown-command refusal names text glued to a declared command word by that word, unless the
    // text goes on with - (a longer word); a flag is named as a flag is, and no other word is named.
    const glued = "status with text glued to it (not shown)";
    expect(words.map((word) => codeWorkerCommandForMessage(word, new Set(["status", "help"]))))
      .toEqual([undefined, "status", "--api-key", glued, glued, undefined, glued, undefined, undefined, glued, undefined, undefined]);
    expect(["status-x", `--api-key${uuid}`, "?x", "statu", ""].map((word) => codeWorkerCommandForMessage(word, new Set(["status", "?"]))))
      .toEqual([undefined, undefined, "? with text glued to it (not shown)", undefined, undefined]);
    expect(codeWorkerCommandForMessage(`status${PASSPHRASE}`, new Set())).toBeUndefined();
    expect(["OPENAI_API_KEY", "MISSING_KEY", "lower_key", "sk-x", ""].map(codeWorkerShownEnvName))
      .toEqual(["OPENAI_API_KEY", "MISSING_KEY", undefined, undefined, undefined]);
  });

  it("the declared names hold every flag omega code-worker reads and every --name its modules spell in quotes", async () => {
    const { CODE_WORKER_DECLARED_FLAGS } = await import("./code-worker-declared-flags.js");
    const spelled = new Set<string>();
    for (const file of readdirSync(SRC).filter((name) => /^code-worker-.*\.ts$/.test(name) && !name.endsWith(".test.ts"))) {
      for (const match of readFileSync(path.join(SRC, file), "utf8").matchAll(/["'](--[a-z0-9][a-z0-9-]*)["']/g)) spelled.add(match[1]!);
    }
    // `--spend-` is the family's prefix (CODE_WORKER_SPEND_FLAG_PREFIX), not a flag.
    spelled.delete("--spend-");
    // The flags it reads: each reader call in a module code-worker-command.ts loads, as code-worker-equals-form.test.ts
    // enumerates them (the same patterns).
    const read = new Set<string>();
    const readerCall = /\b[A-Za-z]+\(\s*(?:[A-Za-z_$][\w$]*\.)*(?:args|argv|rest)\s*,\s*"(--[a-z0-9][a-z0-9-]*)"/g;
    const includesCall = /\b(?:args|argv|rest)\.(?:includes|indexOf)\(\s*"(--[a-z0-9][a-z0-9-]*)"/g;
    const listCall = /\b[A-Za-z]+\(\s*(?:[A-Za-z_$][\w$]*\.)*(?:args|argv|rest)\s*,\s*\[([^\]]*)\]/g;
    const seen = new Set<string>();
    const pending = [path.join(SRC, "code-worker-command.ts")];
    while (pending.length > 0) {
      const file = pending.pop()!;
      if (seen.has(file) || !existsSync(file)) continue;
      seen.add(file);
      // A whole `import type` / `export type` statement is erased by TypeScript and loads nothing at run time, so the walk
      // does not follow it (through one, chat/utils.ts reaches the flags of first-run-command.ts).
      const text = readFileSync(file, "utf8").replace(/^[ \t]*(?:import|export)[ \t]+type[ \t][^;]*?from[ \t]+"[^"]+";?/gm, "");
      for (const match of [...text.matchAll(readerCall), ...text.matchAll(includesCall)]) read.add(match[1]!);
      for (const match of text.matchAll(listCall)) for (const item of match[1]!.matchAll(/"(--[a-z0-9][a-z0-9-]*)"/g)) read.add(item[1]!);
      for (const match of text.matchAll(/(?:from\s+|import\(\s*)"(\.{1,2}\/[^"]+)\.js"/g)) pending.push(path.resolve(path.dirname(file), `${match[1]}.ts`));
    }
    expect(seen.size).toBeGreaterThan(100);
    const missing = [...new Set([...spelled, ...read])].filter((name) => !CODE_WORKER_DECLARED_FLAGS.has(name)).sort();
    expect(missing, "add these to code-worker-declared-flags.ts").toEqual([]);
    expect([...CODE_WORKER_DECLARED_FLAGS].filter((name) => !/^--[a-z0-9]{1,16}(?:-[a-z0-9]{1,16})*$/.test(name))).toEqual([]);
    expect(CODE_WORKER_DECLARED_FLAGS.size).toBeGreaterThan(500);
  });

  it.each(ROWS)("the REPL's /exit and /quit: $secret, $form", async ({ value, form }) => {
    for (const command of ["exit", "quit"]) {
      const session = await repl([`/${command} ${given("--api-key", value, form).join(" ")}`, "/status"]);
      expect([session.exit, session.stderr, session.turns]).toEqual([
        1,
        "",
        [[command, 2, `/${command} takes no argument: the REPL ended without reading ${named("--api-key", form)}.`]]
      ]);
      expectNotShown(texts(session), value, `/${command} ${form}`);
    }
  });

  it.each(ROWS)("the REPL's spend and = refusals, and an unknown slash command: $secret, $form", async ({ value, form }) => {
    const session = await repl([
      `/status ${given("--spend-max-usd", value, form).join(" ")}`,
      `/status ${given("--api-key", value, form).join(" ")}`,
      `/${given("--api-key", value, form).join(" ")}`,
      `/status${form === "quoted" ? `"${value}"` : value}`,
      "/exit"
    ]);
    const unknown = form === "glued" ? "Unknown REPL command (not shown: it may hold a value). Try /help." : "Unknown REPL command: /--api-key. Try /help.";
    expect([session.exit, session.error, session.stderr, session.turns.length]).toEqual([1, undefined, "", 4]);
    expect(session.turns[0]).toEqual(["status", 2, UNREAD_SPEND("/status", named("--spend-max-usd", form))]);
    // The = form is refused; in the other forms /status reads no such flag and runs.
    expect(session.turns[1]!.slice(0, 2)).toEqual(form === "equals" ? ["status", 1] : ["status", 0]);
    if (form === "equals") expect(session.turns[1]![2]).toBe(EQUALS_FORM("--api-key"));
    expect(session.turns[2]).toEqual([form === "glued" ? "unknown" : "--api-key", 1, unknown]);
    // Text glued to /status is named by its position and the declared part; at 416d6e089 these rows
    // said "Unknown REPL command (not shown: it may hold a value)", and a passphrase was shown.
    expect(session.turns[3]).toEqual(["unknown", 1, GLUED_TO_STATUS]);
    expectNotShown(texts(session), value, `REPL ${form}`);
  });

  it.each(ROWS)("omega code-worker: the spend, = and unknown-command refusals: $secret, $form", async ({ value, form }) => {
    const status = await run(["status", "--sandbox-root", work, "--json", ...given("--spend-max-usd", value, form)]);
    expect(status).toEqual({ exit: 2, stdout: "", stderr: `${UNREAD_SPEND("omega code-worker status", named("--spend-max-usd", form))}\n` });
    const equals = await run(["status", "--sandbox-root", work, "--json", ...given("--api-key", value, form)]);
    // The = form is refused; in the other forms status reads no such flag and runs.
    expect(equals.error).toBe(form === "equals" ? EQUALS_FORM("--api-key") : undefined);
    const unknown = await run(given("--api-key", value, form));
    expect(unknown.error).toBe(`Unknown code-worker command: ${form === "glued" ? unrecognised(1) : "--api-key"}`);
    for (const ended of [status, equals, unknown]) expectNotShown(texts(ended), value, `CLI ${form}`);
  });

  it.each(Object.entries(SECRETS))("the = refusal of a value that runs into the flag's name and holds an =: %s", async (_secret, value) => {
    const session = await repl([`/status --api-key"${value}=x"`, `/status --api-key${value}=x`, "/exit"]);
    expect(session.turns).toEqual([["status", 1, EQUALS_FORM("--api-key")], ["status", 1, EQUALS_FORM_UNNAMED(2)]]);
    const cli = await run(["status", "--sandbox-root", work, "--json", `--api-key${value}=x`]);
    expect(cli.error).toBe(EQUALS_FORM_UNNAMED(5));
    for (const ended of [session, cli]) expectNotShown(texts(ended), value, "= with the value before it");
  });

  it.each(ROWS)("omega code-worker chat: the spend reader's refusals: $secret, $form", async ({ value, form }) => {
    const spend = await run(echoChat(...given("--spend-max-usd", value, form)));
    expect(spend.error).toBe(form === "equals" || form === "space"
      ? `Expected numeric value for --spend-max-usd ${NOT_SHOWN}.`
      : UNDECLARED_SPEND(named("--spend-max-usd", form)));
    const another = await run(echoChat("--spend-max-usd", ...given("--api-key", value, form)));
    expect(another.error).toBe(form === "equals"
      ? "Expected a value for --spend-max-usd: --api-key reads as another flag, so it sets none."
      : `Expected a value for --spend-max-usd: ${named("--api-key", form)} reads as another flag, so it sets none.`);
    const switched = await run(echoChat(`--spend-warn=${value}`));
    expect(switched.error).toBe("--spend-warn is a switch and takes no value: write --spend-warn, not --spend-warn=<value>.");
    const nested = await run(echoChat(`--spend-max-usd=--api-key=${value}`));
    expect(nested.error).toBe("Expected a value for --spend-max-usd: the text after --spend-max-usd= reads as another flag.");
    for (const ended of [spend, another, switched, nested]) expectNotShown(texts(ended), value, `chat ${form}`);
  });

  it.each(ROWS)("omega code-worker chat --provider claude-code: the route's refusal: $secret, $form", async ({ value, form }) => {
    const route = await run(["chat", "--provider", "claude-code", "--task", "t", "--sandbox-root", work, ...given("--api-key", value, form)]);
    if (form === "equals") expect(route.error).toBe(EQUALS_FORM("--api-key"));
    else expect(route.error?.startsWith(`--provider claude-code runs Claude Code's own agent loop and cannot honour ${named("--api-key", form)}. `), route.error).toBe(true);
    expectNotShown(texts(route), value, `route ${form}`);
  });

  it.each(Object.entries(SECRETS))("a value given as its own argument is never repeated: %s", async (_secret, value) => {
    const rows: [string[], string][] = [
      [["status", "--sandbox-root", work, "--json", "--recent", value], `Expected numeric value for --recent ${NOT_SHOWN}.`],
      [echoChat("--temperature", value), `Expected numeric value for --temperature ${NOT_SHOWN}.`],
      [echoChat("--max-turns", value), `Expected numeric value for --max-turns ${NOT_SHOWN}.`],
      [["chat", "--provider", "claude-code", "--task", "t", "--sandbox-root", work, "--max-turns", value], `--max-turns must be a positive whole number ${NOT_SHOWN}.`],
      // The adapter's refusal (packages/code-worker-adapter), reached before the route looks for Claude Code.
      [["chat", "--provider", "claude-code", "--task", "t", "--sandbox-root", work, "--permission-mode", value],
        "The Claude Code permission mode given (not shown) is not one Omega runs; use default, plan, dontAsk, acceptEdits " +
          "(with --allow-accept-edits) or bypassPermissions (with --allow-bypass-permissions)."],
      [["chat", "--provider", "anthropic", "--task", "t", "--sandbox-root", work, "--no-memory", "--api-key-env", value],
        "Missing the environment variable --api-key-env names (its name is not shown, as it is not made of capital letters, digits and _). " +
          "Set it, pass --api-key-env, or run with --provider echo for a local smoke test."],
      [["repl", "--sandbox-root", work, "--save-repl-record", "--server", "http://127.0.0.1:9", "--server-api-key-env", value],
        "The environment variable --server-api-key-env names is required; its name is not shown, as it is not made of capital letters, digits and _."]
    ];
    for (const [args, message] of rows) {
      const ended = await run(args, "/exit\n");
      expect(ended.error, args.slice(0, 3).join(" ")).toBe(message);
      expectNotShown(texts(ended), value, args.slice(0, 3).join(" "));
    }
    // In the REPL a slash command that throws ends the session; the message repeats nothing.
    const session = await repl([`/status --recent ${value}`, "/exit"]);
    expect(session.error).toBe(`Expected numeric value for --recent ${NOT_SHOWN}.`);
    expectNotShown(texts(session), value, "/status --recent");
  });

  it("controls: a declared flag and an environment variable name that hold no value are still named; an unknown word is not", async () => {
    expect((await repl(["/exit --now"])).turns).toEqual([["exit", 2, "/exit takes no argument: the REPL ended without reading --now."]]);
    // At 416d6e089 a word of letters was shown ("Unknown REPL command: /bogus", command "bogus"; "Unknown code-worker
    // command: bogus"): it is the shape of a passphrase, and neither the REPL nor the CLI declares it.
    expect((await repl(["/status --spend-max-usd=5", "/bogus", "/exit"])).turns).toEqual([
      ["status", 2, UNREAD_SPEND("/status", "--spend-max-usd")],
      ["unknown", 1, "Unknown REPL command (not shown: it may hold a value). Try /help."]
    ]);
    expect((await run(["bogus"])).error).toBe("Unknown code-worker command: not shown, as it may hold a value");
    expect((await run(echoChat("--spend-max-tokens", "x"))).error).toBe(`Expected numeric value for --spend-max-tokens ${NOT_SHOWN}.`);
    expect((await run(["repl", "--sandbox-root", work, "--save-repl-record", "--server", "http://127.0.0.1:9", "--server-api-key-env", "MISSING_KEY"], "/exit\n")).error)
      .toBe("Environment variable MISSING_KEY is required by --server-api-key-env.");
    expect((await run(["chat", "--task", "t", "--sandbox-root", work, "--no-memory", "--api-key-env", "MISSING_KEY"])).error)
      .toBe("Missing MISSING_KEY. Set it, pass --api-key-env, or run with --provider echo for a local smoke test.");
  });

  it("a name omega code-worker does not declare, with nothing after it, is not shown, since a value may run into it (at 8d1d027f4 it was)", async () => {
    // The spend refusal still lists every member it reads, so the next move is to pick one of them. `echoChat`'s extra
    // arguments start at argument 10 (`chat` is argument 1).
    expect((await run(echoChat("--spend-bogus", "1"))).error).toBe(UNDECLARED_SPEND(unrecognised(10)));
    expect((await run(echoChat("--spend-", "5"))).error).toBe(UNDECLARED_SPEND(unrecognised(10)));
    expect((await run(["status", "--sandbox-root", work, "--json", "--spend-bogus", "1"])).stderr)
      .toBe(`${UNREAD_SPEND("omega code-worker status", unrecognised(5))}\n`);
    expect((await repl(["/exit --bogus"])).turns).toEqual([["exit", 2, `/exit takes no argument: the REPL ended without reading ${unrecognised(2)}.`]]);
    // Text glued to a declared name, a typo among them, is named by that name and never shown.
    expect((await run(echoChat("--spend-max-usdd", "5"))).error).toBe(UNDECLARED_SPEND("--spend-max-usd with text glued to it (not shown)"));
  });

  it.each(Object.entries(SECRETS))("a value glued with no separator to a name omega code-worker does not declare is not shown: %s", async (_secret, value) => {
    // `--apikey` is not declared and no declared name starts it, so where its name ends cannot be told.
    const session = await repl([`/status --spend-maxusd${value}`, `/apikey${value}`, `/exit --apikey${value}`]);
    expect([session.exit, session.stderr, session.turns]).toEqual([1, "", [
      ["status", 2, UNREAD_SPEND("/status", unrecognised(2))],
      ["unknown", 1, "Unknown REPL command (not shown: it may hold a value). Try /help."],
      ["exit", 2, `/exit takes no argument: the REPL ended without reading ${unrecognised(2)}.`]
    ]]);
    const route = await run(["chat", "--provider", "claude-code", "--task", "t", "--sandbox-root", work, `--apikey${value}`]);
    expect(route.error?.startsWith(`--provider claude-code runs Claude Code's own agent loop and cannot honour ${unrecognised(8)}. `), route.error).toBe(true);
    const spend = await run(echoChat(`--spend-maxusd${value}`));
    expect(spend.error).toBe(UNDECLARED_SPEND(unrecognised(10)));
    const unknown = await run([`--apikey${value}`]);
    expect(unknown.error).toBe(`Unknown code-worker command: ${unrecognised(1)}`);
    for (const ended of [session, route, spend, unknown]) expectNotShown(texts(ended), value, "undeclared glued");
  });

  it("lead ruling 287: a passphrase of lowercase words glued to an undeclared name or to a command word is never shown (re-check LOW-2's 6 rows)", async () => {
    const pass = PASSPHRASE;
    // The REPL: the = refusal and /exit's refusal of an undeclared name with the passphrase glued to it, and the
    // passphrase glued to /status, in the turns (their command fields too) and the --repl-out packet on disk.
    const lines = [`/status --apikey${pass}=x`, `/status${pass}`, `/exit --apikey${pass}"x"`];
    const turns = [
      ["status", 1, EQUALS_FORM_UNNAMED(2)],
      ["unknown", 1, GLUED_TO_STATUS],
      ["exit", 2, `/exit takes no argument: the REPL ended without reading ${unrecognised(2)}.`]
    ];
    const session = await repl(lines);
    expect([session.exit, session.error, session.stderr, session.turns]).toEqual([1, undefined, "", turns]);
    // The same lines with --out and text output, and with --jsonl: standard output and the packet.
    const out = path.join(root, "passphrase-out.json");
    const text = await run(["repl", "--sandbox-root", work, "--out", out], `${lines.join("\n")}\n`);
    const jsonl = await run(["repl", "--sandbox-root", work, "--jsonl"], `${lines.join("\n")}\n`);
    expect(JSON.parse(readFileSync(out, "utf8")).turns.map((turn: { command: string; exitCode: number; content: string }) => [turn.command, turn.exitCode, turn.content])).toEqual(turns);
    expect(jsonl.stdout.trim().split("\n").map((line) => JSON.parse(line) as { command?: string }).filter((line) => line.command !== undefined).map((line) => line.command))
      .toEqual(["status", "unknown", "exit"]);
    // omega code-worker (a thrown usage error, which the CLI prints on standard error): the = refusal, the spend
    // reader's refusal and an unknown command.
    const equals = await run(echoChat(`--apikey${pass}=x`));
    expect(equals.error).toBe(EQUALS_FORM_UNNAMED(10));
    const spend = await run(echoChat(`--spend-maxusd${pass}=1`));
    expect(spend.error).toBe(UNDECLARED_SPEND(unrecognised(10)));
    const unknown = await run([`status${pass}`]);
    expect(unknown.error).toBe("Unknown code-worker command: status with text glued to it (not shown)");
    // A word that starts with no command the CLI or the REPL declares is not named at all.
    const bare = await run([pass]);
    expect(bare.error).toBe("Unknown code-worker command: not shown, as it may hold a value");
    const words = await repl([`/${pass}`, `/exit${pass}`, "/exit"]);
    expect(words.turns).toEqual([
      ["unknown", 1, "Unknown REPL command (not shown: it may hold a value). Try /help."],
      ["unknown", 1, "Unknown REPL command: /exit with text glued to it (not shown). Try /help."]
    ]);
    for (const ended of [session, text, jsonl, equals, spend, unknown, bare, words]) expectNotShown(texts(ended), pass, "passphrase");
    expectNotShown([readFileSync(out, "utf8")], pass, "passphrase --out");
  });

  it("a quoted value of letters that holds = or a space is never shown: the REPL names the flag from where the quote opens (re-check LOW-4)", async () => {
    // Only the REPL's shown words tell a declared name from a quoted value that starts with - (mutant m3 drops them).
    const letters = [fill(7, 3, LETTERS), fill(6, 5, LETTERS)].join("-");
    const session = await repl([
      `/status --spend-maxusd"${letters}=x"`,
      `/status --spend-maxusd"${letters} x"`,
      `/status --spend-max-usd"-${letters}=x"`,
      `/status --spend-max-usd"-${letters} x"`,
      "/exit"
    ]);
    // --spend-maxusd is not a name the CLI declares, so it is not shown either (the re-check's row expected it to be,
    // under the rule of 416d6e089; lead ruling 287).
    expect(session.turns).toEqual([
      ["status", 2, UNREAD_SPEND("/status", unrecognised(2))],
      ["status", 2, UNREAD_SPEND("/status", unrecognised(2))],
      ["status", 2, UNREAD_SPEND("/status", "--spend-max-usd with text glued to it (not shown)")],
      ["status", 2, UNREAD_SPEND("/status", "--spend-max-usd with text glued to it (not shown)")]
    ]);
    expectNotShown(texts(session), letters, "quoted letters");
  });

  it("controls: the stated exceptions still name a file path or an environment variable name", async () => {
    // An error about a file a flag names names the file: --task-file's ENOENT, --claude-bin, and a file that must hold a JSON object.
    const missing = path.join(root, "no-such-task-file.txt");
    expect((await run(["chat", "--provider", "echo", "--task-file", missing, "--sandbox-root", work, "--json", "--no-memory"])).error).toContain(missing);
    const bin = path.join(root, "no-such-claude-bin");
    expect((await run(["chat", "--provider", "claude-code", "--task", "t", "--sandbox-root", work, "--claude-bin", bin])).error).toContain(`(${bin} is not an executable file)`);
    const dashboard = path.join(root, "dashboard-array.json");
    writeFileSync(dashboard, "[]\n");
    expect((await run(["proof", "--sandbox-root", work, "--json", "--benchmark-dashboard", dashboard])).error).toBe(`${dashboard} must contain a JSON object.`);
    // A name of capital letters, digits and _ given to --api-key-env or --server-api-key-env is shown.
    const name = ["OMEGA", "REFUSAL", "TEST", "KEY", "7"].join("_");
    expect((await run(["chat", "--provider", "anthropic", "--task", "t", "--sandbox-root", work, "--no-memory", "--api-key-env", name])).error)
      .toBe(`Missing ${name}. Set it, pass --api-key-env, or run with --provider echo for a local smoke test.`);
    expect((await run(["repl", "--sandbox-root", work, "--save-repl-record", "--server", "http://127.0.0.1:9", "--server-api-key-env", name], "/exit\n")).error)
      .toBe(`Environment variable ${name} is required by --server-api-key-env.`);
  });

  it("lead ruling 273: a name the CLI does not declare is not shown even when = ends it (at 416d6e089 one of lowercase words was)", async () => {
    const words = `--${"ab-".repeat(20)}ab`;
    const session = await repl([`/status ${words}=1`, `/status --correct-horse-battery=1`, "/status --top5=1", "/exit"]);
    expect(session.turns).toEqual([["status", 1, EQUALS_FORM_UNNAMED(2)], ["status", 1, EQUALS_FORM_UNNAMED(2)], ["status", 1, EQUALS_FORM_UNNAMED(2)]]);
    expect(session.packet).not.toContain("--ab-ab");
    expect(session.packet).not.toContain("horse");
    expect((await run(["status", "--sandbox-root", work, "--correct-horse-battery=1"])).error).toBe(EQUALS_FORM_UNNAMED(4));
  });

  it("lead ruling 273: an undeclared --spend-* member in the = form is an unrecognised option at its position (at 416d6e089: --spend-bogus)", async () => {
    expect((await run(echoChat("--spend-bogus=1"))).error).toBe(UNDECLARED_SPEND(unrecognised(10)));
    expect((await run(echoChat("--spend-=5"))).error).toBe(UNDECLARED_SPEND(unrecognised(10)));
  });

  it("lead ruling 273: the position counts the subcommand, or the REPL's slash command, as argument 1, and the option's text is never shown", async () => {
    const cases: [string[], string][] = [
      [["status", "--json", "--spend-bogus=1"], unrecognised(3)],
      [["status", "--sandbox-root", work, "--json", "--recent", "2", "--spend-bogus", "1"], unrecognised(7)],
      [["brief", "--spend-x"], unrecognised(2)]
    ];
    for (const [args, flag] of cases) {
      const ended = await run(args);
      expect([ended.exit, ended.stderr], args.join(" ")).toEqual([2, `${UNREAD_SPEND(`omega code-worker ${args[0]}`, flag)}\n`]);
      expect(ended.stderr).not.toMatch(/bogus|spend-x/);
    }
    const session = await repl(["/status --spend-bogus=1", "/status --json --spend-bogus=1", "/proof --json --json --top5=1", "/exit --json --bogus"]);
    expect(session.turns).toEqual([
      ["status", 2, UNREAD_SPEND("/status", unrecognised(2))],
      ["status", 2, UNREAD_SPEND("/status", unrecognised(3))],
      ["proof", 1, EQUALS_FORM_UNNAMED(4)],
      ["exit", 2, "/exit takes no argument: the REPL ended without reading --json."]
    ]);
    expect(session.packet).not.toMatch(/bogus|top5/);
    // The Claude Code route counts from `chat` too; an undeclared short flag is not named either.
    const route = await run(["chat", "--provider", "claude-code", "--task", "t", "--bogus"]);
    expect(route.error?.startsWith(`--provider claude-code runs Claude Code's own agent loop and cannot honour ${unrecognised(6)}. `), route.error).toBe(true);
    const short = await run(["chat", "--provider", "claude-code", "--task", "t", "-z"]);
    expect(short.error?.startsWith(`--provider claude-code runs Claude Code's own agent loop and cannot honour ${unrecognised(6)}. `), short.error).toBe(true);
  });

  it("no message in packages/cli/src/code-worker-*.ts interpolates an argument as typed or a value after its flag", () => {
    // The behaviour rows above reach most of these messages; this guard covers the copies of `numberArg` they do not.
    const files = readdirSync(SRC).filter((file) => /^code-worker-.*\.ts$/.test(file) && !file.endsWith(".test.ts"));
    expect(files.length).toBeGreaterThan(40);
    // `value` here is a member of CODE_WORKER_MAILBOX_RUN_CHILD_CHAT_VALUE_FLAGS, a flag name the code declares.
    const declared = new Set(["code-worker-mailbox-run-plan.ts: throw new Error(`Missing value for ${value}`);"]);
    const offending: string[] = [];
    for (const file of files) {
      for (const line of readFileSync(path.join(SRC, file), "utf8").split("\n")) {
        if (/Error\(\s*`[^`]*\$\{(?:raw|token|next|first|value|parsed|envName|apiKeyEnv|anthropicKeyEnv|JSON\.stringify\(raw\))\}/.test(line)) {
          offending.push(`${file}: ${line.trim()}`);
        }
      }
    }
    expect(offending).toEqual([...declared]);
  });

  it("lead ruling 337 (1)-(2): every caller of codeWorkerFlagForMessage gives the option's position, so no undeclared flag is named another way", () => {
    // D1-f's (token, what) signature: a caller that left out `what`, or gave another text, would name an undeclared flag
    // without its position (D1-f's callers gave "a --spend-* flag").
    const calls: string[] = [];
    for (const file of readdirSync(SRC).filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))) {
      for (const line of readFileSync(path.join(SRC, file), "utf8").split("\n")) {
        if (/codeWorkerFlagForMessage\(/.test(line) && !/export function codeWorkerFlagForMessage/.test(line)) calls.push(`${file}: ${line.trim()}`);
      }
    }
    expect(calls.length).toBe(5);
    expect(calls.filter((call) => !/codeWorkerFlagForMessage\([^,()]+(?:\[[^\]]*\])?(?: \?\? [^,()]+(?:\[[^\]]*\])?!?)?, codeWorkerUnrecognisedOption\(/.test(call))).toEqual([]);
  });
});

describe("lead ruling 244 (2): a slash command line with an unclosed quote fails its turn with exit code 2 and shows no part of the line", () => {
  const MESSAGE = "A slash command with an unclosed quote was not run, and its line is not shown: close the quote, or escape it with a backslash.";
  const HELP: [string, number, string] = ["help", 0, "Commands: /status, /brief, /eval [record], /proof [flags], /fresh <task>, /exit, /quit"];
  const secret = SECRETS["an sk-ant- style key"]!;
  // [what the title shows, the line, the command its turn records]; a title never shows the secret.
  const LINES: [string, string, string][] = [
    ...["help", "?", "status", "brief", "eval", "evaluate", "proof", "readiness", "doctor", "fresh", "bogus"]
      .map((name): [string, string, string] => [`/${name} "x`, `/${name} "x`, name === "?" ? "help" : name === "bogus" ? "unknown" : name]),
    ['/status "<secret>', `/status "${secret}`, "status"],
    ['/status --spend-max-usd "<secret>', `/status --spend-max-usd "${secret}`, "status"],
    ['/status<secret>"', `/status${secret}"`, "unknown"],
    ["/proof --api-key='<secret>", `/proof --api-key='${secret}`, "proof"]
  ];

  it.each(LINES)("%s: a turn of exit code 2, the REPL goes on, the packet is written", async (_title, line, command) => {
    const session = await repl([line, "/help", "/exit"]);
    expect([session.exit, session.error, session.stderr]).toEqual([1, undefined, ""]);
    expect(session.turns).toEqual([[command, 2, MESSAGE], HELP]);
    expect(JSON.parse(session.stdout)).toMatchObject({ status: "failed", stoppedReason: "operator_exit", failedTurns: 1 });
    expect(JSON.parse(session.packet!)).toMatchObject({ status: "failed", failedTurns: 1 });
    // The line is not repeated, as typed or JSON-escaped, and no part of a secret in it is either.
    expect(texts(session).join("\n")).not.toContain(line);
    expect(texts(session).join("\n")).not.toContain(JSON.stringify(line).slice(1, -1));
    expectNotShown(texts(session), secret, _title);
  });

  it("in text and --jsonl output too", async () => {
    const text = await repl([`/status "${secret}`, "/exit"], { text: true });
    expect([text.exit, text.error, text.stderr]).toEqual([1, undefined, ""]);
    expect(text.stdout).toContain(`${MESSAGE}\n`);
    expect(text.stdout).toContain("Code-worker REPL: failed turns=1 failed=1");
    expectNotShown(texts(text), secret, "text");
    const jsonl = await repl([`/brief '${secret}`, "/exit"], { text: true, args: ["--jsonl"] });
    expect(JSON.parse(jsonl.stdout.trim().split("\n")[0]!)).toMatchObject({ action: "code-worker.repl.turn", command: "brief", exitCode: 2, content: MESSAGE });
    expectNotShown(texts(jsonl), secret, "jsonl");
  });
});

describe("verified REPL digest window controls", () => {
  function fixture(): { packet: Record<string, unknown>; value: string } {
    // The packet is made WITHOUT any credential. Then choose a value whose first window coincides with its hash.
    // This is deterministic and guarantees the original blanket substring check fails, without a probabilistic test.
    const packet = createOmegaCodeWorkerReplSession({
      createdAt: "2000-01-01T00:00:00.000Z",
      baseDir: "/workspace",
      sessionId: "refusal-control",
      stoppedReason: "operator_exit",
      turns: [{ command: "exit", exitCode: 2, content: "/exit takes no argument." }]
    }) as unknown as Record<string, unknown>;
    const { fingerprint, replSessionId, ...raw } = packet;
    const rawText = JSON.stringify(raw);
    const hash = fingerprint as string;
    for (let i = 0; i + 6 <= hash.length; i++) {
      const value = hash.slice(i, i + 6) + fill(34, 7, HEX);
      if (Array.from({ length: value.length - 5 }, (_, n) => value.slice(n, n + 6)).every(part => !rawText.includes(part))) return { packet, value };
    }
    throw new Error("fixture must have a digest-only credential window");
  }

  it.each([undefined, 2])("accepts only a proved digest coincidence in serialization %s", (indent) => {
    const { packet, value } = fixture();
    expectNotShown([JSON.stringify(packet, null, indent)], value, "derived-only collision");
  });

  it.each(["stdout", "stderr", "error", "packet"])("still rejects an intentionally echoed value in %s", (source) => {
    const { packet, value } = fixture();
    const output = [JSON.stringify(packet), "", undefined, JSON.stringify(packet)];
    output[["stdout", "stderr", "error", "packet"].indexOf(source)] = value;
    expect(() => expectNotShown(output, value, source)).toThrow();
  });

  it.each(["content", "metadata", "field-name"])("still rejects a six-character raw echo in %s even with a valid hash", (field) => {
    const { value } = fixture();
    const window = value.slice(0, 6);
    const packet = createOmegaCodeWorkerReplSession({
      createdAt: "2000-01-01T00:00:00.000Z", baseDir: "/workspace", sessionId: "refusal-control", stoppedReason: "operator_exit",
      turns: [{ command: "exit", exitCode: 2, content: field === "content" ? window : "refused" }],
      metadata: field === "metadata" ? { fingerprint: window, replSessionId: window } : field === "field-name" ? { [window]: "raw" } : {}
    });
    expect(() => expectNotShown([JSON.stringify(packet)], value, field)).toThrow();
  });

  it.each(["fingerprint", "replSessionId"])("rejects an unproved credential-bearing %s", (field) => {
    const { packet, value } = fixture();
    expect(() => expectNotShown([JSON.stringify({ ...packet, [field]: value })], value, field)).toThrow();
  });

  it.each(["prefix", "suffix", "noncanonical"])("does not discard raw %s bytes", (kind) => {
    const { packet, value } = fixture();
    const text = JSON.stringify(packet);
    const output = kind === "prefix" ? value + text : kind === "suffix" ? text + value : JSON.stringify(packet, null, 4);
    expect(() => expectNotShown([output], value, kind)).toThrow();
  });
});



it.each(["test", "exec"] as const)("F7-R2 env-name redaction ignores replaced RegExp.prototype.%s", async (method) => {
  const { codeWorkerShownEnvName } = await import("./code-worker-refusal-names.js");
  const previous = Object.getOwnPropertyDescriptor(RegExp.prototype, method)!;
  let calls = 0;
  let answers: unknown;
  try {
    Object.defineProperty(RegExp.prototype, method, { configurable: true, writable: true, value: () => {
      calls += 1;
      return method === "test" ? true : ["invented match"];
    } });
    answers = [codeWorkerShownEnvName("VALID_NAME_2"), codeWorkerShownEnvName("lowercase words"), codeWorkerShownEnvName("A".repeat(65))];
  } finally {
    Object.defineProperty(RegExp.prototype, method, previous);
  }
  expect(answers).toEqual(["VALID_NAME_2", undefined, undefined]);
  expect(calls).toBe(0);
});
