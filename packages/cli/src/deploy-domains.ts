// `omega deploy domains list|add|verify|remove`: a deployment's custom domains on its control plane, through the typed
// deployments client (the customer contract's listWorkspaceDeploymentDomains, addWorkspaceDeploymentDomain,
// verifyWorkspaceDeploymentDomain and removeWorkspaceDeploymentDomain). Every refusal of the arguments, a hostname the
// contract does not take and remove without --yes included, exits 2 before the token is read or any request is made.
// Each verb sends ONE request for the domain and never retries it: only add sends an Idempotency-Key (a fresh UUID, or
// --idempotency-key), and the key is printed so a failed add can be repeated without adding twice.

import { randomUUID } from "node:crypto";
import { DeploymentClientError, normalizeDeploymentHostname, type DeploymentDomain } from "@omega/agent-server";
import { createDeployOutputRedactor, type DeployOutputRedactor } from "./deploy-connection-output.js";
import { parseDeployArgsWithConnection, type DeployArgs, type DeployCommandIo } from "./deploy-command.js";
import { terminalText } from "./deploy-endpoint-output.js";
import { managementFailure, managementName, openManagementSession, type DeploymentClientFactory } from "./deploy-list.js";
import { ownField } from "./own-fields.js";
import { controlPlaneFailureNote } from "./deploy-control-plane.js";
import { DeployConfirmationRequired } from "./deploy-confirmation.js";
import { deployProfileConnectionIo, resolveDeployProfileConnection, type DeployConnectionFallback } from "./deploy-profile-connection.js";
import { ProfileTokenFileError } from "./profile-token-file.js";

// The verbs and synopses live in deploy-domains-usage.ts, which imports nothing, so help pages do not load this module.
import { VERBS, domainsUsage, deployDomainsReference, type DeployDomainsVerb } from "./deploy-domains-usage.js";
export { VERBS, domainsUsage, deployDomainsReference, type DeployDomainsVerb };
/** Connection options passed on to the shared management parser, each with a value. */
const CONNECTION_OPTIONS = ["--control-plane", "--token-file", "--region", "--target", "--name", "--timeout"];

/** The parsed form of `omega deploy domains <verb> ...`. */
export interface DeployDomainsArgs {
  readonly verb: DeployDomainsVerb;
  /** add, verify and remove: the hostname, normalized as the control plane does (lowercase ASCII, no trailing dot). */
  readonly hostname?: string | undefined;
  /** add: the Idempotency-Key to send (default: a fresh UUID). */
  readonly idempotencyKey?: string | undefined;
  /** The control plane, its token source, --name, --timeout and --json, as `omega deploy list` parses them. */
  readonly connection: DeployArgs;
}

/** A refusal of the arguments: printed, and the command exits 2 having sent nothing. */
export class DeployDomainsUsageError extends Error {}

/** The lines `omega deploy --help` prints for the domains verbs. */
export function deployDomainsHelp(): string[] {
  return [
    `  ${domainsUsage("list")}`,
    "                     a table of the deployment's custom domains: hostname, verification, certificate and the DNS record to create.",
    `  ${domainsUsage("add")}`,
    "                     claim a public DNS hostname (lowercased; no scheme, path, port, wildcard or IP address) and print the TXT",
    "                     record that proves it. One POST with an Idempotency-Key: a fresh UUID, printed, or --idempotency-key to repeat",
    "                     an add after a failure; the control plane replays its answer for 24 hours from one process's memory, and a",
    "                     restart forgets it.",
    `  ${domainsUsage("verify")}`,
    "                     check the TXT record and attach the hostname; its certificate may still be pending. Exits 1 when the record",
    "                     is not found yet, when the DNS resolver failed or when the hostname could not be attached; try again later.",
    `  ${domainsUsage("remove")}`,
    "                     detach the hostname and delete its claim; without --yes nothing is sent (exit 2). An absent domain exits 1.",
    "                     Any workspace member may list; owners and admins may add, verify and remove. No domain request is retried."
  ];
}

export function parseDeployDomainsArgs(args: readonly string[], cwd = process.cwd(), env: NodeJS.ProcessEnv = process.env): DeployDomainsArgs {
  const words = domainsWords(args);
  return { verb: words.verb, hostname: words.hostname, idempotencyKey: words.idempotencyKey, connection: domainsConnection(words, cwd, env) };
}

