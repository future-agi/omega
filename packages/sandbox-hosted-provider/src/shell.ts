/**
 * @module shell
 *
 * Pure helpers shared by both hosted providers: POSIX quoting, the command wrapper, lexical path
 * confinement and glob matching. The wrapper is why `exec` has the same behaviour on every service:
 * Daytona's execute call has no stdin field and one merged output stream, so the wrapper feeds stdin
 * from a file, runs the program under `timeout`, writes stdout and stderr to separate files and
 * prints them back base64-framed with a random nonce. User output never touches the framing.
 */
import { SandboxError, isProviderCredentialEnvName } from "@omega/core";

/** Quote one word for a POSIX shell. */
export function shq(value: string): string {
  return `'${regExpReplace(value, /'/g, `'\\''`)}'`;
}

const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

const DANGEROUS_ENV_KEYS: ReadonlySet<string> = new Set([
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "LD_AUDIT",
  "NODE_OPTIONS",
  "NODE_TLS_REJECT_UNAUTHORIZED",
  "PYTHONPATH",
  "PYTHONSTARTUP",
  "PYTHONHOME",
  "BASH_ENV",
  "ENV",
  "PROMPT_COMMAND",
  "SHELLOPTS",
  "PS4",
  "IFS",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "FTP_PROXY",
  "PERL5OPT",
  "PERL5LIB",
  "RUBYOPT",
  "RUBYLIB",
  "ZDOTDIR",
  "CDPATH",
  "GLOBIGNORE"
]);

const DANGEROUS_ENV_PREFIXES: readonly string[] = ["LD_", "DYLD_"];

const SENSITIVE_CREDENTIAL_PREFIXES: readonly string[] = [
  "AWS_",
  "ANTHROPIC_",
  "OPENAI_",
  "E2B_",
  "DAYTONA_",
  "MODAL_",
  "FUTUREAGI_",
  "GOOGLE_",
  "AZURE_",
  "GCP_",
  "STRIPE_",
  "GH_",
  "GITHUB_",
  "NPM_",
  "GITLAB_",
  "HF_",
  "OMEGA_MANAGED_",
  "FI_",
  "NEON_"
];

const SENSITIVE_CREDENTIAL_SUFFIXES: readonly string[] = [
  "_KEY",
  "_TOKEN",
  "_SECRET",
  "_PASSWORD",
  "_PASSWD",
  "_CREDENTIAL",
  "_CREDENTIALS",
  "_AUTH"
];

const SENSITIVE_CREDENTIAL_EXACT: ReadonlySet<string> = new Set([
  "DATABASE_URL",
  "REDIS_URL",
  "POSTGRES_URL",
  "POSTGRESQL_URL",
  "MONGO_URI",
  "MONGODB_URI",
  "DOCKER_AUTH_CONFIG",
  "KUBECONFIG"
]);

/** True when `key` is a dangerous loader, shell, runtime, or proxy override variable (case-insensitive). */
export function isDangerousEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  if (DANGEROUS_ENV_KEYS.has(upper)) return true;
  return DANGEROUS_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

/** True when `key` names a host/provider credential that must never be passed through to a sandbox. */
export function isSensitiveHostCredentialEnvName(key: string): boolean {
  if (isProviderCredentialEnvName(key)) return true;
  const upper = key.toUpperCase();
  if (SENSITIVE_CREDENTIAL_EXACT.has(upper)) return true;
  if (SENSITIVE_CREDENTIAL_PREFIXES.some((prefix) => upper.startsWith(prefix))) return true;
  return SENSITIVE_CREDENTIAL_SUFFIXES.some((suffix) => upper.endsWith(suffix));
}

/** Reject an env name that is not a plain identifier or that targets a dangerous loader/shell/runtime/proxy variable. */
export function assertEnvKey(key: string): void {
  if (!regExpTest(ENV_KEY, key)) {
    throw new SandboxError("invalid_command", `Invalid environment variable name: ${JSON.stringify(key)}`);
  }
  if (isDangerousEnvKey(key)) {
    throw new SandboxError("invalid_command", `Disallowed environment variable name: ${JSON.stringify(key)}`);
  }
}

/** Lexically resolve `input` against the absolute POSIX `root`; throw `path_escape` if it leaves it or contains control/NUL bytes. */
export function resolveInside(root: string, input: string): string {
  if (typeof input !== "string" || input.length === 0 || input.includes("\0") || input.includes("\n") || input.includes("\r")) {
    throw new SandboxError("path_escape", `Invalid sandbox path: ${JSON.stringify(input)}`);
  }
  const normalizedRoot = root.replace(/\/+$/u, "") || "/";
  const segments: string[] = [];
  for (const part of (input.startsWith("/") ? input : `${normalizedRoot}/${input}`).split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (segments.length === 0) throw new SandboxError("path_escape", `Sandbox path escapes workspace root: ${input}`);
      segments.pop();
    } else {
      segments.push(part);
    }
  }
  const resolved = `/${segments.join("/")}`;
  if (resolved !== normalizedRoot && !resolved.startsWith(normalizedRoot === "/" ? "/" : `${normalizedRoot}/`)) {
    throw new SandboxError("path_escape", `Sandbox path escapes workspace root: ${input}`);
  }
  return resolved;
}

/** Match a workspace-relative path against a `*` / `**` / `?` glob. */
export function globToRegExp(pattern: string): RegExp {
  let out = "";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        i += 1;
        if (pattern[i + 1] === "/") {
          i += 1;
          out += "(?:.*/)?"; // '**/' is any number of directories, including none
        } else {
          out += ".*"; // a bare '**' is anything, across segments
        }
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else {
      out += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${out}$`);
}

