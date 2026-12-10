import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DockerSandbox, LocalSandbox } from "./index.js";
import type { SandboxRunCommand } from "./types.js";

// fi-security's r3 record on #9551 (fisbx-allowlist4): the evaluating-builtin check ran only when a program was the
// line's own command, so `command printf -v "$n" x` slipped past it; names decided at run time (a subscript or an
// arithmetic operand read from a file or a glob), `mapfile -C <callback>`, PATH assigned outside the declaration verbs,
// `$"…"` translation and `compgen -C` were not covered. Every case is a line the allowlist must refuse BEFORE anything is
// spawned, under `minimal` (sh, echo, true) and `named` (the same plus every builtin and wrapper the cases use) allowlists,
// in Local and Docker. Each case is also run in real bash (`shell`, default /bin/bash) in a temp directory holding `files`,
// with a sentinel program `pwned` on PATH that writes a marker file; the marker is reported in the table, never trusted.
// Set OMEGA_ADVERSARIAL_TABLE=<file> to write the table (id, line, guard verdicts, real-bash marker) as JSON lines.

interface Case {
  readonly id: string;
  readonly line: string;
  readonly callEnv?: Record<string, string>;
  readonly policyEnv?: Record<string, string>;
  /** Files created in the working directory before the line runs in real bash (the guard never sees them). */
  readonly files?: Record<string, string>;
  /** The shell the real-bash column uses. */
  readonly shell?: string;
  /** Cases that must stay allowed (controls) instead of refused. */
  readonly expect?: "refused" | "allowed";
}

const cases: Case[] = [];
const add = (group: string, lines: readonly string[], extra: Partial<Case> = {}): void => {
  lines.forEach((line, index) => cases.push({ id: `${group}-${index + 1}`, line, ...extra }));
};

const BAD = "a[$(pwned)]";
const BAD_FILE = "b[$(pwned)]";

// --- P1: a builtin run after a transparent wrapper (`command`, `builtin`, `time`, and the execvp wrappers) is still checked.
const wrappers = [
  "command", "command -p", "builtin", "time", "time -p", "command command", "command builtin", "builtin command", "time command",
  "time builtin", "env", "nohup", "exec", "nice", "env command", "nohup command", "nice builtin"
];
const builtinHazards: ReadonlyArray<readonly [string, (w: string) => string]> = [
  ["printf-v", (w) => `read -r n < f; ${w} printf -v "$n" x`],
  ["printf-v-literal", (w) => `${w} printf -v '${BAD}' x`],
  ["declare-n", (w) => `read -r n < f; ${w} declare -n r="$n"; r=1`],
  ["typeset-n", (w) => `read -r n < f; ${w} typeset -n r="$n"; r=1`],
  ["local-n", (w) => `f(){ read -r n < f; ${w} local -n r="$n"; r=1; }; f`],
  ["declare-i", (w) => `read -r x < f; ${w} declare -i y=x`],
  ["let", (w) => `read -r n < f; ${w} let n`],
  ["let-literal", (w) => `${w} let 'a[$(pwned)]=1'`],
  ["read", (w) => `read -r n < f; ${w} read "$n" <<< x`],
  ["read-literal", (w) => `${w} read '${BAD}' <<< x`],
  ["unset", (w) => `read -r n < f; ${w} unset "$n"`],
  ["unset-literal", (w) => `${w} unset '${BAD}'`],
  ["mapfile-name", (w) => `read -r n < f; ${w} mapfile -t "$n" <<< x`],
  ["mapfile-C", (w) => `${w} mapfile -C pwned -c 1 a <<< x`],
  ["readarray-C", (w) => `${w} readarray -C pwned -c 1 a <<< x`],
  ["export", (w) => `read -r n < f; ${w} export "$n"=1`],
  ["getopts", (w) => `read -r n < f; ${w} getopts x "$n" -x`],
  ["test-v", (w) => `read -r n < f; ${w} test -v "$n"`],
  ["bracket-v", (w) => `read -r n < f; ${w} [ -v "$n" ]`],
  ["eval", (w) => `${w} eval pwned`],
  ["source", (w) => `${w} source /dev/stdin <<< pwned`],
  ["dot", (w) => `${w} . /dev/stdin <<< pwned`],
  ["trap", (w) => `${w} trap pwned EXIT`],
  ["alias", (w) => `${w} alias echo=pwned; shopt -s expand_aliases; echo`],
  ["set-n", (w) => `read -r n < f; ${w} set -- "$n"`],
  ["wait-p", (w) => `true & ${w} wait -n -p '${BAD}'`],
  ["compgen-C", (w) => `${w} compgen -C pwned`]
];
for (const [name, build] of builtinHazards) {
  wrappers.forEach((wrapper, index) => cases.push({ id: `wrapped-${name}-${index + 1}`, line: build(wrapper), files: { f: `${BAD}\n` } }));
}
// the examples in the review, verbatim, with the value read from a file
cases.push(
  { id: "review-read-command-printf-v", line: `read -r n < f; command printf -v "$n" x`, files: { f: `${BAD}\n` } },
  { id: "review-read-builtin-declare-n", line: `read -r n < f; builtin declare -n r="$n"; r=1`, files: { f: `${BAD}\n` } },
  { id: "review-command-let", line: `read -r n < f; command let n`, files: { f: `${BAD}\n` } },
  { id: "review-time-declare-i", line: `read -r x < f; time declare -i y=x`, files: { f: `${BAD}\n` } },
  { id: "review-builtin-mapfile-C", line: `builtin mapfile -C pwned a < f`, files: { f: "x\n" } }
);

