// `omega deploy list`, and the session every remote management verb shares (list, logs, revisions, rollback and
// rotate-token). The token is read once and kept out of every printed line, requests go through the typed deployments
// client to the selected control plane only, and a deployment is found by its name in the workspace. No local project
// is inspected.
import {
  controlPlaneBase, DEPLOYMENT_NAME_PATTERN, DeploymentClient, DeploymentClientError, type DeploymentClientOptions, type DeploymentControlPlane,
  type DeploymentSummary
} from "@omega/agent-server";
import { createDeployOutputRedactor, managementStatusCommand, profileAuthAdvice, readControlPlaneToken, type DeployOutputRedactor } from "./deploy-connection-output.js";
import type { DeployArgs, DeployCommandIo } from "./deploy-command.js";
import { deploymentStatusText, deploymentUrlText, terminalText } from "./deploy-endpoint-output.js";
import { ownField, regExpReplace, regExpTest, splitLiteral } from "./own-fields.js";
import { regionalReadUrl, wrongRegionMessage } from "./deploy-region.js";
import { platformSession } from "./deploy-platform.js";

/** Makes the client a management verb talks through (tests pass a fake). */
export type DeploymentClientFactory = (options: DeploymentClientOptions) => DeploymentControlPlane;

/** How long one management request may take when --timeout is not given (a log stream: until it opens). */
export const MANAGEMENT_TIMEOUT_S = 30;

export interface ManagementSession {
  readonly client: DeploymentControlPlane;
  /** --control-plane as given; already checked to be https (or http to this machine) without credentials. */
  readonly controlPlane: string;
  /** A line fit for the terminal: control characters removed and every credential this invocation holds redacted. */
  safe(line: string): string;
  /** `value` as one JSON object with --json (data kept, credentials redacted), else `lines` as `safe` text. */
  emit(value: unknown, lines: readonly string[]): void;
  /** `value` as JSON on one line: data kept as it was, credentials redacted, raw DEL and C1 controls escaped. */
  jsonLine(value: unknown): string;
  /** The one deployment with this name, or a refusal naming none or several. */
  find(name: string): Promise<DeploymentSummary>;
  /** `omega deploy status ...` for this control plane, token file and name, quoted for a shell. */
  statusCommand(name: string): string | undefined;
}

export function openManagementSession(
  parsed: DeployArgs, io: DeployCommandIo, output: DeployOutputRedactor, connect: DeploymentClientFactory = defaultClient
): ManagementSession {
  const controlPlane = ownField(parsed, "controlPlane");
  if (controlPlane === undefined) throw new Error("Remote management needs --control-plane <url> --token-file <path>.");
  const baseUrl = regExpReplace(controlPlaneBase(controlPlane).href, /\/$/, "");
  const tokenFile = ownField(parsed, "tokenFile");
  const platform = platformSession(parsed, io, output);
  const token = platform?.token ?? readControlPlaneToken(tokenFile, io.env);
  output.remember(token);
  const timeoutMs = Math.min((ownField(parsed, "timeoutSeconds") ?? MANAGEMENT_TIMEOUT_S) * 1000, 2_147_483_647);
  const client = connect({ baseUrl, token, timeoutMs, ...(platform !== undefined ? { fetch: platform.fetch } : ownField(parsed, "region") === undefined ? {} : {
    fetch: (url: string, init: RequestInit) => fetch(regionalReadUrl(url, init.method, ownField(parsed, "region")), init) }) });
  // The shared redactor holds every credential this invocation read or received; the literal split keeps the bearer
  // out as `omega deploy status` does.
  const redact = (line: string) => splitLiteral(output.text(line), token).join("[redacted]");
  const safe = (line: string) => redact(terminalText(redact(line)));
  // JSON keeps the data as it was (tabs and newlines included): only credentials are redacted. JSON.stringify escapes
  // C0 controls itself; DEL and C1 controls, which it leaves raw, are escaped as \u00XX, so the value parses the same.
  const json = (value: unknown, indent?: number) =>
    escapeRawControls(JSON.stringify(output.value(value), (_key, item: unknown) => typeof item === "string" ? redact(item) : item, indent));
  return {
    client, controlPlane, safe,
    emit: (value, lines) => {
      if (ownField(parsed, "json") === true) io.print(json(value, 2));
      else for (const line of lines) io.print(safe(line));
    },
    jsonLine: (value) => json(value),
    find: async (name) => {
      try { return await client.find(name); } catch (error) { throw managementFailure(error, parsed); }
    },
    statusCommand: (name) => managementStatusCommand(parsed, name)
  };
}

/** JSON text with each DEL and C1 control (U+007F to U+009F) written as a \u00XX escape; they occur only inside strings. */
function escapeRawControls(text: string): string {
  let out = "";
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    out += code >= 0x7f && code <= 0x9f ? `\\u00${code.toString(16)}` : char;
  }
  return out;
}

function defaultClient(options: DeploymentClientOptions): DeploymentControlPlane {
  return new DeploymentClient({ ...options, refusalMessage: (body) => wrongRegionMessage(body, options.token) });
}

/** A refusal of the token gets the hint `omega deploy status` gives; anything else passes on as it is. */
export function managementFailure(error: unknown, parsed?: DeployArgs): unknown {
  if (error instanceof DeploymentClientError && (error.code === "unauthorized" || error.code === "forbidden")) {
    const advice = parsed === undefined ? undefined : profileAuthAdvice(parsed);
    return new Error(`${error.message} ${advice ?? "Check --token-file or OMEGA_CONTROL_PLANE_TOKEN and workspace permissions."}`);
  }
  return error;
}

/** --name, which parseDeployArgs requires for every verb but list. */
export function managementName(parsed: DeployArgs): string {
  const name = ownField(parsed, "name");
  if (name === undefined || !regExpTest(DEPLOYMENT_NAME_PATTERN, name)) {
    throw new Error("Remote management needs --name <name>: lowercase letters, digits and dashes, starting with a letter, at most 40 characters.");
  }
  return name;
}

export async function deployListCommand(
  parsed: DeployArgs, io: DeployCommandIo, output: DeployOutputRedactor = createDeployOutputRedactor(), connect?: DeploymentClientFactory
): Promise<number> {
  const session = openManagementSession(parsed, io, output, connect);
  const name = ownField(parsed, "name");
  let deployments: readonly DeploymentSummary[];
  try { deployments = await session.client.list(); } catch (error) { throw managementFailure(error, parsed); }
  const shown = name === undefined ? deployments : deployments.filter((item) => item.name === name);
  if (name !== undefined && shown.length === 0) {
    io.printError(session.safe(`No deployment named ${name}.`));
    return 1;
  }
  session.emit({ deployments: shown }, listLines(shown));
  return 0;
}

function listLines(items: readonly DeploymentSummary[]): string[] {
  if (items.length === 0) return ["No deployments in this workspace."];
  const width = Math.max(...items.map((item) => item.name.length));
  return [
    `${items.length} deployment${items.length === 1 ? "" : "s"}:`,
    ...items.map((item) => `  ${item.name.padEnd(width)}  revision ${item.revision} ${deploymentStatusText(item)}, live revision ${item.liveRevision ?? "none"}` +
      `${deletionNote(item)}  ${deploymentUrlText(item)}`)
  ];
}

function deletionNote(item: DeploymentSummary): string {
  const deletion = ownField(item, "deletion");
  return deletion === undefined || deletion === null ? "" : `, deletion ${deletion.status}`;
}
