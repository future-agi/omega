import { randomUUID } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  FileOmegaRuntimeAdapterRegistry,
  runOmegaPortableTraceReplayFromArtifactSpec,
  type JsonObject,
  type JsonValue,
  type OmegaPortableTraceReplayRun
} from "@omega/core";
import {
  postServerJson,
  readJsonObjectField,
  type OmegaCliServerAuth
} from "./omega-server-client.js";

export interface PortableCommandIo {
  readonly stdout?: {
    write(chunk: string): void;
  };
  readonly fetch?: typeof fetch;
}

export async function portableCommand(args: readonly string[], io: PortableCommandIo = {}): Promise<number> {
  const command = args[0];
  const commandArgs = args.slice(1);
  if (!command || command === "help" || command === "--help") {
    printPortableHelp(io);
    return 0;
  }

  if (command === "replay" || command === "trace-replay") {
    return portableTraceReplay(commandArgs, io);
  }

  throw new Error(`Unknown portable command: ${command}`);
}

async function portableTraceReplay(args: readonly string[], io: PortableCommandIo): Promise<number> {
  const specPath = valueAfter(args, "--spec") ?? valueAfter(args, "--input") ?? positional(args)[0];
  if (specPath === undefined) {
    throw new Error("Usage: omega portable replay --spec portable-replay.json [--out replay.json] [--check] [--json]");
  }
  const spec = await readJsonObjectFile(specPath);
  const response = await portableReplayResponse(args, spec, io);
  const replay = readJsonObjectField(response, "replay") as unknown as OmegaPortableTraceReplayRun;

  const outputPath = valueAfter(args, "--out") ?? valueAfter(args, "--replay-out") ?? valueAfter(args, "--output");
  if (outputPath !== undefined) {
    await writeJsonFile(outputPath, replay);
  }

  if (hasFlag(args, "--json")) {
    writeJson(io, cleanJsonObject({
      action: "portable.replay",
      spec: path.resolve(specPath),
      out: outputPath !== undefined ? path.resolve(outputPath) : undefined,
      status: replay.status,
      requiredCases: replay.requiredCases,
      passedCases: replay.passedCases,
      failedCases: replay.failedCases,
      equalityReceiptStatus: replay.equalityReceipt.status,
      server: serverUrlFromArgs(args),
      replay
    }));
  } else {
    writeOut(io, `Portable replay: ${replay.id} (${replay.status})\n`);
    writeOut(io, `Cases: ${replay.passedCases}/${replay.requiredCases} passed\n`);
    writeOut(io, `Equality receipt: ${replay.equalityReceipt.status}\n`);
    if (outputPath !== undefined) {
      writeOut(io, `Replay packet: ${outputPath}\n`);
    }
  }

  return hasFlag(args, "--check") && replay.status !== "passed" ? 1 : 0;
}

async function portableReplayResponse(
  args: readonly string[],
  spec: JsonObject,
  io: PortableCommandIo
): Promise<JsonObject> {
  const serverUrl = serverUrlFromArgs(args);
  if (serverUrl !== undefined) {
    return postServerJson(
      serverUrl,
      "/portable/replay",
      portableReplayRequestBody(args, spec),
      serverAuthFromArgs(args),
      io.fetch ?? fetch
    );
  }
  const replay = await runOmegaPortableTraceReplayFromArtifactSpec(spec, portableReplayLocalOptionsFromArgs(args, spec, io));
  return cleanJsonObject({
    action: "portable.replay",
    status: replay.status,
    requiredCases: replay.requiredCases,
    passedCases: replay.passedCases,
    failedCases: replay.failedCases,
    equalityReceiptStatus: replay.equalityReceipt.status,
    replay
  });
}

function portableReplayRequestBody(args: readonly string[], spec: JsonObject): JsonObject {
  return cleanJsonObject({
    spec,
    ...portableReplayOptionsFromArgs(args, spec)
  });
}

function portableReplayLocalOptionsFromArgs(args: readonly string[], spec: JsonObject, io: PortableCommandIo) {
  const options = portableReplayOptionsFromArgs(args, spec);
  const runtimeInvocationStore = valueAfter(args, "--runtime-invocation-store") ?? valueAfter(args, "--runtime-adapter-invocation-store");
  const runtimeInvocations = runtimeInvocationStore !== undefined
    ? new FileOmegaRuntimeAdapterRegistry(runtimeInvocationStore)
    : undefined;
  const dispatchFetch = io.fetch ?? fetch;
  return {
    ...options,
    runtimeAdapterDispatchOptions: {
      fetch: dispatchFetch
    },
    ...(runtimeInvocations !== undefined
      ? {
          liveSources: {
            runtimeInvocations
          }
        }
      : {})
  };
}

function portableReplayOptionsFromArgs(args: readonly string[], spec: JsonObject) {
  const id = stringArg(args, "--id") ?? stringValue(spec.id);
  const releaseId = stringArg(args, "--release-id") ?? stringValue(spec.releaseId);
  const generatedAt = stringArg(args, "--generated-at") ?? stringValue(spec.generatedAt);
  const requireCrossFamily = portableRequireCrossFamily(args, spec);
  const requireProofReceiptEquality = portableRequireProofReceiptEquality(args, spec);
  const metadata = metadataFromArgs(args) ?? jsonOptionalObject(spec.metadata, "spec.metadata");
  return {
    ...(id !== undefined ? { id } : {}),
    ...(releaseId !== undefined ? { releaseId } : {}),
    ...(generatedAt !== undefined ? { generatedAt } : {}),
    ...(requireCrossFamily !== undefined ? { requireCrossFamily } : {}),
    ...(requireProofReceiptEquality !== undefined ? { requireProofReceiptEquality } : {}),
    ...(metadata !== undefined ? { metadata } : {})
  };
}

