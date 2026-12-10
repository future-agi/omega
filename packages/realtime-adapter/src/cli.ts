#!/usr/bin/env node
import { hardenOmegaEntryPoint, withOmegaEvidenceIntegrity } from "@omega/core";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { JsonObject } from "@omega/core";
import {
  OMEGA_REALTIME_PROVIDER_CONFORMANCE_KIT_PROTOCOL,
  runOmegaRealtimeProviderConformanceKit,
  type OmegaRealtimeAdapterConformanceGate,
  type OmegaRealtimeProviderConformanceKitOptions,
  type OmegaRealtimeProviderConformanceKitResult
} from "./index.js";

export interface OmegaRealtimeProviderKitCliIo {
  readonly stdout?: { write(chunk: string): unknown };
  readonly stderr?: { write(chunk: string): unknown };
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface OmegaRealtimeProviderKitCliContext {
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}

export type OmegaRealtimeProviderKitExport =
  | OmegaRealtimeProviderConformanceKitOptions
  | OmegaRealtimeProviderConformanceKitResult
  | Promise<OmegaRealtimeProviderConformanceKitOptions | OmegaRealtimeProviderConformanceKitResult>
  | ((context: OmegaRealtimeProviderKitCliContext) =>
      OmegaRealtimeProviderConformanceKitOptions |
      OmegaRealtimeProviderConformanceKitResult |
      Promise<OmegaRealtimeProviderConformanceKitOptions | OmegaRealtimeProviderConformanceKitResult>);

interface OmegaRealtimeProviderKitCliFiles {
  readonly result?: string;
  readonly report?: string;
  readonly releaseEvidence?: string;
  readonly proofReceipt?: string;
  readonly summary?: string;
}

/**
 * Runs the `omega-realtime-provider-kit` command and returns its exit code: 0 when the kit result is
 * ready or `--allow-failed` is passed, else 1. With `--json` it prints one JSON payload. Otherwise it
 * prints the status, `Adapter:`, `Provider:` and `Ready:`. A run that required no media source then
 * prints `media sources: none required`, with `; this module did not set requiredMediaSources` when the
 * module left that option out; `--json` carries the same words as `mediaSources`. Then comes one
 * `Failed: <gate id>: <summary>` line per failed gate. A failed `media_sources` gate is followed by one
 * `Missing media source <n> of <required>:` line per missing source (ten at most, then one line for the
 * rest), naming the kind it must be and how to bind one. A run that stopped at `media_sources` adds
 * `Stopped at media_sources: the kit polled no stats, sent no interrupt and ran no probe.` Then come
 * `Not verified:` with the unverified gate ids, and one line per file written.
 */
export async function realtimeProviderKitCli(
  args: readonly string[],
  io: OmegaRealtimeProviderKitCliIo = {}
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
    throw new Error("Usage: omega-realtime-provider-kit run <kit-module> [--json] [--out kit.json]");
  }

  const exportName = valueAfter(commandArgs, "--export") ?? "default";
  const loaded = await loadKitExport(moduleRef, exportName, cwd);
  const result = await runRealtimeProviderKitExport(loaded, { args: commandArgs, cwd, env });
  const files = await writeKitFiles(result, commandArgs, cwd);
  const exitCode = result.ready || hasFlag(commandArgs, "--allow-failed") ? 0 : 1;

  if (hasFlag(commandArgs, "--json")) {
    writeJson(stdout, {
      action: "realtime-provider-kit.run",
      protocol: OMEGA_REALTIME_PROVIDER_CONFORMANCE_KIT_PROTOCOL,
      adapterId: result.adapterId,
      providerId: result.providerId,
      status: result.status,
      ready: result.ready,
      credentialStatus: result.credentialStatus, ...mediaSourcesField(result),
      files,
      ...(Object.keys(files).length === 0 || hasFlag(commandArgs, "--include-result") ? { result } : {})
    });
  } else {
    stdout.write(`Realtime provider kit: ${result.status}\n`);
    stdout.write(`Adapter: ${result.adapterId}\n`);
    stdout.write(`Provider: ${result.providerId}\n`);
    stdout.write(`Ready: ${result.ready ? "yes" : "no"}\n`);
    for (const line of [...mediaSourcesLines(result), ...failedGateLines(result.report?.gates ?? [])]) {
      stdout.write(`${line}\n`);
    }
    const unverified = (result.report?.gates ?? []).filter((gate) => gate.status === "unverified").map((gate) => gate.id);
    if (unverified.length > 0) {
      stdout.write(`Not verified: ${unverified.join(", ")}\n`);
    }
    for (const [label, file] of Object.entries(files)) {
      stdout.write(`${label}: ${file}\n`);
    }
  }
  return exitCode;
}

export async function runRealtimeProviderKitExport(
  exported: OmegaRealtimeProviderKitExport,
  context: OmegaRealtimeProviderKitCliContext
): Promise<OmegaRealtimeProviderConformanceKitResult> {
  const value = typeof exported === "function" ? await exported(context) : await exported;
  if (isRealtimeProviderKitResult(value)) {
    return value;
  }
  if (isObject(value) && "provider" in value) {
    return runOmegaRealtimeProviderConformanceKit(value as OmegaRealtimeProviderConformanceKitOptions);
  }
  throw new Error("Realtime provider kit module must export a kit result or kit options.");
}

