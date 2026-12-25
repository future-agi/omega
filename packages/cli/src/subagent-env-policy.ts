import {
  LocalSandbox,
  type SubagentSessionBatchUpdater,
  type SubagentSessionRecord,
  type SubagentSessionStore,
  type SubagentSessionUpdater
} from "@omega/core";

/**
 * The host environment a CLI-launched subagent worker sees.
 *
 * By default a worker starts from a minimal environment: `PATH`, `HOME`, the temp-directory variables
 * and the locale and terminal variables below. `--pass-env NAME` (repeatable) copies one more host
 * variable; `--inherit-env` passes the whole host environment, as releases before this one did.
 * `--env KEY=value` still sets a value explicitly.
 */
export const SUBAGENT_ENV_USAGE =
  "[--inherit-env] [--pass-env NAME]... (default: only PATH, HOME, temp, locale and terminal variables reach the worker)";

const BASELINE_PASS_THROUGH = ["LANG", "LC_ALL", "LC_CTYPE", "TERM", "USER", "LOGNAME", "SHELL", "OMEGA_LOCAL_ONLY"] as const; // the last: a worker must keep local-only mode

/** A LocalSandbox rooted at `cwd` whose environment follows the flags above. */
export function subagentSandboxFromArgs(args: readonly string[], cwd: string): LocalSandbox {
  if (args.includes("--inherit-env")) {
    return new LocalSandbox({ mode: "local", root: cwd, inheritEnv: true });
  }
  const passed = valuesAfter(args, "--pass-env");
  for (const name of passed) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      throw new Error(`Invalid --pass-env value: ${environmentVariableNameForMessage(name)}. Expected an environment variable name.`);
    }
  }
  return new LocalSandbox({
    mode: "local",
    root: cwd,
    inheritEnv: false,
    secretEnv: [...BASELINE_PASS_THROUGH, ...passed]
  });
}

// A name looks secret when one of its parts (split on anything but letters and digits) ends with one
// of these words: ANTHROPIC_API_KEY, APIKEY, SECRET_KEY_BASE, npm_config__authToken. Matching the end
// of a part, not any substring, keeps out npm_package_keywords_0, MAX_TOKENS, TOKENIZERS_PARALLELISM,
// GIT_AUTHOR_NAME and NODE_TLS_REJECT_UNAUTHORIZED, whose short values are not secrets.
// Plurals count too (OPENAI_API_KEYS), except TOKENS, which would bring back MAX_TOKENS.
const SECRET_WORDS = ["KEY", "KEYS", "TOKEN", "SECRET", "SECRETS", "PASSWORD", "PASSWORDS", "PASSWD", "CREDENTIAL", "CREDENTIALS", "AUTH", "AUTHORIZATION", "COOKIE"];
// SESSION names are mostly identifiers and flags (XDG_SESSION_ID=2, CLAUDE_CODE_CHILD_SESSION=1), so
// they count only when the value is long enough to be a credential.
const WEAK_SECRET_WORDS = ["SESSION"];
const MIN_UNREACHED_SECRET_LENGTH = 8;

/** `strong` when the name looks secret, `weak` when it only ends a part with SESSION. */
export function secretEnvNameStrength(name: string): "strong" | "weak" | undefined {
  const parts = splitLiteral(regExpReplace(name.toUpperCase(), /[^A-Z0-9]+/g, " "), " ").filter((part) => part.length > 0);
  const endsWithOneOf = (words: readonly string[]) => parts.some((part) => words.some((word) => part.endsWith(word)));
  if (endsWithOneOf(SECRET_WORDS)) return "strong";
  if (endsWithOneOf(WEAK_SECRET_WORDS)) return "weak";
  return undefined;
}

/**
 * Values of host variables whose names look secret and that are long enough (8+ characters) to be a
 * credential. They are redacted from every saved session, whether or not they reached the worker.
 */
export function hostSecretValues(env: NodeJS.ProcessEnv = process.env): string[] {
  const values = new Set<string>();
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined && value.length >= MIN_UNREACHED_SECRET_LENGTH && secretEnvNameStrength(name) !== undefined) {
      values.add(value);
    }
  }
  return longestFirst(values);
}

/**
 * The values to redact from a session a command saves: every {@link hostSecretValues} entry, plus the
 * value of every variable with a secret name that reached the worker, however short. A variable reaches
 * the worker through `--inherit-env` (every host variable), `--pass-env NAME`, or `workerEnv`, the
 * command's own env (`--env KEY=value` and a manifest's `envVarRefs`).
 */
export function subagentRedactionSecrets(
  args: readonly string[],
  workerEnv: Readonly<Record<string, string>> | undefined,
  hostEnv: NodeJS.ProcessEnv = process.env
): string[] {
  const reached: Record<string, string | undefined> = args.includes("--inherit-env")
    ? { ...hostEnv }
    : Object.fromEntries(valuesAfter(args, "--pass-env").map((name) => [name, hostEnv[name]]));
  Object.assign(reached, workerEnv ?? {});
  const values = new Set(hostSecretValues(hostEnv));
  for (const [name, value] of Object.entries(reached)) {
    if (value === undefined || value.length === 0) continue;
    const strength = secretEnvNameStrength(name);
    if (strength === "strong" || (strength === "weak" && value.length >= MIN_UNREACHED_SECRET_LENGTH)) values.add(value);
  }
  return longestFirst(values);
}