/** Inputs to {@link buildExecScript}. */
export interface ExecScriptInput {
  readonly nonce: string;
  readonly rootDir: string;
  readonly cwd: string;
  readonly argv: readonly string[];
  /** Whole seconds the program may run; the wrapper kills it after this. */
  readonly timeoutSec: number;
  readonly outputCapBytes: number;
  /** Inline stdin as base64, or the path of an uploaded stdin file, or nothing. */
  readonly stdin?: { readonly base64: string } | { readonly path: string };
}

/** The decoded result of one wrapped run. */
export interface ParsedExec {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly stdoutBytes: number;
  readonly stderrBytes: number;
  /** The wrapper refused: the cwd resolved outside the workspace root. */
  readonly escaped: boolean;
}

/** Build the wrapper script for one command. Nothing secret goes in it: env travels separately. */
export function buildExecScript(input: ExecScriptInput): string {
  const { nonce, rootDir, cwd, argv, timeoutSec, outputCapBytes } = input, stdin = Object.hasOwn(input, "stdin") ? input.stdin : undefined; // never Object.prototype's
  const feed =
    stdin === undefined
      ? ": >\"$D/in\""
      : "base64" in stdin
        ? `printf '%s' ${shq(stdin.base64)} | base64 -d >"$D/in"`
        : `cp ${shq(stdin.path)} "$D/in"; rm -f ${shq(stdin.path)}`;
  const cap = Math.max(1, Math.floor(outputCapBytes));
  const secs = Math.max(1, Math.ceil(timeoutSec));
  const cmd = argv.map(shq).join(" ");
  return [
    "D=$(mktemp -d 2>/dev/null) || { D=/tmp/omega-" + nonce + "; mkdir -p \"$D\"; }",
    'trap \'rm -rf "$D"\' EXIT INT TERM HUP',
    feed,
    `R=$(readlink -f -- ${shq(rootDir)} 2>/dev/null) || R=${shq(rootDir)}`,
    `cd ${shq(cwd)} 2>"$D/err" || { printf '%s:EXIT:126\\n' ${shq(nonce)}; exit 0; }`,
    `case "$(pwd -P)" in "$R"|"$R"/*) : ;; *) printf '%s:ESCAPE\\n' ${shq(nonce)}; exit 0 ;; esac`,
    "if command -v timeout >/dev/null 2>&1; then",
    `  timeout -k 2 ${secs} ${cmd} <"$D/in" >"$D/out" 2>"$D/err"`,
    "  c=$?",
    "else",
    `  (${cmd}) <"$D/in" >"$D/out" 2>"$D/err" &`,
    "  _pid=$!",
    `  (trap 'kill "$sp" 2>/dev/null; exit 0' TERM INT; sleep ${secs} </dev/null >/dev/null 2>&1 & sp=$!; wait "$sp" 2>/dev/null; kill -TERM "$_pid" 2>/dev/null; sleep 2 </dev/null >/dev/null 2>&1 & sp=$!; wait "$sp" 2>/dev/null; kill -KILL "$_pid" 2>/dev/null; : >"$D/to") </dev/null >/dev/null 2>&1 &`,
    "  _wd=$!",
    '  wait "$_pid"',
    "  c=$?",
    '  kill "$_wd" 2>/dev/null; wait "$_wd" 2>/dev/null',
    '  if [ -f "$D/to" ]; then c=124; fi',
    "fi",
    `printf '\\n%s:EXIT:%s\\n' ${shq(nonce)} "$c"`,
    `printf '%s:OUTSIZE:%s\\n' ${shq(nonce)} "$(wc -c <"$D/out" | tr -d ' ')"`,
    `printf '%s:ERRSIZE:%s\\n' ${shq(nonce)} "$(wc -c <"$D/err" | tr -d ' ')"`,
    `printf '%s:OUT:' ${shq(nonce)}; head -c ${cap} "$D/out" | base64 | tr -d '\\n'; printf '\\n'`,
    `printf '%s:ERR:' ${shq(nonce)}; head -c ${cap} "$D/err" | base64 | tr -d '\\n'; printf '\\n'`
  ].join("\n");
}

