import { renderCommandHelp } from "./cli-option-table.js";
import { DEPLOYMENT_CHECK_USAGE } from "./deployment-check-usage.js";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  checkAgentDeploymentTarget,
  createAgentDeploymentAdapterReadiness,
  deploymentAdapterReadinessToJson,
  deploymentHealthCheckResultWithAdapterReadiness,
  deploymentHealthCheckResultToJson,
  deploymentTargetWithAdapterReadiness,
  deploymentTargetWithHealthCheck,
  summarizeAgentDeploymentAdapterReadiness,
  summarizeDeploymentHealthCheckResult,
  type AgentDeploymentAdapterCapability,
  type AgentDeploymentAdapterReadinessOptions,
  type AgentDeploymentHealthCheckOptions,
  type AgentDeploymentTarget,
  type AgentDeploymentTargetKind,
  type AgentDeploymentTargetStatus,
  type JsonObject
} from "@omega/core";

export interface DeploymentCommandIo {
  readonly stdout: {
    write(chunk: string): unknown;
  };
}

const DEPLOYMENT_TARGET_KINDS = ["local_server", "docker", "kubernetes", "serverless", "browser", "telephony", "custom"] as const;
const DEPLOYMENT_TARGET_STATUSES = ["planned", "ready", "degraded", "failed"] as const;
const DEPLOYMENT_ADAPTER_CAPABILITIES = ["health_check", "release_invocation", "workflow_invocation", "streaming", "logs", "metrics", "secrets", "online_eval", "drift_worker", "rollback"] as const;

export async function deploymentCommand(args: string[], io: DeploymentCommandIo = { stdout: process.stdout }): Promise<number> {
  const command = args[0];
  const commandArgs = args.slice(1);
  if (!command || command === "help" || command === "--help") {
    printDeploymentHelp(io);
    return 0;
  }

  if (command === "check") {
    return deploymentCheck(commandArgs, io);
  }

  throw new Error(`Unknown deployment command: ${command}`);
}

function printDeploymentHelp(io: DeploymentCommandIo): void {
  // Rendered from DEPLOYMENT_CHECK_USAGE so every option the parser reads is documented.
  io.stdout.write(`omega deployment

Commands:
${renderCommandHelp(DEPLOYMENT_CHECK_USAGE)}

Deployment checks turn a release target into health and adapter-readiness evidence that can be attached to release records.
`);
}