/** Longest first, so a value that contains another is redacted whole. */
function longestFirst(values: ReadonlySet<string>): string[] {
  return [...values].sort((a, b) => b.length - a.length);
}

// What a session record's redaction touches, by name. Free text (the task, the worker's output, the
// error and cancel reason, and their previews) loses every secret, however short. The worker's
// command line loses only credential-length secrets, so a short value such as "1" cannot rewrite a
// flag or a path in it. Nothing else is touched: ids, timestamps, statuses, the working directory and
// `metadata` (session, supervisor, mailbox, plan and work-item ids, the workspace path) stay as saved,
// because commands look sessions up and build artifacts from them.
const SESSION_FREE_TEXT = ["task", "error", "cancelReason"] as const;
const RESULT_FREE_TEXT = ["stdout", "stderr", "summary"] as const;
const RESULT_COMMAND_LINE = ["command", "args"] as const;
const EVIDENCE_FREE_TEXT = ["taskPreview", "stdoutPreview", "stderrPreview"] as const;
const EVIDENCE_COMMAND_LINE = ["commandLine"] as const;

/**
 * {@link redactSecretValues} over the free-text fields of a session record, and over its command line
 * for secrets of 8+ characters. Ids, timestamps, paths and `metadata` are left as they are.
 */
export function redactSubagentSessionRecord(record: SubagentSessionRecord, secrets: readonly string[]): SubagentSessionRecord {
  if (secrets.length === 0) return record;
  const credentialLength = secrets.filter((secret) => secret.length >= MIN_UNREACHED_SECRET_LENGTH);
  const redactFields = <T extends object>(object: T, fields: readonly string[], values: readonly string[]): T => {
    const out = { ...object } as Record<string, unknown>;
    for (const field of fields) {
      if (out[field] !== undefined) out[field] = redactSecretValues(out[field], values);
    }
    return out as T;
  };
  let next = redactFields(record, SESSION_FREE_TEXT, secrets);
  if (record.result !== undefined) {
    let result = redactFields(record.result, RESULT_FREE_TEXT, secrets);
    result = redactFields(result, RESULT_COMMAND_LINE, credentialLength);
    if (isPlainObject(result.evidence)) {
      let evidence = redactFields(result.evidence, EVIDENCE_FREE_TEXT, secrets);
      evidence = redactFields(evidence, EVIDENCE_COMMAND_LINE, credentialLength);
      result = { ...result, evidence };
    }
    next = { ...next, result };
  }
  return next;
}

function isPlainObject(value: unknown): value is object {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Replace every occurrence of a secret value in every string inside `value`. */
export function redactSecretValues<T>(value: T, secrets: readonly string[]): T {
  if (secrets.length === 0) return value;
  const walk = (node: unknown): unknown => {
    if (typeof node === "string") {
      let out = node;
      for (const secret of secrets) if (secret.length > 0 && out.includes(secret)) out = splitLiteral(out, secret).join("[redacted]");
      return out;
    }
    if (Array.isArray(node)) return node.map(walk);
    if (node !== null && typeof node === "object") {
      return Object.fromEntries(Object.entries(node as Record<string, unknown>).map(([key, child]) => [key, walk(child)]));
    }
    return node;
  };
  return walk(value) as T;
}

/**
 * A session store that redacts secret values from every record before it is written, so a worker that
 * prints a key it could see does not leave it in `.omega/subagent-sessions.json`. Commands pass
 * {@link subagentRedactionSecrets} for the worker they start.
 */
export function redactingSubagentSessionStore(
  inner: SubagentSessionStore,
  secrets: readonly string[] = hostSecretValues()
): SubagentSessionStore {
  const redact = (record: SubagentSessionRecord): SubagentSessionRecord => redactSubagentSessionRecord(record, secrets);
  return {
    save: (record) => inner.save(redact(record)),
    update: (id, updater: SubagentSessionUpdater) => inner.update(id, (record) => redact(updater(record))),
    ...(inner.updateMany !== undefined
      ? {
          updateMany: (updater: SubagentSessionBatchUpdater) =>
            inner.updateMany!((record) => {
              const next = updater(record);
              return next === undefined ? undefined : redact(next);
            })
        }
      : {}),
    get: (id) => inner.get(id),
    list: () => inner.list()
  };
}

function valuesAfter(args: readonly string[], flag: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === flag && args[index + 1] !== undefined) values.push(args[index + 1]!);
  }
  return values;
}

// Imported last (imports are hoisted) so the line numbers above, which the docs cite, are unchanged.
import { environmentVariableNameForMessage } from "./environment-variable-name.js";

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { regExpReplace, splitLiteral } from "./own-fields.js";