/** The words of `omega deploy domains <verb> ...`: every check that needs no connection, and the connection options. */
interface DomainsWords {
  readonly verb: DeployDomainsVerb;
  readonly hostname: string | undefined;
  readonly idempotencyKey: string | undefined;
  readonly yes: boolean;
  readonly connection: readonly string[];
}

function domainsWords(args: readonly string[]): DomainsWords {
  const verb = VERBS.find((item) => item === args[0]);
  if (verb === undefined) throw new DeployDomainsUsageError(`omega deploy domains takes list, add, verify or remove. ${domainsUsage()}`);
  const connection: string[] = [], seen = new Set<string>();
  let hostname: string | undefined, idempotencyKey: string | undefined, yes = false;
  for (let index = 1; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (!arg.startsWith("-")) {
      if (verb === "list" || hostname !== undefined) {
        throw new DeployDomainsUsageError(`omega deploy domains ${verb} takes ${verb === "list" ? "no hostname" : "one hostname"}. ${domainsUsage(verb)}`);
      }
      hostname = arg;
      continue;
    }
    const equals = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const flag = equals > 0 ? arg.split("=")[0]! : arg;
    if (flag !== "--json" && flag !== "--yes" && flag !== "--idempotency-key" && !CONNECTION_OPTIONS.includes(flag)) {
      throw new DeployDomainsUsageError(`Unknown omega deploy domains ${verb} option ${JSON.stringify(terminalText(flag))}. ${domainsUsage(verb)}`);
    }
    if (seen.has(flag)) throw new DeployDomainsUsageError(`${flag} is given more than once.`);
    seen.add(flag);
    if (flag === "--yes" && verb !== "remove") throw new DeployDomainsUsageError("--yes is for omega deploy domains remove.");
    if (flag === "--idempotency-key" && verb !== "add") {
      throw new DeployDomainsUsageError("--idempotency-key is for omega deploy domains add; verify and remove take no key.");
    }
    if (flag === "--json" || flag === "--yes") {
      if (equals > 0) throw new DeployDomainsUsageError(`${flag} takes no value.`);
      if (flag === "--yes") yes = true; else connection.push(flag);
      continue;
    }
    const value = equals > 0 ? arg.substring(equals + 1) : args[++index];
    // An explicit --flag=value may start with "--" (a key such as --retry-1); a following option is still no value.
    if (value === undefined || (value.startsWith("--") && equals < 0)) throw new DeployDomainsUsageError(`${flag} requires a value.`);
    if (flag === "--idempotency-key") idempotencyKey = keyText(value); else connection.push(flag, value);
  }
  if (verb !== "list" && hostname === undefined) throw new DeployDomainsUsageError(`omega deploy domains ${verb} needs the hostname. ${domainsUsage(verb)}`);
  let normalized: string | undefined;
  if (hostname !== undefined) {
    try { normalized = normalizeDeploymentHostname(hostname); }
    catch (error) { throw new DeployDomainsUsageError(error instanceof Error ? error.message : "The hostname is not a public DNS name."); }
  }
  return { verb, hostname: normalized, idempotencyKey, yes, connection };
}

/**
 * The connection, as `omega deploy list` parses it (the active profile's when `fallback` is given and nothing else
 * selects one), then --name and remove's --yes: all before any token is read. A profile-sourced refusal of remove
 * without --yes names the profile and host (resolveDeployProfileConnection adds them).
 */
function domainsConnection(words: DomainsWords, cwd: string, env: NodeJS.ProcessEnv, fallback?: DeployConnectionFallback): DeployArgs {
  let parsed: DeployArgs;
  try { parsed = parseDeployArgsWithConnection(["list", ...words.connection], cwd, env, fallback); }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new DeployDomainsUsageError(message.startsWith("omega deploy list") ? `omega deploy domains needs a control plane: ${domainsUsage(words.verb)}` : message);
  }
  if (ownField(parsed, "name") === undefined) throw new DeployDomainsUsageError(`omega deploy domains needs --name <name>, the deployment's name. ${domainsUsage(words.verb)}`);
  if (words.verb === "remove" && !words.yes) {
    throw new DeployConfirmationRequired(`omega deploy domains remove detaches ${words.hostname ?? ""} and deletes its claim; repeat with --yes to confirm.`);
  }
  return parsed;
}

