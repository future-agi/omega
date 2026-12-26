import { } from "node:fs/promises";
import path from "node:path";
import {
  FileOmegaProofReceiptStore,
  parseOmegaProofReceipt,
  SqliteOmegaProofReceiptStore,
  summarizeOmegaProofReceiptStatus,
  validateOmegaProofReceipt,
  type OmegaProofReceiptStore,
  type OmegaProofReceiptRecordFilter,
  type OmegaProofReceiptStatus,
  type OmegaProofReceiptStatusSummary
} from "@omega/core";

export interface ProofCommandIo {
  readonly stdout?: {
    write(chunk: string): void;
  };
  readonly stderr?: {
    write(chunk: string): void;
  };
}

export async function proofCommand(args: readonly string[], io: ProofCommandIo = {}): Promise<number> {
  const command = args[0];
  const commandArgs = args.slice(1);

  if (!command || command === "help" || command === "--help") {
    printProofHelp(io);
    return 0;
  }

  if (command === "validate" || command === "check") {
    return validateProofReceipt(commandArgs, io);
  }

  if (command === "summary" || command === "summarize" || command === "status") {
    return summarizeProofReceipt(commandArgs, io);
  }

  if (command === "save" || command === "record") {
    return saveProofReceipt(commandArgs, io);
  }

  if (command === "list" || command === "ls") {
    return listProofReceipts(commandArgs, io);
  }

  if (command === "get" || command === "show") {
    return getProofReceipt(commandArgs, io);
  }

  throw new Error(`Unknown proof command: ${command}`);
}

async function validateProofReceipt(args: readonly string[], io: ProofCommandIo): Promise<number> {
  const receiptPath = proofReceiptPath(args);
  const value = await readJsonFile(receiptPath);
  const validation = validateOmegaProofReceipt(value);
  const summary = validation.ok ? summarizeOmegaProofReceiptStatus(value) : undefined;
  const requirePassed = hasFlag(args, "--require-passed") || hasFlag(args, "--check");
  const passedRequirementMet = !requirePassed || summary?.passed === true;
  const ok = validation.ok && summary?.integrity !== "mismatch" && passedRequirementMet && proofIntegrityRequirementMet(args, summary);

  if (hasFlag(args, "--json")) {
    writeJson(io, {
      action: "proof.validate",
      receiptPath: maskEchoedField(path.resolve(receiptPath)),
      validation: maskedValidation(validation),
      ...(summary !== undefined ? { summary } : {}),
      requirePassed,
      ok
    });
  } else if (validation.ok && summary !== undefined) {
    writeOut(io, `Proof receipt ${summary.status}: ${receiptPath}\n`);
    writeOut(io, `${summary.summary}\n${proofIntegrityLine(summary, args)}`);
    if (requirePassed && !summary.passed) {
      writeOut(io, "Proof receipt did not satisfy --require-passed.\n");
    }
  } else {
    writeOut(io, `Proof receipt invalid: ${maskEchoedValue(receiptPath)}\n`);
    for (const issue of validation.issues) {
      writeOut(io, `- ${maskEchoedValue(issue.path)}: ${maskEchoedValue(issue.message)}\n`);
    }
  }

  return verdictCode(ok ? 0 : 1);
}

async function saveProofReceipt(args: readonly string[], io: ProofCommandIo): Promise<number> {
  const receiptPath = proofReceiptPath(args);
  const receipt = parseOmegaProofReceipt(await readJsonFile(receiptPath));
  const storePath = proofStorePath(args);
  const id = valueAfter(args, "--id") ?? valueAfter(args, "--record-id");
  const source = valueAfter(args, "--source");
  const record = await withProofReceiptStore(args, storePath, (store) => store.save({
    receipt,
    ...(id !== undefined ? { id } : {}),
    ...(source !== undefined ? { source } : {}),
    tags: valuesAfter(args, "--tag"),
    metadata: {
      receiptPath: path.resolve(receiptPath)
    }
  }));

  if (hasFlag(args, "--json")) {
    writeJson(io, {
      action: "proof.save",
      store: storePath,
      receiptPath: path.resolve(receiptPath),
      record
    });
  } else {
    writeOut(io, `Proof receipt saved: ${record.id}\n`);
    writeOut(io, `Store: ${storePath}\n`);
    writeOut(io, `${record.summary.summary}\n`);
  }
  return 0;
}

async function listProofReceipts(args: readonly string[], io: ProofCommandIo): Promise<number> {
  const storePath = proofStorePath(args);
  const records = await withProofReceiptStore(
    args,
    storePath,
    (store) => store.list(proofReceiptRecordFilterFromArgs(args))
  );
  if (hasFlag(args, "--json")) {
    writeJson(io, {
      action: "proof.list",
      store: storePath,
      records
    });
  } else {
    writeOut(io, `Proof receipts: ${records.length}\n`);
    for (const record of records) {
      writeOut(io, `- ${record.id} ${record.status} ${record.surface} ${record.createdAt}\n`);
    }
  }
  return 0;
}

