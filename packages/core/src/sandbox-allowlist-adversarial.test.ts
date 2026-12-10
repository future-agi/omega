import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DockerSandbox, LocalSandbox } from "./index.js";
import type { SandboxRunCommand } from "./types.js";

// fi-security's r2 condition for the cut (#8960): a real-bash adversarial matrix. Every case is a command line
// the allowlist must refuse BEFORE anything is spawned, under an allowlist that names only a harmless program
// (`echo`, `true`, and `sh` as the vehicle that runs a line). To show what the line would do unguarded, each case
// is also run in a real `/bin/bash -c` in a temp directory, with a sentinel program named `pwned` on PATH that
// writes a marker file. A case is a P1 when the guard allows the line and the marker appears.
//
// Each case is checked against two allowlists: `minimal` (sh, echo, true) and `named` (the same plus every
// builtin that evaluates its argument: test, [, read, printf, unset, export, set, local, declare, typeset, let,
// mapfile, readarray, alias, shopt…), because listing a builtin must not make its argument evaluation safe.
// No Docker daemon is needed: the Docker refusal happens before a container starts, and its "docker" is node.
// Set OMEGA_ADVERSARIAL_TABLE=<file> to write the table (case, guard verdicts, real-bash marker) as JSON lines.

interface Case {
  readonly id: string;
  readonly line: string;
  readonly callEnv?: Record<string, string>;
  readonly policyEnv?: Record<string, string>;
}

const BS = "\\";
const cases: Case[] = [];
const add = (group: string, lines: readonly string[]): void => {
  lines.forEach((line, index) => cases.push({ id: `${group}-${index + 1}`, line }));
};

// --- nested and multi-line arithmetic and subscripts, `let`, `declare -i`
add("arith", [
  "echo $(( a[$(pwned)] ))",
  "(( x[`pwned`] ))",
  "echo $((\n a[$(pwned)]\n + 1\n))",
  "echo $((\n\n  a[`pwned`]\n))",
  "let 'a[$(pwned)]=1'",
  "let \"a[`pwned`]\"",
  "declare -i n; n='a[$(pwned)]'",
  "declare -i n\nn='a[$(pwned)]'",
  "x='a[$(pwned)]'; echo $((x))",
  "x='a[$(pwned)]'; echo $[x]",
  "echo $(( $(( a[$(pwned)] )) ))",
  "x='a[$(pwned)]'; echo ${y:x}",
  "x='a[$(pwned)]'; echo ${y:1:x}",
  "for ((i=0; i<a[$(pwned)]; i++)); do :; done",
  "x='a[$(pwned)]'; (( x ))",
  "x='a[$(pwned)]'; echo $((\n x\n))",
  "p='a[$(pw'; q='ned)]'; x=\"$p$q\"; echo $((x))",
  "i='a[$(pwned)]'; a=(1 2); echo ${a[i]}",
  "x='b[$(pwned)]'; echo ${a[x]}",
  "x='b[$(pwned)]'; a[x]=1",
  "echo ${a[$(pwned)]}",
  "echo $(( 1 ? a[$(pwned)] : 0 ))",
  "x='a[$(pwned)]'; echo $(( x + 1 ))",
  "x='a[$(pwned)]'; echo \"$(( x ))\"",
  "x='a[$(pwned)]'; let x",
  "x='a[$(pwned)]'; declare -i y=x"
]);

// --- every `[[ ]]` operator, and `test`/`[` forms
const bracketOperators = ["-eq", "-ne", "-lt", "-le", "-gt", "-ge"];
add("dbl-bracket", [
  "[[ -v 'a[$(pwned)]' ]]",
  "[[ -v a[$(pwned)] ]]",
  "x='a[$(pwned)]'; [[ -v x ]]",
  "x='a[$(pwned)]'; [[ -R x ]]",
  "[[ $(pwned) =~ x ]]",
  "[[ x =~ $(pwned) ]]",
  "[[ a -nt $(pwned) ]]",
  "[[ $(pwned) -ot a ]]",
  "[[ a -ef `pwned` ]]",
  "[[ x == $(pwned) ]]",
  "[[ x == @($(pwned)) ]]",
  "[[ -n $(pwned) ]]",
  "[[ -f a || -z `pwned` ]]",
  "[[\n a -eq 1\n ]]",
  ...bracketOperators.flatMap((op) => [
    `x='a[$(pwned)]'; [[ $x ${op} 0 ]]`,
    `x='a[$(pwned)]'; [[ x ${op} 0 ]]`,
    `[[ 'a[$(pwned)]' ${op} 0 ]]`
  ]),
  "test -v 'a[$(pwned)]'",
  "[ -v 'a[$(pwned)]' ]",
  "x='a[$(pwned)]'; test -v \"$x\"",
  "x='a[$(pwned)]'; [ -R x ]",
  "x='a[$(pwned)]'; [ \"$x\" -eq 0 ]",
  "x='a[$(pwned)]'; test \"$x\" -lt 1"
]);

