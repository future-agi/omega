// `omega deploy env pull`: write a live deployment's settings to a local dotenv file (vercel's `env pull`). It makes the read
// `env list` makes (GET the deployment) and keeps the live revision's setting values as NAME=value lines; a secret
// reference is a name in the workspace's vault whose value cannot be read back, so it is listed as a comment and never
// given a value. A name listed as a secret reference is a secret even when the settings also hold a value for it. The
// file is created with mode 0600 and moved into place whole (temporary file, then a link or a rename); an existing file
// is replaced only with --yes. Values go into the file only: not into the text result, the JSON, an error or a log.
// Quoting (env-file-quoting.ts) reads back unchanged through --env-file and expands nothing when a shell sources the file.
import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, linkSync, lstatSync, openSync, renameSync, unlinkSync, writeSync } from "node:fs";
import path from "node:path";
import { createDeployOutputRedactor, type DeployOutputRedactor } from "./deploy-connection-output.js";
import type { DeployArgs, DeployCommandIo } from "./deploy-command.js";
import { DeployConfirmationRequired } from "./deploy-confirmation.js";
import { managementFailure, managementName, openManagementSession, type DeploymentClientFactory } from "./deploy-list.js";
import { quoteEnvValue } from "./env-file-quoting.js";
import { ownField, regExpTest } from "./own-fields.js";

/**
 * A pull asked for wrongly (a usage error, exit 2 in deploy-command: nothing is read or requested). It is not a
 * confirmation refusal, so a profile connection adds no profile line to it.
 */
export class DeployEnvPullUsageError extends Error {}

/** The words after a secret's name: its value lives in the vault and is never read back. */
const SECRET_NOTE = "(secret on the deployment; its value cannot be read back)";

/** An environment variable name, the only kind of name a line of the file is written for. */
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;

/** Link failures that mean the file system has no hard links: only then is the file moved into place by a rename. */
const NO_HARD_LINKS: readonly string[] = ["EPERM", "ENOTSUP", "EXDEV"];

/** One `NAME=value` line: bare, single-quoted, or double-quoted with escapes (env-file-quoting.ts). */
export function dotenvLine(name: string, value: string): string {
  return `${name}=${quoteEnvValue(value)}`;
}

/** The whole file: a header naming the deployment, the control-plane host and the time, then the variables, then the secrets. */
export function dotenvText(deployment: string, revision: number, host: string, at: Date, variables: Readonly<Record<string, string>>, secrets: readonly string[]): string {
  const names = Object.keys(variables).sort();
  return [
    `# Settings of deployment ${deployment} (live revision ${revision}), pulled from ${host} at ${at.toISOString()}.`,
    ...names.map((name) => dotenvLine(name, variables[name]!)),
    ...secrets.map((name) => `# ${name}=  ${SECRET_NOTE}`),
    ""
  ].join("\n");
}

function errorCode(error: unknown): unknown {
  return error !== null && typeof error === "object" ? ownField(error as { code?: unknown }, "code") : undefined;
}

function alreadyExists(file: string): DeployConfirmationRequired {
  return new DeployConfirmationRequired(`${file} already exists. Repeat with --yes to replace it.`);
}

