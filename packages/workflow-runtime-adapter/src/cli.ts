#!/usr/bin/env node
import { hardenOmegaEntryPoint, withOmegaEvidenceIntegrity } from "@omega/core";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  OMEGA_WORKFLOW_RUNTIME_PROVIDER_CONFORMANCE_KIT_PROTOCOL,
  runOmegaWorkflowRuntimeProviderConformanceKit,
  type OmegaWorkflowRuntimeProviderConformanceKitOptions,
  type OmegaWorkflowRuntimeProviderConformanceKitResult
} from "./index.js";

export interface OmegaWorkflowRuntimeProviderKitCliIo {
  readonly stdout?: { write(chunk: string): unknown };
  readonly stderr?: { write(chunk: string): unknown };
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface OmegaWorkflowRuntimeProviderKitCliContext {
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}

export type OmegaWorkflowRuntimeProviderKitExport =
  | OmegaWorkflowRuntimeProviderConformanceKitOptions
  | OmegaWorkflowRuntimeProviderConformanceKitResult
  | Promise<OmegaWorkflowRuntimeProviderConformanceKitOptions | OmegaWorkflowRuntimeProviderConformanceKitResult>
  | ((context: OmegaWorkflowRuntimeProviderKitCliContext) =>
      OmegaWorkflowRuntimeProviderConformanceKitOptions |
      OmegaWorkflowRuntimeProviderConformanceKitResult |
      Promise<OmegaWorkflowRuntimeProviderConformanceKitOptions | OmegaWorkflowRuntimeProviderConformanceKitResult>);

interface OmegaWorkflowRuntimeProviderKitCliFiles {
  readonly result?: string;
  readonly report?: string;
  readonly releaseEvidence?: string;
  readonly proofReceipt?: string;
  readonly summary?: string;
}

export async function workflowRuntimeProviderKitCli(
  args: readonly string[],
  io: OmegaWorkflowRuntimeProviderKitCliIo = {}
): Promise<number> {
  const stdout = io.stdout ?? process.stdout;
  const cwd = io.cwd ?? process.cwd();
  const env = io.env ?? process.env;
  const command = args[0] ?? "help";
  if (command === "help" || command === "--help") {
    printHelp(stdout);
    return 0;
  }

  const commandArgs = command === "run" ? args.slice(1) : args;
  const moduleRef = positional(commandArgs)[0];
  if (moduleRef === undefined) {
    throw new Error("Usage: omega-workflow-runtime-provider-kit run <kit-module> [--json] [--out kit.json]");
  }

  const exportName = valueAfter(commandArgs, "--export") ?? "default";
  const loaded = await loadKitExport(moduleRef, exportName, cwd);
  const result = await runWorkflowRuntimeProviderKitExport(loaded, { args: commandArgs, cwd, env });
  const files = await writeKitFiles(result, commandArgs, cwd);
  const exitCode = result.ready || hasFlag(commandArgs, "--allow-failed") ? 0 : 1;

  if (hasFlag(commandArgs, "--json")) {
    writeJson(stdout, {
      action: "workflow-runtime-provider-kit.run",
      protocol: OMEGA_WORKFLOW_RUNTIME_PROVIDER_CONFORMANCE_KIT_PROTOCOL,
      adapterId: result.adapterId,
      providerId: result.providerId,
      status: result.status,
      ready: result.ready,
      credentialStatus: result.credentialStatus,
      files,
      ...(Object.keys(files).length === 0 || hasFlag(commandArgs, "--include-result") ? { result } : {})
    });
  } else {
    stdout.write(`Workflow runtime provider kit: ${result.status}\n`);
    stdout.write(`Adapter: ${result.adapterId}\n`);
    stdout.write(`Provider: ${result.providerId}\n`);
    stdout.write(`Ready: ${result.ready ? "yes" : "no"}\n`);
    for (const [label, file] of Object.entries(files)) {
      stdout.write(`${label}: ${file}\n`);
    }
  }
  return exitCode;
}

export async function runWorkflowRuntimeProviderKitExport(
  exported: OmegaWorkflowRuntimeProviderKitExport,
  context: OmegaWorkflowRuntimeProviderKitCliContext
): Promise<OmegaWorkflowRuntimeProviderConformanceKitResult> {
  const value = typeof exported === "function" ? await exported(context) : await exported;
  if (isWorkflowRuntimeProviderKitResult(value)) {
    return value;
  }
  if (isObject(value) && "provider" in value) {
    return runOmegaWorkflowRuntimeProviderConformanceKit(value as OmegaWorkflowRuntimeProviderConformanceKitOptions);
  }
  throw new Error("Workflow runtime provider kit module must export a kit result or kit options.");
}

async function loadKitExport(moduleRef: string, exportName: string, cwd: string): Promise<OmegaWorkflowRuntimeProviderKitExport> {
  const moduleUrl = moduleRef.startsWith("file:") || moduleRef.startsWith("data:")
    ? moduleRef
    : moduleRef.startsWith(".") || moduleRef.startsWith("/") || moduleRef.endsWith(".js") || moduleRef.endsWith(".mjs") || moduleRef.endsWith(".cjs")
      ? pathToFileURL(path.resolve(cwd, moduleRef)).href
      : moduleRef;
  const loaded = await import(moduleUrl) as Record<string, unknown>;
  const exported = exportName === "default" ? loaded.default : loaded[exportName];
  if (exported === undefined) {
    throw new Error(`Workflow runtime provider kit module ${moduleRef} does not export ${exportName}.`);
  }
  return exported as OmegaWorkflowRuntimeProviderKitExport;
}

async function writeKitFiles(
  result: OmegaWorkflowRuntimeProviderConformanceKitResult,
  args: readonly string[],
  cwd: string
): Promise<OmegaWorkflowRuntimeProviderKitCliFiles> {
  const files = {
    result: valueAfter(args, "--out") ?? valueAfter(args, "--result-out"),
    report: valueAfter(args, "--report-out"),
    releaseEvidence: valueAfter(args, "--release-evidence-out"),
    proofReceipt: valueAfter(args, "--proof-out") ?? valueAfter(args, "--proof-receipt-out"),
    summary: valueAfter(args, "--summary-out")
  };
  await Promise.all([
    files.result !== undefined ? writeJsonFile(path.resolve(cwd, files.result), result) : undefined,
    files.report !== undefined ? writeJsonFile(path.resolve(cwd, files.report), result.report) : undefined,
    files.releaseEvidence !== undefined ? writeJsonFile(path.resolve(cwd, files.releaseEvidence), result.releaseEvidence) : undefined,
    files.proofReceipt !== undefined ? writeJsonFile(path.resolve(cwd, files.proofReceipt), result.proofReceipt) : undefined,
    files.summary !== undefined ? writeJsonFile(path.resolve(cwd, files.summary), result.summary) : undefined
  ]);
  return cleanObject({
    ...(files.result !== undefined ? { result: files.result } : {}),
    ...(files.report !== undefined ? { report: files.report } : {}),
    ...(files.releaseEvidence !== undefined ? { releaseEvidence: files.releaseEvidence } : {}),
    ...(files.proofReceipt !== undefined ? { proofReceipt: files.proofReceipt } : {}),
    ...(files.summary !== undefined ? { summary: files.summary } : {})
  });
}

async function writeJsonFile(filePath: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(withOmegaEvidenceIntegrity(value), null, 2)}\n`, "utf8");
}

function isWorkflowRuntimeProviderKitResult(value: unknown): value is OmegaWorkflowRuntimeProviderConformanceKitResult {
  return isObject(value) &&
    value.protocol === OMEGA_WORKFLOW_RUNTIME_PROVIDER_CONFORMANCE_KIT_PROTOCOL &&
    typeof value.adapterId === "string" &&
    typeof value.providerId === "string" &&
    typeof value.status === "string" &&
    typeof value.ready === "boolean" &&
    isObject(value.report) &&
    isObject(value.releaseEvidence) &&
    isObject(value.proofReceipt) &&
    isObject(value.summary);
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function positional(args: readonly string[]): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const item = args[index];
    if (item === undefined) continue;
    if (item.startsWith("--")) {
      if (!booleanFlag(item)) index += 1;
    } else {
      values.push(item);
    }
  }
  return values;
}

function booleanFlag(flag: string): boolean {
  return flag === "--json" || flag === "--include-result" || flag === "--allow-failed";
}

function writeJson(stdout: { write(chunk: string): unknown }, value: unknown): void {
  stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function cleanObject<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function printHelp(stdout: { write(chunk: string): unknown }): void {
  stdout.write(`omega-workflow-runtime-provider-kit

Usage:
  omega-workflow-runtime-provider-kit run <kit-module> [--export default] [--json] [--out kit.json]
  omega-workflow-runtime-provider-kit <kit-module> [--report-out report.json] [--release-evidence-out release.json] [--proof-out proof.json]

The module should export Omega workflow runtime provider conformance kit options, a function returning those options, or a precomputed kit result.
`);
}

if (process.argv[1] !== undefined && await realpath(process.argv[1]).catch(() => undefined) === fileURLToPath(import.meta.url)) {
  // Freeze the built-in prototypes before reading argv (P-POLL ruling 51; OMEGA_ALLOW_INTRINSIC_MUTATION=1 skips it, loudly).
  hardenOmegaEntryPoint({ entry: "omega-workflow-runtime-provider-kit" });
  workflowRuntimeProviderKitCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  }).catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