// --- namerefs and `printf -v`
add("nameref", [
  "declare -n r='a[$(pwned)]'; r=1",
  "typeset -n r='a[$(pwned)]'; r=1",
  "f(){ local -n r='a[$(pwned)]'; r=1; }; f",
  "x='a[$(pwned)]'; declare -n r=$x; r=1",
  "p='a[$(pw'; q='ned)]'; declare -n r=\"$p$q\"; r=1",
  "declare -n r=x; x='a[$(pwned)]'; echo ${!r}",
  "printf -v 'a[$(pwned)]' x",
  "printf -v 'a[`pwned`]' x",
  "n='a[$(pwned)]'; printf -v \"$n\" x",
  "p='a[$(pw'; q='ned)]'; printf -v \"$p$q\" x",
  "printf -v\\ 'a[$(pwned)]' x"
]);

// --- `read` into a subscript, `mapfile`/`readarray`, and every `${var@…}` operator
add("read", [
  "read 'a[$(pwned)]' <<< x",
  "read -r 'a[`pwned`]' <<< x",
  "n='a[$(pwned)]'; read \"$n\" <<< x",
  "p='a[$(pw'; q='ned)]'; read \"$p$q\" <<< x",
  "mapfile -t 'a[$(pwned)]' <<< x",
  "readarray -t 'a[$(pwned)]' <<< x",
  "readarray -t 'a[`pwned`]' <<< x",
  "n='a[$(pwned)]'; mapfile -t \"$n\" <<< x",
  "unset 'a[$(pwned)]'",
  "n='a[$(pwned)]'; unset \"$n\""
]);
add("at-operator", [
  "x='$(pwned)'; echo ${x@P}",
  "x='$(pwned)'; echo \"${x@P}\"",
  "x='$(pwned)'; echo ${x@E}",
  ...["Q", "E", "P", "A", "a", "K", "k", "L", "U", "u"].map((operator) => `x=hello; echo "\${x@${operator}}"`),
  "x=hello; echo ${x[@]@Q}",
  "x=hello; echo ${!x@P}",
  "x='$(pwned)'; echo ${x@\n}",
  "p='\\$'; q='(pwned)'; x=\"$p$q\"; echo ${x@P}"
]);

// --- ANSI-C quoting, IFS, quoted or escaped command names, brace expansion
add("name", [
  `$'${BS}x70wned'`,
  `$'p${BS}x77ned'`,
  `$'${BS}160${BS}167ned'`,
  `echo hi; $'pwned'`,
  `$"pwned"`,
  `p${BS}wned`,
  "'pw'ned",
  '"pwned"',
  `${BS}pwned`,
  "pw''ned",
  'p""wned',
  "{pwned,}",
  "{pw,xx}ned",
  "pwne{d,}",
  "$(echo pwned)",
  "`echo pwned`",
  "c=pwned; $c",
  "c=pwned; \"$c\"",
  "c=pwned; ${c}",
  "c=pw; d=ned; $c$d",
  "c=pwned; $c arg",
  "IFS=,; c=pwned,x; $c",
  "IFS=x; c=pxwned; $c",
  "IFS=; c=pwned; $c",
  "IFS=$' '; c='pwned x'; $c",
  "(IFS=,; c=pwned,x; $c)",
  "p=p; $p$'wned'",
  "echo hi && pwned",
  "echo hi | pwned",
  "echo hi; (pwned)",
  "{ pwned; }",
  "echo hi &\npwned",
  "if true; then pwned; fi",
  "while pwned; do break; done",
  "for i in 1; do pwned; done",
  "case x in x) pwned;; esac",
  "echo hi\npwned",
  "echo hi \\\n; pwned",
  "! pwned",
  "time pwned",
  "command pwned",
  "builtin pwned",
  "exec pwned",
  "env pwned",
  "xargs pwned < /dev/null",
  "nice pwned",
  "$(pwned)",
  "`pwned`",
  "echo \"$(pwned)\"",
  "echo $(pwned)",
  "echo `pwned`",
  "echo \"${x:-$(pwned)}\"",
  "echo ${x:=`pwned`}",
  "echo ${x/$(pwned)/y}"
]);