/**
 * Decode a base64 byte slice cleanly as UTF-8, dropping any trailing incomplete multi-byte UTF-8
 * sequence that `head -c` may have cut mid-character so callers never receive spurious U+FFFD bytes.
 */
function decodeUtf8CompletePrefix(raw: Buffer): string {
  let end = raw.length;
  // Walk back at most 3 bytes if the slice ends in an incomplete multi-byte UTF-8 sequence.
  if (end > 0) {
    let leadIdx = end - 1;
    let contCount = 0;
    while (leadIdx >= 0 && contCount < 3 && (raw[leadIdx]! & 0xc0) === 0x80) {
      leadIdx -= 1;
      contCount += 1;
    }
    if (leadIdx >= 0) {
      const lead = raw[leadIdx]!;
      const expectedLen =
        (lead & 0x80) === 0 ? 1
          : (lead & 0xe0) === 0xc0 ? 2
            : (lead & 0xf0) === 0xe0 ? 3
              : (lead & 0xf8) === 0xf0 ? 4
                : 1;
      const actualLen = end - leadIdx;
      if (actualLen < expectedLen) {
        end = leadIdx;
      }
    }
  }
  return new TextDecoder().decode(raw.subarray(0, end));
}

/**
 * Truncate a string to at most `maxBytes` UTF-8 bytes without splitting any multi-byte UTF-8
 * character or UTF-16 surrogate pair.
 */
export function truncateUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const raw = Buffer.from(text, "utf8");
  if (raw.length <= maxBytes) return text;
  return decodeUtf8CompletePrefix(raw.subarray(0, maxBytes));
}

/** Decode the wrapper's framed output. Returns undefined when the framing is absent (the wrapper itself failed). */
export function parseExecOutput(nonce: string, output: string): ParsedExec | undefined {
  if (output.includes(`${nonce}:ESCAPE`)) {
    return { exitCode: 126, stdout: "", stderr: "", stdoutBytes: 0, stderrBytes: 0, escaped: true };
  }
  const field = (name: string): string | undefined => {
    const match = regExpExec(new RegExp(`^${nonce}:${name}:(.*)$`, "m"), output);
    return match === null ? undefined : match[1];
  };
  const exit = field("EXIT");
  if (exit === undefined) return undefined;
  const decode = (b64: string | undefined): string =>
    b64 === undefined || b64.length === 0 ? "" : decodeUtf8CompletePrefix(Buffer.from(b64, "base64"));
  return {
    exitCode: Number.parseInt(exit, 10),
    stdout: decode(field("OUT")),
    stderr: decode(field("ERR")),
    stdoutBytes: Number.parseInt(field("OUTSIZE") ?? "0", 10) || 0,
    stderrBytes: Number.parseInt(field("ERRSIZE") ?? "0", 10) || 0,
    escaped: false
  };
}

const SIGNAL_NAMES: Readonly<Record<number, string>> = { 1: "SIGHUP", 2: "SIGINT", 3: "SIGQUIT", 6: "SIGABRT", 9: "SIGKILL", 11: "SIGSEGV", 13: "SIGPIPE", 15: "SIGTERM" };

/** The signal a shell exit status above 128 stands for, when it is a common one. */
export function signalFromExit(exitCode: number): string | undefined {
  return exitCode > 128 ? SIGNAL_NAMES[exitCode - 128] : undefined;
}
// P-POLL B2 close-out (R57-1): the quoting, env-name and framing checks above call the RegExp methods own-fields.ts
// captured at load (this package's copy of the per-package helper file).
import { regExpExec, regExpReplace, regExpTest } from "./own-fields.js";