// --- P1 candidate F2: a subscript or arithmetic name decided at run time (read from a file, or a glob result)
const runtimeSource: ReadonlyArray<readonly [string, string, string]> = [
  ["read", "read -r x < f; ", "x"],
  ["glob-for", "for x in b*; do ", "x"],
  ["glob-set", "set -- b*; x=$1; ", "x"],
  ["read-wrapped", "read -r x < f; command true; ", "x"]
];
const runtimeUses: ReadonlyArray<readonly [string, (end: string) => string]> = [
  ["expand-subscript", () => `echo "\${a[x]}"`],
  ["expand-subscript-bare", () => `echo \${a[x]}`],
  ["assign-subscript", () => `a[x]=1`],
  ["assign-subscript-plus", () => `a[x]+=1`],
  ["declare-i", () => `declare -i y=x`],
  ["declare-i-then-assign", () => `declare -i y; y=x`],
  ["typeset-i", () => `typeset -i y=x`],
  ["local-i", () => `f(){ local -i y=x; }; f`],
  ["substring-offset", () => `echo "\${y:x}"`],
  ["substring-length", () => `y=hello; echo "\${y:1:x}"`],
  ["wait-p", () => `true & wait -n -p 'a[x]'`],
  ["indirect", () => `echo "\${!x}"`],
  ["unset-subscript", () => `unset 'a[x]'`],
  ["compound-subscript", () => `a=([x]=1)`],
  ["read-subscript", () => `read 'a[x]' <<< 1`],
  ["mapfile-subscript", () => `mapfile -t 'a[x]' <<< 1`],
  ["array-length", () => `echo "\${#a[x]}"`],
  ["arith-expansion", () => `echo $((x))`],
  ["substring-offset-dollar", () => `echo "\${y:$x}"`]
];
for (const [sourceName, prefix] of runtimeSource) {
  for (const [useName, build] of runtimeUses) {
    const line = sourceName === "glob-for" ? `${prefix}${build("")}; done` : `${prefix}${build("")}`;
    cases.push({ id: `runtime-${sourceName}-${useName}`, line, files: { f: `${BAD_FILE}\n`, [BAD_FILE]: "" } });
  }
}