async function getProofReceipt(args: readonly string[], io: ProofCommandIo): Promise<number> {
  const id = valueAfter(args, "--id") ?? valueAfter(args, "--record-id") ?? positional(args)[0];
  if (id === undefined) {
    throw new Error("Usage: omega proof get <recordId> [--store .omega/proof-receipts.json] [--json]");
  }
  const storePath = proofStorePath(args);
  const record = await withProofReceiptStore(args, storePath, (store) => store.get(id));
  if (record === undefined) {
    if (hasFlag(args, "--json")) {
      writeJson(io, {
        action: "proof.get",
        store: maskEchoedField(storePath),
        id: maskEchoedField(id),
        found: false
      });
    } else {
      writeOut(io, `Proof receipt not found: ${maskEchoedValue(id)}\n`);
    }
    return 1;
  }
  if (hasFlag(args, "--json")) {
    writeJson(io, {
      action: "proof.get",
      store: storePath,
      id,
      found: true,
      record
    });
  } else {
    writeOut(io, `${record.id}: ${record.summary.summary}\n`);
  }
  return 0;
}

async function summarizeProofReceipt(args: readonly string[], io: ProofCommandIo): Promise<number> {
  const receiptPath = proofReceiptPath(args);
  const value = await readJsonFile(receiptPath);
  let summary: OmegaProofReceiptStatusSummary;
  try {
    summary = summarizeValidProofReceipt(value);
  } catch (error) {
    const validation = validateOmegaProofReceipt(value);
    if (hasFlag(args, "--json")) {
      writeJson(io, {
        action: "proof.summary",
        receiptPath: maskEchoedField(path.resolve(receiptPath)),
        validation: maskedValidation(validation),
        error: maskCaughtErrorText(error, error instanceof Error ? error.message : String(error))
      });
    } else {
      writeOut(io, `Proof receipt invalid: ${maskEchoedValue(receiptPath)}\n`);
      for (const issue of validation.issues) {
        writeOut(io, `- ${maskEchoedValue(issue.path)}: ${maskEchoedValue(issue.message)}\n`);
      }
    }
    return 1;
  }

  const requirePassed = hasFlag(args, "--require-passed") || hasFlag(args, "--check");
  const ok = summary.integrity !== "mismatch" && (!requirePassed || summary.passed) && proofIntegrityRequirementMet(args, summary);
  if (hasFlag(args, "--json")) {
    writeJson(io, {
      action: "proof.summary",
      receiptPath: path.resolve(receiptPath),
      summary,
      requirePassed,
      ok
    });
  } else {
    writeOut(io, `${summary.summary}\n${proofIntegrityLine(summary, args)}`);
    writeOut(io, `passed=${summary.passed}\n`);
  }
  return verdictCode(ok ? 0 : 1);
}

function summarizeValidProofReceipt(value: unknown): OmegaProofReceiptStatusSummary {
  const receipt = parseOmegaProofReceipt(value);
  const summary = summarizeOmegaProofReceiptStatus(receipt);
  if (summary === undefined) {
    throw new Error("Unsupported proof receipt protocol.");
  }
  return summary;
}

function proofReceiptPath(args: readonly string[]): string {
  const receiptPath = valueAfter(args, "--receipt")
    ?? valueAfter(args, "--file")
    ?? valueAfter(args, "--input")
    ?? positional(args).find((arg) => arg.endsWith(".json"));
  if (receiptPath === undefined) {
    throw new Error("Usage: omega proof validate <receipt.json> [--json] [--require-passed]");
  }
  return receiptPath;
}

function proofStorePath(args: readonly string[]): string {
  return valueAfter(args, "--store") ?? ".omega/proof-receipts.json";
}

async function withProofReceiptStore<T>(
  args: readonly string[],
  storePath: string,
  body: (store: OmegaProofReceiptStore) => Promise<T>
): Promise<T> {
  const store = await openProofReceiptStore(args, storePath);
  try {
    return await body(store);
  } finally {
    if (store instanceof SqliteOmegaProofReceiptStore) {
      store.close();
    }
  }
}

async function openProofReceiptStore(args: readonly string[], storePath: string): Promise<OmegaProofReceiptStore> {
  return useSqliteProofStore(args, storePath)
    ? SqliteOmegaProofReceiptStore.open(storePath)
    : new FileOmegaProofReceiptStore(storePath);
}

function useSqliteProofStore(args: readonly string[], storePath: string): boolean {
  return isSqliteStorePath(storePath) || hasFlag(args, "--store-sqlite") || hasFlag(args, "--proof-store-sqlite");
}

function isSqliteStorePath(storePath: string): boolean {
  return /\.(?:sqlite|sqlite3|db)$/i.test(storePath);
}