async function deploymentCheck(args: string[], io: DeploymentCommandIo): Promise<number> {
  const target = await deploymentTargetFromArgs(args);
  const health = await checkAgentDeploymentTarget(target, deploymentHealthCheckOptionsFromArgs(args));
  let checkedTarget = deploymentTargetWithHealthCheck(target, health);
  const adapterReadinessOptions = deploymentAdapterReadinessOptionsFromArgs(args);
  const adapterReadinessRequested = hasFlag(args, "--require-adapter-readiness") || Object.keys(adapterReadinessOptions).length > 0 || target.adapter !== undefined;
  const adapterReadiness = adapterReadinessRequested
    ? createAgentDeploymentAdapterReadiness(checkedTarget, { ...adapterReadinessOptions, health })
    : undefined;
  if (adapterReadiness !== undefined) {
    checkedTarget = deploymentTargetWithAdapterReadiness(checkedTarget, adapterReadiness);
  }
  const healthWithReadiness = adapterReadiness !== undefined
    ? deploymentHealthCheckResultWithAdapterReadiness(health, adapterReadiness)
    : health;
  const outPath = valueAfter(args, "--out");
  const passed = health.passed && (adapterReadiness === undefined || adapterReadiness.ready);
  const payload = withMaskedEvidenceIntegrity({
    action: "deployment.check",
    target: checkedTarget,
    health: deploymentHealthCheckResultToJson(healthWithReadiness),
    ...(adapterReadiness !== undefined ? { adapterReadiness: deploymentAdapterReadinessToJson(adapterReadiness) } : {}),
    summary: adapterReadiness !== undefined
      ? {
          health: summarizeDeploymentHealthCheckResult(health),
          adapterReadiness: summarizeAgentDeploymentAdapterReadiness(adapterReadiness)
        }
      : summarizeDeploymentHealthCheckResult(health)
  });
  if (outPath !== undefined) {
    await writeJsonFile(outPath, payload);
  }
  if (hasFlag(args, "--json")) {
    io.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else {
    io.stdout.write(`${passed ? "Deployment ready" : "Deployment not ready"}: ${adapterReadiness?.summary ?? health.summary}\n`);
  }
  return passed ? 0 : 1;
}

async function deploymentTargetFromArgs(args: string[]): Promise<AgentDeploymentTarget> {
  const targetPath = valueAfter(args, "--target") ?? valueAfter(args, "--deployment-target");
  if (targetPath !== undefined) {
    return deploymentTargetFromJson(parseTargetJson(await readFile(targetPath, "utf8"), targetPath), targetPath);
  }
  const endpoint = valueAfter(args, "--endpoint") ?? valueAfter(args, "--deployment-endpoint") ?? valueAfter(args, "--url");
  const healthUrl = valueAfter(args, "--health-url") ?? valueAfter(args, "--deployment-health-url");
  if (endpoint === undefined && healthUrl === undefined) {
    throw new Error("Usage: omega deployment check --target deployment.json OR --endpoint <url>");
  }
  const target: Mutable<AgentDeploymentTarget> = {
    id: valueAfter(args, "--id") ?? valueAfter(args, "--deployment-id") ?? deploymentTargetIdFromValue(healthUrl ?? endpoint ?? "target"),
    kind: deploymentTargetKindFromValue(valueAfter(args, "--kind") ?? valueAfter(args, "--deployment-kind") ?? "local_server"),
    status: deploymentTargetStatusFromValue(valueAfter(args, "--status") ?? valueAfter(args, "--deployment-status") ?? "planned")
  };
  if (endpoint !== undefined) target.endpoint = endpoint;
  if (healthUrl !== undefined) target.healthUrl = healthUrl;
  const adapter = valueAfter(args, "--adapter") ?? valueAfter(args, "--deployment-adapter");
  if (adapter !== undefined) target.adapter = adapter;
  const environment = valueAfter(args, "--environment");
  if (environment !== undefined) target.environment = environment;
  return target;
}

function deploymentTargetFromJson(value: unknown, source: string): AgentDeploymentTarget {
  const raw = isJsonObject(value) && isJsonObject(value.target)
    ? value.target
    : isJsonObject(value) && isJsonObject(value.deploymentTarget)
      ? value.deploymentTarget
      : value;
  if (typeof raw === "string" && raw.trim()) {
    return {
      id: deploymentTargetIdFromValue(raw),
      kind: "local_server",
      status: "planned",
      endpoint: raw
    };
  }
  if (!isJsonObject(raw)) {
    throw new Error(`Deployment target must be an object or endpoint string: ${source}`);
  }
  const endpoint = optionalString(raw.endpoint) ?? optionalString(raw.url) ?? optionalString(raw.deploymentEndpoint);
  const healthUrl = optionalString(raw.healthUrl) ?? optionalString(raw.health);
  const id = optionalString(raw.id) ?? optionalString(raw.targetId) ?? optionalString(raw.deploymentTargetId) ??
    (healthUrl !== undefined || endpoint !== undefined ? deploymentTargetIdFromValue(healthUrl ?? endpoint ?? "target") : undefined);
  if (id === undefined) {
    throw new Error(`Deployment target must include id or endpoint: ${source}`);
  }
  return {
    id,
    kind: deploymentTargetKindFromValue(optionalString(raw.kind) ?? optionalString(raw.deploymentKind) ?? "local_server"),
    status: deploymentTargetStatusFromValue(optionalString(raw.status) ?? optionalString(raw.deploymentStatus) ?? "planned"),
    ...(endpoint !== undefined ? { endpoint } : {}),
    ...(healthUrl !== undefined ? { healthUrl } : {}),
    ...(optionalString(raw.adapter) !== undefined ? { adapter: optionalString(raw.adapter)! } : {}),
    ...(optionalString(raw.environment) !== undefined ? { environment: optionalString(raw.environment)! } : {}),
    ...(isJsonObject(raw.metadata) ? { metadata: raw.metadata } : {})
  };
}

function deploymentHealthCheckOptionsFromArgs(args: string[]): AgentDeploymentHealthCheckOptions {
  const options: Mutable<AgentDeploymentHealthCheckOptions> = {};
  const timeoutMs = optionalInt(args, "--timeout-ms") ?? optionalInt(args, "--deployment-timeout-ms");
  if (timeoutMs !== undefined) options.timeoutMs = timeoutMs;
  const expectedStatus = valueAfter(args, "--expected-status") ?? valueAfter(args, "--deployment-expected-status");
  if (expectedStatus !== undefined) options.expectedStatus = intList(expectedStatus);
  const expectedBodyContains = valuesAfter(args, "--expected-body-contains");
  if (expectedBodyContains.length > 0) options.expectedBodyContains = expectedBodyContains;
  return options;
}

function deploymentAdapterReadinessOptionsFromArgs(args: string[]): AgentDeploymentAdapterReadinessOptions {
  const options: Mutable<AgentDeploymentAdapterReadinessOptions> = {};
  const requiredCapabilities = capabilityValues(args, "--required-capability");
  if (requiredCapabilities.length > 0) options.requiredCapabilities = requiredCapabilities;
  const observedCapabilities = capabilityValues(args, "--observed-capability");
  if (observedCapabilities.length > 0) options.observedCapabilities = observedCapabilities;
  const requiredCredentialRefs = valuesAfter(args, "--credential-ref");
  if (requiredCredentialRefs.length > 0) options.requiredCredentialRefs = requiredCredentialRefs;
  const resolvedCredentialRefs = valuesAfter(args, "--resolved-credential-ref");
  if (resolvedCredentialRefs.length > 0) options.resolvedCredentialRefs = resolvedCredentialRefs;
  const requiredSecretRefs = valuesAfter(args, "--secret-ref");
  if (requiredSecretRefs.length > 0) options.requiredSecretRefs = requiredSecretRefs;
  const resolvedSecretRefs = valuesAfter(args, "--resolved-secret-ref");
  if (resolvedSecretRefs.length > 0) options.resolvedSecretRefs = resolvedSecretRefs;
  const rollbackRef = valueAfter(args, "--rollback-ref");
  if (rollbackRef !== undefined) options.rollbackRef = rollbackRef;
  return options;
}

function deploymentTargetKindFromValue(value: string): AgentDeploymentTargetKind {
  if (DEPLOYMENT_TARGET_KINDS.includes(value as AgentDeploymentTargetKind)) {
    return value as AgentDeploymentTargetKind;
  }
  throw new Error(`Unsupported deployment target kind: ${value}`);
}

function deploymentTargetStatusFromValue(value: string): AgentDeploymentTargetStatus {
  if (DEPLOYMENT_TARGET_STATUSES.includes(value as AgentDeploymentTargetStatus)) {
    return value as AgentDeploymentTargetStatus;
  }
  throw new Error(`Unsupported deployment target status: ${value}`);
}

function capabilityValues(args: string[], flag: string): AgentDeploymentAdapterCapability[] {
  return valuesAfter(args, flag).flatMap((value) => value.split(",")).map((value) => deploymentAdapterCapabilityFromValue(value.trim()));
}

function deploymentAdapterCapabilityFromValue(value: string): AgentDeploymentAdapterCapability {
  if (DEPLOYMENT_ADAPTER_CAPABILITIES.includes(value as AgentDeploymentAdapterCapability)) {
    return value as AgentDeploymentAdapterCapability;
  }
  throw new Error(`Unsupported deployment adapter capability: ${value}`);
}

function deploymentTargetIdFromValue(value: string): string {
  const slug = value.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  return slug ? `deployment-${slug.slice(0, 64)}` : "deployment-target";
}

function valuesAfter(args: string[], flag: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === flag && args[index + 1] !== undefined) {
      values.push(args[index + 1]!);
      index += 1;
    }
  }
  return values;
}