function portableRequireCrossFamily(args: readonly string[], spec: JsonObject): boolean | undefined {
  if (hasFlag(args, "--allow-single-family")) {
    return false;
  }
  if (hasFlag(args, "--require-cross-family")) {
    return true;
  }
  return booleanValue(spec.requireCrossFamily);
}

function portableRequireProofReceiptEquality(args: readonly string[], spec: JsonObject): boolean | undefined {
  if (hasFlag(args, "--skip-proof-receipt-equality")) {
    return false;
  }
  if (hasFlag(args, "--require-proof-receipt-equality")) {
    return true;
  }
  return booleanValue(spec.requireProofReceiptEquality);
}

function metadataFromArgs(args: readonly string[]): JsonObject | undefined {
  const value = valueAfter(args, "--metadata-json");
  if (value === undefined) {
    return undefined;
  }
  return jsonObject(JSON.parse(value), "--metadata-json");
}

async function readJsonObjectFile(filePath: string): Promise<JsonObject> {
  return jsonObject(await readJsonInput(filePath, "omega portable"), filePath);
}

async function writeJsonFile(filePath: string, value: OmegaPortableTraceReplayRun): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(tempPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await rename(tempPath, filePath);
}

function jsonObject(value: unknown, label: string): JsonObject {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as JsonObject;
  }
  throw new Error(`${label} must be an object.`);
}

function jsonOptionalObject(value: unknown, label: string): JsonObject | undefined {
  if (value === undefined) {
    return undefined;
  }
  return jsonObject(value, label);
}

function booleanValue(value: JsonValue | undefined): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function stringValue(value: JsonValue | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function stringArg(args: readonly string[], flag: string): string | undefined {
  return valueAfter(args, flag);
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

function positional(args: readonly string[]): string[] {
  const result: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const item = args[index];
    if (item === undefined) {
      continue;
    }
    if (item.startsWith("--")) {
      const next = args[index + 1];
      if (flagTakesValue(item) && next !== undefined && !next.startsWith("--")) {
        index += 1;
      }
      continue;
    }
    result.push(item);
  }
  return result;
}

function flagTakesValue(flag: string): boolean {
  return [
    "--spec",
    "--input",
    "--out",
    "--replay-out",
    "--output",
    "--id",
    "--release-id",
    "--generated-at",
    "--metadata-json",
    "--server",
    "--portable-server",
    "--api-key",
    "--api-key-env",
    "--server-api-key-env",
    "--runtime-invocation-store",
    "--runtime-adapter-invocation-store"
  ].includes(flag);
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function serverUrlFromArgs(args: readonly string[]): string | undefined {
  return valueAfter(args, "--server") ?? valueAfter(args, "--portable-server");
}

function serverAuthFromArgs(args: readonly string[]): OmegaCliServerAuth {
  const apiKey = valueAfter(args, "--api-key") ??
    envValue(valueAfter(args, "--api-key-env") ?? valueAfter(args, "--server-api-key-env"));
  return {
    enabled: apiKey !== undefined,
    headers: apiKey !== undefined ? { authorization: `Bearer ${apiKey}` } : {}
  };
}

function envValue(name: string | undefined): string | undefined {
  if (name === undefined) {
    return undefined;
  }
  const value = process.env[name];
  return value && value.trim() ? value : undefined;
}

function cleanJsonObject(value: Record<string, unknown>): JsonObject {
  const output: Record<string, JsonValue> = {};
  for (const [key, item] of Object.entries(value)) {
    if (item !== undefined) {
      output[key] = toJson(item);
    }
  }
  return output as JsonObject;
}

function toJson(value: unknown): JsonValue {
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(toJson);
  }
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, toJson(item)])) as JsonObject;
  }
  return String(value);
}

function writeJson(io: PortableCommandIo, value: JsonObject): void {
  writeOut(io, `${JSON.stringify(value, null, 2)}\n`);
}

function writeOut(io: PortableCommandIo, value: string): void {
  (io.stdout ?? process.stdout).write(value);
}

function printPortableHelp(io: PortableCommandIo): void {
  writeOut(io, `omega portable

Commands:
  omega portable replay --spec portable-replay.json [--server http://127.0.0.1:8787] [--out .omega/portable-replay.json] [--runtime-invocation-store .omega/runtime-adapters.json] [--require-cross-family|--allow-single-family] [--require-proof-receipt-equality|--skip-proof-receipt-equality] [--check] [--json]

The replay spec contains wireContract, optional codecs/matrix, and cases[] with transportBinding plus trace, realtimeEvents, runtimeAdapterInvocation, runtimeAdapterDispatch, or hosted live ids.

The equality receipt needs at least two executed cases: a one-case spec fails it whatever the flags say (--allow-single-family does not lift this).
Cross-family coverage (cases from two or more transport families) is required unless --allow-single-family or spec.requireCrossFamily=false; --require-cross-family forces it on.
When every case carries a proof receipt, their fingerprints must match. --require-proof-receipt-equality (or spec.requireProofReceiptEquality=true) also fails cases that carry none; --skip-proof-receipt-equality (the default) lets those through.
`);
}

// Imported last (hoisted) so the lines above keep their numbers.
import { readJsonInput } from "./run-spec-file.js";