function proofReceiptRecordFilterFromArgs(args: readonly string[]): OmegaProofReceiptRecordFilter {
  const status = proofReceiptStatusFromArg(valueAfter(args, "--status"));
  const passed = optionalBoolean(valueAfter(args, "--passed"));
  const limitRaw = valueAfter(args, "--limit");
  const limit = limitRaw === undefined ? undefined : Number(limitRaw);
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 0)) {
    throw new Error("--limit must be a non-negative integer.");
  }
  return {
    ...(valueAfter(args, "--protocol") !== undefined ? { protocol: valueAfter(args, "--protocol")! } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(passed !== undefined ? { passed } : {}),
    ...(valueAfter(args, "--surface") !== undefined ? { surface: valueAfter(args, "--surface")! } : {}),
    ...(valueAfter(args, "--source") !== undefined ? { source: valueAfter(args, "--source")! } : {}),
    ...(valuesAfter(args, "--tag").length > 0 ? { tags: valuesAfter(args, "--tag") } : {}),
    ...(limit !== undefined ? { limit } : {})
  };
}

async function readJsonFile(filePath: string): Promise<unknown> {
  return readJsonInput(filePath, "omega proof");
}

function printProofHelp(io: ProofCommandIo): void {
  writeOut(io, `omega proof

Commands:
  omega proof validate <receipt.json> [--json] [--require-passed|--check] [--require-integrity]
  omega proof summary <receipt.json> [--json] [--require-passed|--check]
  omega proof save <receipt.json> [--store .omega/proof-receipts.json|.omega/proof-receipts.sqlite] [--source builder] [--tag command-brief] [--json]
  omega proof list [--store .omega/proof-receipts.json|.omega/proof-receipts.sqlite] [--surface builder-command-brief] [--passed true] [--json]
  omega proof get <recordId> [--store .omega/proof-receipts.json|.omega/proof-receipts.sqlite] [--json]

Proof receipts are portable evidence envelopes for visual, command, release, and governance gates. Supported protocols include omega-builder-visual-proof/v0 and omega-evidence-proof/v0. Store paths ending in .sqlite, .sqlite3, or .db use the native SQLite proof ledger. validate and summary always fail an edited receipt; with --require-integrity they also fail one that records no sha256 digest.
`);
}

function positional(args: readonly string[]): string[] {
  return args.filter((arg) => !arg.startsWith("--"));
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

function valuesAfter(args: readonly string[], flag: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === flag && args[index + 1] !== undefined) {
      values.push(args[index + 1]!);
      index += 1;
    }
  }
  return values.flatMap((value) => value.split(",")).map((value) => value.trim()).filter(Boolean);
}

function optionalBoolean(value: string | undefined): boolean | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === "true" || value === "1" || value === "yes") {
    return true;
  }
  if (value === "false" || value === "0" || value === "no") {
    return false;
  }
  throw new Error("--passed must be true or false.");
}

function proofReceiptStatusFromArg(value: string | undefined): OmegaProofReceiptStatus | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === "passed" || value === "failed" || value === "warning" || value === "skipped") {
    return value;
  }
  throw new Error("--status must be passed, failed, warning, or skipped.");
}

function writeJson(io: ProofCommandIo, value: unknown): void {
  writeOut(io, `${JSON.stringify(value, null, 2)}\n`);
}

function writeOut(io: ProofCommandIo, value: string): void {
  (io.stdout ?? process.stdout).write(value);
}

/**
 * `validation` with each issue's path and message masked (fw107b r7, fi-security): an issue can quote a value taken from
 * the receipt file ("Unsupported proof receipt protocol: <value>."), so it is shown as a typed echo is.
 */
function maskedValidation<T extends { readonly issues: readonly { readonly path: string; readonly message: string }[] }>(validation: T): T {
  return { ...validation, issues: validation.issues.map((issue) => ({ ...issue, path: maskEchoedValue(issue.path), message: maskEchoedValue(issue.message) })) } as T;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskCaughtErrorText, maskEchoedField, maskEchoedValue } from "./environment-variable-name.js";

// Known issue #80: say when a receipt's sha256 digest is missing or does not match. A verified receipt prints
// nothing extra, so its output is unchanged.
function proofIntegrityLine(summary: OmegaProofReceiptStatusSummary, args: readonly string[]): string {
  if (summary.integrity === "mismatch") {
    return "Integrity mismatch: the receipt changed after it was written (its sha256 digest does not match its content).\n";
  }
  if (summary.integrity === "unverified") {
    return `Integrity: unverified (the receipt records no sha256 digest; it was written by hand or before digests).\n${
      proofIntegrityRequirementMet(args, summary) ? "" : "Proof receipt did not satisfy --require-integrity.\n"
    }`;
  }
  return "";
}

// --require-integrity: only a receipt whose sha256 digest matches its content passes. Without it, a receipt with
// no digest is read and reported as unverified.
function proofIntegrityRequirementMet(args: readonly string[], summary: OmegaProofReceiptStatusSummary | undefined): boolean {
  return !hasFlag(args, "--require-integrity") || summary?.integrity === "verified";
}
import { verdictCode } from "./telemetry/exit-reason.js";

// Imported last (hoisted) so the lines above keep their numbers.
import { readJsonInput } from "./run-spec-file.js";