function resolveDomainsConnection(words: DomainsWords, env: NodeJS.ProcessEnv) {
  return resolveDeployProfileConnection((fallback, scopedEnv) => domainsConnection(words, process.cwd(), scopedEnv, fallback), env, `domains ${words.verb}`);
}

/** An Idempotency-Key the contract takes: 1 to 256 printable ASCII characters, without spaces at either end. */
function keyText(value: string): string {
  let printable = value.length >= 1 && value.length <= 256 && value.trim() === value;
  for (let index = 0; index < value.length && printable; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 32 || code > 126) printable = false;
  }
  if (!printable) throw new DeployDomainsUsageError("--idempotency-key takes 1 to 256 printable ASCII characters, without spaces at either end.");
  return value;
}

export async function deployDomainsCommand(
  args: readonly string[], io: DeployCommandIo, output: DeployOutputRedactor = createDeployOutputRedactor(), connect?: DeploymentClientFactory
): Promise<number> {
  // The lookup note is read from the error as it was thrown, before domainFailure words it again.
  let thrown: unknown;
  try { return await runDomains(args, io, output, connect, (error) => { thrown = error; }); }
  catch (error) {
    // Any other error is printed here, so control characters never reach the terminal (the generic deploy handler masks only the bearer).
    // Masked again after the control characters go: a control character inside a credential would otherwise rejoin it.
    const safe = (text: string) => output.text(terminalText(output.text(text)));
    io.printError(safe(error instanceof Error ? error.message : String(error)));
    const note = controlPlaneFailureNote(thrown ?? error);
    if (note !== undefined) io.printError(safe(note));
    return 1;
  }
}

async function runDomains(
  args: readonly string[], io: DeployCommandIo, output: DeployOutputRedactor, connect: DeploymentClientFactory | undefined, original: (error: unknown) => void
): Promise<number> {
  let words: DomainsWords, resolved: Awaited<ReturnType<typeof resolveDomainsConnection>>;
  try { words = domainsWords(args); resolved = await resolveDomainsConnection(words, io.env); }
  catch (error) {
    if (!(error instanceof DeployDomainsUsageError || error instanceof DeployConfirmationRequired || error instanceof ProfileTokenFileError)) throw error;
    io.printError(terminalText(output.text(error.message)));
    return 2;
  }
  const parsed: DeployDomainsArgs = { verb: words.verb, hostname: words.hostname, idempotencyKey: words.idempotencyKey, connection: resolved.parsed };
  const name = managementName(parsed.connection);
  const session = openManagementSession(parsed.connection, deployProfileConnectionIo(resolved, io, output, parsed.verb !== "list"), output, connect);
  const client = session.client;
  const { domains, addDomain, verifyDomain, removeDomain } = client;
  if (domains === undefined || addDomain === undefined || verifyDomain === undefined || removeDomain === undefined) {
    throw new Error("This deployment client does not support custom domains.");
  }
  const found = await session.find(name);
  const host = parsed.hostname ?? "";
  const key = parsed.verb === "add" ? parsed.idempotencyKey ?? randomUUID() : undefined;
  try {
    switch (parsed.verb) {
      case "list": {
        const listed = await domains.call(client, found.id);
        session.emit({ deployment: { id: found.id, name }, domains: listed }, listLines(name, listed));
        return 0;
      }
      case "add": {
        const added = await addDomain.call(client, found.id, host, { idempotencyKey: key! });
        const domain = added.domain;
        const headline = domain.state === "attached" ? `${domain.hostname} is already attached to ${name}; certificate ${domain.certificate}.`
          : added.created ? `Added ${domain.hostname} to ${name}; it is pending verification.`
            : `${domain.hostname} is already claimed by ${name} and pending verification; publish the record below (it replaces an earlier one).`;
        session.emit({ deployment: { id: found.id, name }, ...added }, [headline, ...recordLines(domain, name),
          `Idempotency-Key ${added.idempotencyKey}: to repeat this add after a failure, pass --idempotency-key ${added.idempotencyKey}.`]);
        return 0;
      }
      case "verify": {
        const domain = await verifyDomain.call(client, found.id, host);
        session.emit({ deployment: { id: found.id, name }, domain }, domain.state === "attached"
          ? [`${domain.hostname} is verified and attached to ${name}; certificate ${domain.certificate}.`]
          : [`${domain.hostname} is still pending verification on ${name}.`, ...recordLines(domain, name)]);
        return 0;
      }
      default: {
        const receipt = await removeDomain.call(client, found.id, host);
        session.emit({ deployment: { id: found.id, name }, hostname: receipt.hostname, removed: receipt.removed }, [`Removed ${receipt.hostname} from ${name}.`]);
        return 0;
      }
    }
  } catch (error) {
    original(error);
    throw domainFailure(error, parsed, name, host, key);
  }
}