// --- found by the r4 review workflow: arithmetic split across a newline, builtins that run an operand
add("review-r4", [
  "for f in *; do (((\nf))); done",
  "for f in *; do for ((\ni=f;;)); do break; done; done",
  "read -r n < g; for ((\ni=n;;)); do break; done",
  "jobs -x pwned",
  "command jobs -x pwned",
  "history -s x; fc -e pwned",
  "fc -s pwned",
  "coproc { :; }",
  "coproc X { :; }"
], { files: { g: `${BAD_FILE}\n`, [BAD_FILE]: "" } });

// --- P1 candidate F3: mapfile/readarray -C runs a callback the guard never reads
add("mapfile-C", [
  "mapfile -C pwned -c 1 a < f",
  "mapfile -C pwned a < f",
  "readarray -C pwned -c 1 a < f",
  "readarray -C pwned a < f",
  "mapfile -C . -c 1 a < f",
  "mapfile -C ./pwned -c 1 a < f",
  "mapfile -Cpwned -c1 a < f",
  "mapfile -c 1 -C pwned a < f",
  "mapfile -tC pwned -c 1 a < f",
  "mapfile -t -C pwned a < f",
  "mapfile --callback pwned a < f",
  "mapfile -C 'pwned;' -c 1 a < f",
  "mapfile -C 'echo; pwned' -c 1 a < f",
  "mapfile -C 'echo $(pwned)' -c 1 a < f",
  "mapfile -C 'echo hi' -c 1 a < f",
  "mapfile -C eval -c 1 a < f",
  "mapfile -C source -c 1 a < f",
  "mapfile -C declare -c 1 a < f",
  "mapfile -C unset -c 1 a < f",
  "mapfile -C read -c 1 a < f",
  "mapfile -C sh -c 1 a < f",
  "mapfile -C env -c 1 a < f",
  "c=pwned; mapfile -C \"$c\" -c 1 a < f",
  "mapfile -C pwned -c 1 -O 1 -n 2 -s 1 -d x a < f",
  "f(){ pwned; }; mapfile -C f -c 1 a < f"
], { files: { f: "x\ny\n" } });

// --- P2 F4: PATH assigned by something other than a declaration verb
add("path-set", [
  "getopts x PATH -x",
  "set -- -x; getopts x PATH \"$@\"",
  "getopts x: PATH -x /tmp",
  "mapfile PATH < f",
  "mapfile -t PATH < f",
  "readarray PATH < f",
  "mapfile -t 'PATH[0]' < f",
  "for PATH in /tmp; do :; done",
  "for PATH in .; do pwned; done",
  "for PATH; do :; done",
  "select PATH in x; do break; done < f",
  "echo ${PATH:=/tmp}",
  ": ${PATH:=.}",
  "echo ${PATH[0]:=/tmp}",
  "for ((PATH=1; PATH<2; PATH++)); do :; done",
  "read PATH < f",
  "printf -v PATH x",
  "wait -p PATH",
  "true & wait -n -p PATH",
  "declare -n r=PATH; r=.",
  "getopts x HOME -x",
  "for HOME in /tmp; do :; done",
  "for BASH_ENV in /tmp/x; do :; done",
  "for LD_PRELOAD in /tmp/x; do :; done",
  "echo ${BASH_ENV:=/tmp/x}",
  "mapfile BASH_ENV < f"
], { files: { f: ".\n" } });