function valueAfter(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

function optionalInt(args: string[], flag: string): number | undefined {
  const value = valueAfter(args, flag);
  if (value === undefined) return undefined;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Expected positive integer for ${flag}: ${value}`);
  }
  return parsed;
}

function intList(value: string): number | readonly number[] {
  const values = value.split(",").map((item) => Number.parseInt(item.trim(), 10));
  if (!values.every(Number.isInteger)) {
    throw new Error(`Expected integer or comma-separated integers: ${value}`);
  }
  return values.length === 1 ? values[0]! : values;
}

function hasFlag(args: string[], flag: string): boolean {
  return args.includes(flag);
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function isJsonObject(value: unknown): value is JsonObject {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

type Mutable<T> = {
  -readonly [Key in keyof T]: T[Key];
};

async function writeJsonFile(outputPath: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(outputPath), { recursive: true });
  await writeFile(outputPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

// Known issue #80: the check's --json and --out output records a sha256 digest of itself, taken over the masked
// payload that is printed, so omega release create can tell a target file edited after it was written. Imported
// last (imports are hoisted) so the line numbers above, which the docs cite, are unchanged.
import { withMaskedEvidenceIntegrity } from "./environment-variable-name.js";

function parseTargetJson(text: string, source: string): unknown {
  try { return JSON.parse(text) as unknown; }
  catch (error) { throw new Error(`${source} is not valid JSON: ${jsonReason(error)}`); }
}

// JSON.parse's reason as the parser's kind of error and its line and column only, never any text of the file it read.
// Kept local (instead of importing @omega/studio) so CLI startup (--help) never loads the Studio subgraph.
const DEPLOY_JSON_REASONS: ReadonlySet<string> = new Set([
  "Unexpected end of JSON input", "Expected property name or '}'", "Expected ',' or '}' after property value",
  "Expected ',' or ']' after array element", "Expected ':' after property name", "Expected double-quoted property name",
  "Unterminated string", "Bad control character in string literal", "Bad escaped character", "Bad Unicode escape",
  "No number after minus sign", "Exponent part is missing a number", "Unterminated fractional number",
  "Unexpected non-whitespace character after JSON"
]);
const DEPLOY_JSON_POSITIONED = /^(.*?)(?: in JSON)? at position ([0-9]{1,9})(?: \(line ([0-9]{1,9}) column ([0-9]{1,9})\))?$/s;
function jsonReason(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  const positioned = DEPLOY_JSON_POSITIONED.exec(message);
  const head = positioned === null ? message : positioned[1]!;
  const reason = DEPLOY_JSON_REASONS.has(head) ? head : head.startsWith("Unexpected token") ? "Unexpected character" : "syntax error";
  const line = positioned?.[3] !== undefined ? Number(positioned[3]) : undefined;
  const column = positioned?.[4] !== undefined ? Number(positioned[4]) : undefined;
  const at = line !== undefined && Number.isSafeInteger(line) && line > 0
    ? column !== undefined && Number.isSafeInteger(column) && column > 0 ? ` at line ${line} column ${column}` : ` at line ${line}`
    : "";
  return `JSON ${reason}${at}`;
}