function verificationText(domain: DeploymentDomain): string {
  return domain.state === "attached" ? "verified" : "pending";
}

function listLines(name: string, domains: readonly DeploymentDomain[]): string[] {
  if (domains.length === 0) return [`${name} has no custom domains. Add one with omega deploy domains add <hostname>.`];
  const rows = domains.map((domain) => [domain.hostname, verificationText(domain), domain.certificate,
    domain.verification === null ? "-" : `${domain.verification.type} ${domain.verification.name} ${domain.verification.value}`]);
  const header = ["HOSTNAME", "VERIFICATION", "CERTIFICATE", "DNS RECORD"];
  const widths = header.map((title, column) => Math.max(title.length, ...rows.map((row) => row[column]!.length)));
  const line = (cells: readonly string[]) => `  ${cells.map((cell, column) => column === cells.length - 1 ? cell : cell.padEnd(widths[column]!)).join("  ")}`;
  return [`${name}: ${domains.length} custom domain${domains.length === 1 ? "" : "s"}`, line(header), ...rows.map(line)];
}

function recordLines(domain: DeploymentDomain, name: string): string[] {
  if (domain.verification === null) return [];
  return [
    `Create this DNS record, then run omega deploy domains verify ${wordToCopy(domain.hostname, "HOSTNAME")} with the same --name ${name} and connection:`,
    `  Type   ${domain.verification.type}`,
    `  Name   ${domain.verification.name}`,
    `  Value  ${domain.verification.value}`
  ];
}

/** A refusal in the domain contract's words; anything else as the other management verbs report it. */
function domainFailure(error: unknown, parsed: DeployDomainsArgs, name: string, host: string, key: string | undefined): unknown {
  if (!(error instanceof DeploymentClientError)) return error;
  const status = ownField(error, "status"), code = error.serverCode;
  const label = `HTTP ${status ?? "?"}${code === null ? "" : `, ${code}`}`;
  if (code === "role_forbidden") return new Error(`Only workspace owners and admins may add, verify or remove custom domains (${label}).`);
  if (code === "deployments_unavailable") return new Error(`Custom domains are not enabled on this control plane (${label}).`);
  if (code === "domain_taken") return new Error(`${host} is held by another deployment (${label}).`);
  if (code === "idempotency_conflict") return new Error(`That --idempotency-key was sent before for another hostname (${label}); use a new key, or leave it out.`);
  if (code === "limit_reached") return new Error(`${name} already holds 20 custom domains, pending and attached (${label}); remove one first.`);
  if (status === 400 && code !== "wrong_region") {
    return new Error(`The control plane refused ${host === "" ? "the request" : host} (${label}): a custom domain is a public DNS name, not an IP address, wildcard or platform hostname.`);
  }
  if (parsed.verb === "verify") {
    if (code === "dns_unavailable") return new Error(`Could not verify ${host} (${label}): the DNS resolver failed; try again later.`);
    if (status === 502) return new Error(`The control plane could not attach ${host} (${label}); the claim stays pending and unrouted. Verify it again; try again later.`);
    if (code === "domain_unverified") {
      return new Error(`${host} is not verified (${label}): its TXT record was not found, or the claim changed. Publish the TXT record omega deploy domains list shows, then verify again.`);
    }
    if (status === 404) return new Error(`${name} has no claim for ${host} (${label}); add it with omega deploy domains add first.`);
  }
  if (parsed.verb === "remove" && status === 404) return new Error(`${name} has no claim for ${host} (${label}): no such domain on this deployment.`);
  if (parsed.verb === "add" && key !== undefined && (error.code === "network" || error.code === "timeout" || error.code === "invalid_response" || (status ?? 0) >= 500)) {
    return new Error(`${error.message} The add may have been applied: repeat it with --idempotency-key ${key} to get its answer without adding again ` +
      "(the control plane keeps it in one process's memory for 24 hours; a restart forgets it).");
  }
  return managementFailure(error, parsed.connection);
}
import { wordToCopy } from "./copy-line.js";