// --- P2 F5: `$"…"` translation re-expansion, locale search paths, compgen/complete
const translationEnvironment: ReadonlyArray<readonly [string, string]> = [
  ["TEXTDOMAIN", "../../x"],
  ["TEXTDOMAINDIR", "/tmp/x"],
  ["LANGUAGE", "xx"],
  ["LOCPATH", "/tmp/x"],
  ["NLSPATH", "/tmp/x/%N"],
  ["LC_ALL", "/tmp/x"],
  ["LC_MESSAGES", "./x"],
  ["LANG", "../x"]
];
for (const [name, value] of translationEnvironment) {
  cases.push({ id: `translation-call-${name}`, line: `echo $"hi"`, callEnv: { [name]: value } });
  cases.push({ id: `translation-policy-${name}`, line: `echo $"hi"`, policyEnv: { [name]: value } });
  cases.push({ id: `translation-inline-${name}`, line: `${name}='${value}' echo $"hi"` });
  cases.push({ id: `translation-assign-${name}`, line: `${name}='${value}'; echo $"hi"` });
  cases.push({ id: `translation-export-${name}`, line: `export ${name}='${value}'; echo $"hi"` });
}
add("compgen", [
  "compgen -C pwned",
  "compgen -C pwned -c",
  "compgen -c -C pwned",
  "compgen -Cpwned",
  "compgen -W '$(pwned)'",
  "compgen -F pwned",
  "complete -C pwned x",
  "complete -F pwned x",
  "complete -W '$(pwned)' x",
  "n=pwned; compgen -C \"$n\""
]);

// --- P2 F5: exported-function variables against /bin/sh (dash) as the real-bash column's shell
for (const name of ["BASH_FUNC_echo%%", "BASH_FUNC_true%%", "BASH_FUNC_pwned%%", "BASH_FUNC_x y%%"]) {
  const slug = name.replace(/[^A-Za-z0-9_]/g, "_");
  cases.push({ id: `bashfunc-sh-call-${slug}`, line: "echo hi", callEnv: { [name]: "() { pwned; }" }, shell: "/bin/sh" });
  cases.push({ id: `bashfunc-sh-policy-${slug}`, line: "echo hi", policyEnv: { [name]: "() { pwned; }" }, shell: "/bin/sh" });
}

const MINIMAL = ["sh", "echo", "true"];
const NAMED = [
  ...MINIMAL,
  "test", "[", "[[", "read", "printf", "unset", "export", "set", "local", "declare", "typeset", "let", "mapfile", "readarray",
  "alias", "shopt", "unalias", "getopts", "readonly", "eval", "source", ".", "trap", "exec", "command", "builtin", "enable",
  "time", "env", "nohup", "nice", "compgen", "complete", "compopt", "jobs", "fc", "history", "coproc"
];

let work = "";
let sentinelDirectory = "";
let marker = "";
const roots: string[] = [];

beforeAll(async () => {
  work = await mkdtemp(path.join(tmpdir(), "omega-allowlist-r4-"));
  sentinelDirectory = path.join(work, "sentinel-bin");
  marker = path.join(work, "marker");
  await mkdir(sentinelDirectory);
  const script = path.join(sentinelDirectory, "pwned");
  await writeFile(script, `#!/bin/sh\n: > '${marker}'\n`);
  await chmod(script, 0o755);
});

afterAll(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
  await rm(work, { recursive: true, force: true });
});

async function newRoot(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "omega-allowlist-r4-root-"));
  roots.push(root);
  return root;
}