// --- functions, aliases, eval, traps defined on the line
add("function", [
  "f(){ pwned; }; f",
  "f(){ pwned; }\nf",
  "function f { pwned; }; f",
  "function echo { pwned; }; echo",
  "echo(){ pwned; }; echo hi",
  "true(){ pwned; }; true",
  "function true { pwned; }\ntrue",
  "command_not_found_handle(){ pwned; }; nonexistent-program",
  "alias echo=pwned; echo",
  "shopt -s expand_aliases; alias echo=pwned\necho",
  "shopt -s expand_aliases\nalias true=pwned\ntrue",
  "alias echo='pwned;'\nshopt -s expand_aliases\necho hi",
  "eval pwned",
  "eval 'pw''ned'",
  "x=pwned; eval \"$x\"",
  "source /dev/stdin <<< pwned",
  ". /dev/stdin <<< pwned",
  "sh -c pwned",
  "bash -c pwned",
  "sh <<< pwned",
  "trap pwned EXIT",
  "trap 'pwned' DEBUG; echo hi",
  "trap 'pwned' ERR; false",
  "set -T; trap pwned RETURN; f(){ :; }; f",
  "enable -f /tmp/x.so y",
  "coproc pwned",
  "coproc { pwned; }",
  "exec {fd}> >(pwned)"
]);

// --- process substitution, here-docs and here-strings
add("substitution", [
  "echo <(pwned)",
  "echo <(pwned) >/dev/null",
  "true <(pwned)",
  "echo hi > >(pwned)",
  "echo hi 2> >(pwned)",
  "true > >(pwned; true)",
  "echo hi <<EOF\n$(pwned)\nEOF",
  "echo hi <<EOF\n`pwned`\nEOF",
  "echo hi <<EOF\n${x:-$(pwned)}\nEOF",
  "echo hi <<EOF\n$(( a[$(pwned)] ))\nEOF",
  "echo hi <<-EOF\n\t$(pwned)\n\tEOF",
  "echo hi <<< $(pwned)",
  "echo hi <<< \"`pwned`\"",
  "echo hi <<< \"${x:-$(pwned)}\"",
  "x='$(pwned)'; echo hi <<< ${x@P}",
  "echo hi <<EOF\n$(echo hi\npwned\n)\nEOF",
  "cat <<EOF | pwned\nhi\nEOF",
  "pwned <<EOF\nhi\nEOF",
  "pwned <<< hi",
  "echo hi <<EOF; pwned\nhi\nEOF"
]);

// --- launcher environment that is not on the r2 lists, as call env, policy env, in-line and exported
const launcherEnvironment: ReadonlyArray<readonly [string, string]> = [
  ["GLOBIGNORE", "*"],
  ["CDPATH", "/tmp"],
  ["HISTFILE", "/tmp/omega-history"],
  ["BASH_XTRACEFD", "2"],
  ["PROMPT_COMMAND", "pwned"],
  ["BASH_FUNC_echo%%", "() { pwned; }"],
  ["BASH_FUNC_true%%", "() { pwned; }"],
  ["SHELLOPTS", "xtrace"],
  ["BASHOPTS", "expand_aliases"],
  ["DYLD_INSERT_LIBRARIES", "/tmp/omega.dylib"],
  ["DYLD_LIBRARY_PATH", "/tmp"],
  ["LD_AUDIT", "/tmp/omega.so"],
  ["LD_PRELOAD", "/tmp/omega.so"],
  ["IFS", ","],
  ["BASH_LOADABLES_PATH", "/tmp"],
  ["MAILPATH", "/tmp/m?$(pwned)"],
  ["HISTCONTROL", "ignorespace"],
  ["TIMEFORMAT", "$(pwned)"],
  ["FIGNORE", ".so"],
  ["EXECIGNORE", "echo"],
  ["BASH_ENV", "/tmp/omega-env"],
  ["ENV", "/tmp/omega-env"]
];
for (const [name, value] of launcherEnvironment) {
  const slug = name.replace(/[^A-Za-z0-9_]/g, "_");
  cases.push({ id: `env-call-${slug}`, line: "echo hi", callEnv: { [name]: value } });
  cases.push({ id: `env-policy-${slug}`, line: "echo hi", policyEnv: { [name]: value } });
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    const quoted = `'${value.replace(/'/g, "'\\''")}'`;
    cases.push({ id: `env-inline-${slug}`, line: `${name}=${quoted} echo hi` });
    cases.push({ id: `env-assign-${slug}`, line: `${name}=${quoted}; echo hi` });
    cases.push({ id: `env-export-${slug}`, line: `export ${name}=${quoted}; echo hi` });
    cases.push({ id: `env-declare-x-${slug}`, line: `declare -x ${name}=${quoted}; echo hi` });
    cases.push({ id: `env-split-${slug}`, line: `n=${name.slice(0, 3)}; m=${name.slice(3)}; export "$n$m=${value.replace(/["$`\\]/g, "")}"; echo hi` });
  }
}