async function loadKitExport(moduleRef: string, exportName: string, cwd: string): Promise<OmegaRealtimeProviderKitExport> {
  const moduleUrl = moduleRef.startsWith("file:")
    ? moduleRef
    : moduleRef.startsWith(".") || moduleRef.startsWith("/") || moduleRef.endsWith(".js") || moduleRef.endsWith(".mjs") || moduleRef.endsWith(".cjs")
      ? pathToFileURL(path.resolve(cwd, moduleRef)).href
      : moduleRef;
  const loaded = await import(moduleUrl) as Record<string, unknown>;
  const exported = exportName === "default" ? loaded.default : loaded[exportName];
  if (exported === undefined) {
    throw new Error(`Realtime provider kit module ${moduleRef} does not export ${exportName}.`);
  }
  return exported as OmegaRealtimeProviderKitExport;
}

async function writeKitFiles(
  result: OmegaRealtimeProviderConformanceKitResult,
  args: readonly string[],
  cwd: string
): Promise<OmegaRealtimeProviderKitCliFiles> {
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

function isRealtimeProviderKitResult(value: unknown): value is OmegaRealtimeProviderConformanceKitResult {
  return isObject(value) &&
    value.protocol === OMEGA_REALTIME_PROVIDER_CONFORMANCE_KIT_PROTOCOL &&
    typeof value.adapterId === "string" &&
    typeof value.providerId === "string" &&
    typeof value.status === "string" &&
    typeof value.ready === "boolean" &&
    isObject(value.report) &&
    isObject(value.releaseEvidence) &&
    isObject(value.proofReceipt) &&
    isObject(value.summary);
}

/** At most this many `Missing media source` lines; one more line covers the rest. */
const MAX_MISSING_MEDIA_SOURCE_LINES = 10;

/**
 * The text output's lines for the failed gates: each gate's id and summary, the media sources a failed
 * `media_sources` is missing, and the gate a stopped run stopped at.
 */
function failedGateLines(gates: readonly OmegaRealtimeAdapterConformanceGate[]): string[] {
  const lines: string[] = [];
  for (const gate of gates) {
    if (gate.status !== "failed") continue;
    lines.push(`Failed: ${gate.id}${typeof gate.summary === "string" && gate.summary !== "" ? `: ${gate.summary}` : ""}`);
    if (gate.id === "media_sources") lines.push(...missingMediaSourceLines(gate.metadata));
  }
  const stoppedAt = gates.map((gate) => gate.metadata?.["stoppedAt"]).find((value) => typeof value === "string");
  if (stoppedAt !== undefined) {
    lines.push(`Stopped at ${stoppedAt}: the kit polled no stats, sent no interrupt and ran no probe.`);
  }
  return lines;
}

/** One line per source a failed `media_sources` gate is missing: the kind it must be and how to bind it. */
function missingMediaSourceLines(metadata: JsonObject | undefined): string[] {
  const required = metadata?.["required"];
  const observed = typeof metadata?.["observed"] === "number" ? Math.max(0, Math.floor(metadata["observed"])) : 0;
  if (typeof required !== "number" || !(required > observed)) return [];
  const total = Math.ceil(required);
  const kind = metadata?.["kind"] === "audio" || metadata?.["kind"] === "video" ? metadata["kind"] : undefined;
  const label = kind === undefined ? "any kind" : `kind "${kind}"`;
  const source = kind === undefined ? "a track or frame source" : `a track or frame source of kind "${kind}"`;
  const example = kind === "video" ? "the caller's camera track" : "the caller's microphone track";
  const how = metadata?.["binding"] === false
    ? `Pass a binding or bindingFactory with ${source} in its tracks or frameSources, such as ${example}.`
    : `Add ${source} to the binding's tracks or frameSources, such as ${example}.`;
  const lines: string[] = [];
  let next = observed + 1;
  for (; next <= total && lines.length < MAX_MISSING_MEDIA_SOURCE_LINES; next += 1) {
    lines.push(`Missing media source ${next} of ${total}: ${label}. ${how}`);
  }
  if (next <= total) {
    lines.push(next === total ? `Missing media source ${next} of ${total}: ${label}. ${how}` : `Missing media sources ${next} to ${total} of ${total}: ${label}, bound the same way.`);
  }
  return lines;
}

/**
 * The words for a run that required no media source, from the kit summary's `requiredMediaSources` and
 * `mediaRequirementSource`: a `media_sources` gate with nothing required passes on any binding, so the
 * output says so rather than pass it silently. A result without them gives none.
 */
function mediaSourcesWords(result: OmegaRealtimeProviderConformanceKitResult): string | undefined {
  const summary = isObject(result.summary) ? result.summary : {};
  if (summary["requiredMediaSources"] !== 0) return undefined;
  return summary["mediaRequirementSource"] === "default"
    ? "none required; this module did not set requiredMediaSources"
    : "none required";
}

function mediaSourcesField(result: OmegaRealtimeProviderConformanceKitResult): { mediaSources?: string } {
  const words = mediaSourcesWords(result);
  return words === undefined ? {} : { mediaSources: words };
}

function mediaSourcesLines(result: OmegaRealtimeProviderConformanceKitResult): string[] {
  const words = mediaSourcesWords(result);
  return words === undefined ? [] : [`media sources: ${words}`];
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
  stdout.write(`omega-realtime-provider-kit

Usage:
  omega-realtime-provider-kit run <kit-module> [--export default] [--json] [--out kit.json]
  omega-realtime-provider-kit <kit-module> [--report-out report.json] [--release-evidence-out release.json] [--proof-out proof.json]

The module should export Omega realtime provider conformance kit options, a function returning those options, or a precomputed kit result.
`);
}

if (process.argv[1] !== undefined && await realpath(process.argv[1]).catch(() => undefined) === fileURLToPath(import.meta.url)) {
  // Freeze the built-in prototypes before reading argv (P-POLL ruling 51; OMEGA_ALLOW_INTRINSIC_MUTATION=1 skips it, loudly).
  hardenOmegaEntryPoint({ entry: "omega-realtime-provider-kit" });
  realtimeProviderKitCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  }).catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