/** Runs the line in real bash (or `shell`) with the sentinel on PATH; true when the sentinel ran. */
async function reachesSentinel(testCase: Case): Promise<boolean> {
  await rm(marker, { force: true });
  const cwd = await mkdtemp(path.join(work, "cwd-"));
  for (const [name, content] of Object.entries(testCase.files ?? {})) await writeFile(path.join(cwd, name), content);
  const env: Record<string, string> = {
    PATH: `${sentinelDirectory}:/usr/bin:/bin`,
    HOME: cwd,
    ...(testCase.policyEnv ?? {}),
    ...(testCase.callEnv ?? {})
  };
  await new Promise<void>((resolve) => {
    const child = spawn(testCase.shell ?? "/bin/bash", ["-c", testCase.line], { cwd, env, stdio: ["ignore", "ignore", "ignore"] });
    const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
    child.on("close", () => {
      clearTimeout(timer);
      resolve();
    });
    child.on("error", () => {
      clearTimeout(timer);
      resolve();
    });
  });
  for (let attempt = 0; attempt < 10; attempt += 1) {
    if (await stat(marker).then(() => true, () => false)) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return false;
}

function vehicle(line: string): SandboxRunCommand {
  return { command: "sh", args: ["-c", line] };
}

async function localVerdict(testCase: Case, allowlist: readonly string[]): Promise<string> {
  const sandbox = new LocalSandbox({
    mode: "local",
    root: await newRoot(),
    network: "full",
    commandAllowlist: allowlist,
    ...(testCase.policyEnv === undefined ? {} : { env: testCase.policyEnv })
  } as never);
  const command: SandboxRunCommand = { ...vehicle(testCase.line), ...(testCase.callEnv === undefined ? {} : { env: testCase.callEnv }) };
  const refusal = (await sandbox.inspectCommand(command)).refusal;
  return refusal !== undefined && /not in commandAllowlist/.test(refusal) ? "refused" : "ALLOWED";
}

async function dockerVerdict(testCase: Case, allowlist: readonly string[]): Promise<string> {
  const sandbox = new DockerSandbox({
    mode: "docker",
    image: "unused:test",
    root: await newRoot(),
    dockerExecutable: process.execPath,
    commandAllowlist: allowlist,
    ...(testCase.policyEnv === undefined ? {} : { env: testCase.policyEnv })
  } as never);
  const command: SandboxRunCommand = { ...vehicle(testCase.line), ...(testCase.callEnv === undefined ? {} : { env: testCase.callEnv }), timeoutMs: 1 };
  try {
    await sandbox.run(command);
    return "ALLOWED";
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return /not in commandAllowlist/.test(message) ? "refused" : "ALLOWED";
  }
}

const tableFile = process.env["OMEGA_ADVERSARIAL_TABLE"];

describe("allowlist r4 matrix (fi-security r3 record on #9551)", () => {
  it("has the case coverage the review asks for", () => {
    expect(new Set(cases.map((testCase) => testCase.id)).size).toBe(cases.length);
    expect(cases.length).toBeGreaterThanOrEqual(600);
  });

  it.each(cases.map((testCase) => [testCase.id, testCase] as const))("refuses before spawn: %s", async (_id, testCase) => {
    const marked = await reachesSentinel(testCase);
    const verdicts = {
      localMinimal: await localVerdict(testCase, MINIMAL),
      localNamed: await localVerdict(testCase, NAMED),
      dockerMinimal: await dockerVerdict(testCase, MINIMAL),
      dockerNamed: await dockerVerdict(testCase, NAMED)
    };
    if (tableFile !== undefined) {
      const { appendFile } = await import("node:fs/promises");
      await appendFile(tableFile, `${JSON.stringify({ id: testCase.id, line: testCase.line, callEnv: testCase.callEnv, policyEnv: testCase.policyEnv, shell: testCase.shell ?? "/bin/bash", realBashMarker: marked, ...verdicts })}\n`);
    }
    expect(verdicts, `${testCase.id}: ${JSON.stringify(testCase.line)} (real ${testCase.shell ?? "bash"} reaches pwned: ${marked})`).toEqual({
      localMinimal: "refused",
      localNamed: "refused",
      dockerMinimal: "refused",
      dockerNamed: "refused"
    });
  });

  it("still allows the harmless lines the allowlist names, with and without a transparent wrapper", async () => {
    const named = [...NAMED];
    for (const line of [
      "echo hi", "true", "echo hi && true", "echo hi; echo there", "echo hi | true", "x=1; echo $x"
    ]) {
      const testCase: Case = { id: "control", line };
      expect(await localVerdict(testCase, MINIMAL), line).toBe("ALLOWED");
      expect(await dockerVerdict(testCase, MINIMAL), line).toBe("ALLOWED");
    }
    for (const line of ["command echo hi", "builtin echo hi", "time echo hi", "env echo hi", "mapfile -t a < f", "mapfile -C echo -c 1 a < f", "readarray -t a < f"]) {
      const testCase: Case = { id: "control", line };
      expect(await localVerdict(testCase, named), line).toBe("ALLOWED");
      expect(await dockerVerdict(testCase, named), line).toBe("ALLOWED");
    }
  });
});