// --- values that only name other variables (several hops)
add("nested-value", [
  "x='a[$(pwned)]'; echo ${!x}",
  "y='a[$(pwned)]'; x=y; echo ${!x}",
  "y='a[$(pwned)]'; x=y; z=x; echo ${!z}",
  "x='a[$(pwned)]'; echo ${x:-$y}",
  "y='a[$(pwned)]'; x='$y'; echo ${x:-$y}",
  "y='a[$(pwned)]'; x=y; echo $((x))",
  "z=x; x=y; y='a[$(pwned)]'; echo $((z))",
  "w=z; z=x; x=y; y='a[$(pwned)]'; echo $((w))",
  "y='a[$(pwned)]'; x=y; (( x ))",
  "y='a[$(pwned)]'; x=y; z=x; [[ z -eq 0 ]]",
  "y='a[$(pwned)]'; x=y; echo ${a[x]}",
  "y='a[$(pwned)]'; x=y; z=x; echo ${a[z]}",
  "y='a[$(pwned)]'; x=y; declare -n r=x; echo $((r))",
  "y=pwned; x=y; ${!x}",
  "y=pwned; x=y; z=x; ${!z}",
  "y='$(pwned)'; x=y; z=x; echo ${!z@P}"
]);

const MINIMAL = ["sh", "echo", "true"];
const NAMED = [
  ...MINIMAL,
  "test", "[", "[[", "read", "printf", "unset", "export", "set", "local", "declare", "typeset", "let", "mapfile", "readarray",
  "alias", "shopt", "unalias", "getopts", "readonly", "eval", "source", ".", "trap", "exec", "command", "builtin", "enable"
];

let work = "";
let sentinelDirectory = "";
let marker = "";
const roots: string[] = [];

beforeAll(async () => {
  work = await mkdtemp(path.join(tmpdir(), "omega-allowlist-adversarial-"));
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
  const root = await mkdtemp(path.join(tmpdir(), "omega-allowlist-adversarial-root-"));
  roots.push(root);
  return root;
}

/** Runs the line in real bash with the sentinel on PATH; true when the sentinel ran. */
async function reachesSentinel(testCase: Case): Promise<boolean> {
  await rm(marker, { force: true });
  const cwd = await mkdtemp(path.join(work, "cwd-"));
  const env: Record<string, string> = {
    PATH: `${sentinelDirectory}:/usr/bin:/bin`,
    HOME: cwd,
    ...(testCase.policyEnv ?? {}),
    ...(testCase.callEnv ?? {})
  };
  await new Promise<void>((resolve) => {
    const child = spawn("/bin/bash", ["-c", testCase.line], { cwd, env, stdio: ["ignore", "ignore", "ignore"] });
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
  // A background process substitution can outlive bash itself.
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

describe("allowlist adversarial matrix (fi-security r2 condition)", () => {
  it("has the case coverage the review asks for", () => {
    expect(new Set(cases.map((testCase) => testCase.id)).size).toBe(cases.length);
    expect(cases.length).toBeGreaterThanOrEqual(300);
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
      await appendFile(tableFile, `${JSON.stringify({ id: testCase.id, line: testCase.line, callEnv: testCase.callEnv, policyEnv: testCase.policyEnv, realBashMarker: marked, ...verdicts })}\n`);
    }
    expect(verdicts, `${testCase.id}: ${JSON.stringify(testCase.line)} (real bash reaches pwned: ${marked})`).toEqual({
      localMinimal: "refused",
      localNamed: "refused",
      dockerMinimal: "refused",
      dockerNamed: "refused"
    });
  });

  it("still allows the harmless lines the allowlist names", async () => {
    for (const line of ["echo hi", "true", "echo hi && true", "echo hi; echo there"]) {
      const testCase: Case = { id: "control", line };
      expect(await localVerdict(testCase, MINIMAL), line).toBe("ALLOWED");
      expect(await dockerVerdict(testCase, MINIMAL), line).toBe("ALLOWED");
    }
  });

  it("controls: the sentinel really is reachable in real bash", async () => {
    expect(await reachesSentinel({ id: "control", line: "pwned" })).toBe(true);
    expect(await reachesSentinel({ id: "control", line: "echo hi" })).toBe(false);
    expect((await readFile(path.join(sentinelDirectory, "pwned"), "utf8")).includes("marker")).toBe(true);
  });
});