/** Write `text` to `file` (0600) all at once: a temporary file beside it, then a rename (replace) or a link (create only). */
function writeWhole(file: string, text: string, replace: boolean): void {
  const temporary = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`);
  const descriptor = openSync(temporary, "wx", 0o600);
  try {
    try { writeSync(descriptor, text); fsyncSync(descriptor); } finally { closeSync(descriptor); }
    if (replace) renameSync(temporary, file);
    else {
      try { linkSync(temporary, file); } catch (error) {
        const code = errorCode(error);
        if (code === "EEXIST") throw alreadyExists(file);
        if (typeof code !== "string" || !NO_HARD_LINKS.includes(code)) throw error;
        // A file system without hard links: the file was checked absent above, so move the temporary file into place.
        if (exists(file)) throw alreadyExists(file);
        renameSync(temporary, file);
        return;
      }
      try { unlinkSync(temporary); } catch { /* the file is in place; only the extra name remains */ }
    }
  } catch (error) {
    try { unlinkSync(temporary); } catch { /* already moved or never made */ }
    throw error;
  }
}

/** Whether `file` is there (a link or a directory counts), without following a link. */
function exists(file: string): boolean {
  try { lstatSync(file); return true; } catch (error) {
    if (errorCode(error) === "ENOENT") return false;
    throw error;
  }
}

function isDirectory(file: string): boolean {
  try { return lstatSync(file).isDirectory(); } catch { return false; }
}

/** The file a pull writes, refused when it is a directory, or when it exists and --yes was not given. */
function pullFile(parsed: DeployArgs, name: string): string {
  const file = ownField(parsed, "out") ?? path.resolve(process.cwd(), `.env.${name}`);
  if (isDirectory(file)) throw new Error(`${file} is a directory; --out names the file to write.`);
  if (ownField(parsed, "yes") !== true && exists(file)) throw alreadyExists(file);
  return file;
}

/**
 * For `omega deploy env pull` only: refuse its file (a directory, or an existing file without --yes) before any credential
 * is read. A profile connection calls it before reading the profile token; any other command passes through.
 */
export function refuseExistingPullFile(parsed: unknown): void {
  if (ownField(parsed, "action") !== "env" || ownField(parsed, "envAction") !== "pull") return;
  pullFile(parsed as DeployArgs, managementName(parsed as DeployArgs));
}

export async function pullEnv(parsed: DeployArgs, io: DeployCommandIo, output: DeployOutputRedactor = createDeployOutputRedactor(), connect?: DeploymentClientFactory): Promise<number> {
  const name = managementName(parsed);
  // Before the token is read or any request is made: an existing file is replaced only on request.
  const file = pullFile(parsed, name);
  const replace = ownField(parsed, "yes") === true;
  const session = openManagementSession(parsed, io, output, connect);
  const client = session.client;
  if (client.envSettings === undefined) throw new Error("This deployments client cannot read settings.");
  let settings: Awaited<ReturnType<NonNullable<typeof client.envSettings>>>;
  try {
    const found = await session.find(name);
    settings = await client.envSettings(found.id);
  } catch (error) {
    throw managementFailure(error, parsed);
  }
  if (settings.liveRevision === null) {
    io.printError(session.safe(`${name} has no live revision; nothing serves its settings yet.`));
    return 1;
  }
  // A name listed as a secret reference is a secret: a value the settings hold for it is never copied.
  const secrets = [...new Set(settings.secretRefs)].sort();
  const variables: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const key of Object.keys(settings.env)) {
    if (secrets.includes(key)) continue;
    const value = ownField(settings.env, key);
    // Checked for any client: a name or value that could not be written as one line is refused, never repeated.
    if (!regExpTest(ENV_NAME, key) || typeof value !== "string") throw new Error("The control plane answered a setting that is not NAME=text; nothing was written.");
    variables[key] = value;
  }
  if (!secrets.every((secret) => regExpTest(ENV_NAME, secret))) throw new Error("The control plane answered a secret reference that is not a NAME; nothing was written.");
  // The header names the deployment as --name gave it (checked), never as the control plane spelled it.
  const host = new URL(ownField(parsed, "controlPlane")!).host;
  const text = dotenvText(name, settings.liveRevision, host, new Date(), variables, secrets);
  try { writeWhole(file, text, replace); } catch (error) {
    if (error instanceof DeployConfirmationRequired) throw error;
    const code = errorCode(error);
    io.printError(session.safe(`Could not write ${file} (${typeof code === "string" ? code : "unknown error"}); nothing was written.`));
    return 1;
  }
  const names = Object.keys(variables).sort();
  // Names and counts only: no value reaches the result.
  session.emit({
    deployment: { id: settings.id, name }, file,
    variables: { count: names.length, names }, secrets: { count: secrets.length, names: secrets }
  }, [`Wrote ${names.length} variables (${secrets.length} secrets listed without values) to ${file}.`]);
  return 0;
}
