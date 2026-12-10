/**
 * Proof receipts: portable JSON records of what a check asserted and whether it held, for release
 * evidence that CI and reviewers can validate.
 *
 * An evidence receipt names its subject (an agent, a release, a suite) and lists checks, each with its
 * status and the assertions it made; its status follows from the checks unless you set one. A visual
 * receipt does the same for a UI surface, with screenshots. `omega proof` creates, validates and stores
 * them, and `omega schema proof-receipt` prints their JSON Schema.
 */
import type { JsonObject } from "./types.js";
import { OMEGA_PUBLISHED_DOCS_URL } from "./published-names.js"; import { omegaEvidenceIntegritySchema, verifyOmegaEvidenceIntegrity, withOmegaEvidenceIntegrity, type OmegaEvidenceIntegrity, type OmegaEvidenceIntegrityState } from "./evidence-integrity.js";

/** Protocol id of a visual proof receipt. */
export const OMEGA_BUILDER_VISUAL_PROOF_RECEIPT_PROTOCOL = "omega-builder-visual-proof/v0";
/** Protocol id of an evidence proof receipt. */
export const OMEGA_EVIDENCE_PROOF_RECEIPT_PROTOCOL = "omega-evidence-proof/v0";

/** A receipt's status: `passed`, `failed`, `warning` or `skipped`. */
export type OmegaProofReceiptStatus = "passed" | "failed" | "warning" | "skipped";
/** A check's status: the same values as a receipt's. */
export type OmegaProofReceiptCheckStatus = OmegaProofReceiptStatus;

/** The command that produced a visual receipt, so a reviewer can run it again. */
export interface OmegaVisualProofReceiptCommand {
  /** The package the script belongs to. */
  readonly package?: string;
  /** The script name. */
  readonly script?: string;
  /** The command to run from the repository root. */
  readonly recommendedRootCommand?: string;
  /** Arguments passed to the script. */
  readonly args?: readonly string[];
  /** Free-form JSON. */
  readonly metadata?: JsonObject;
}

/** One check in a proof receipt (visual or evidence): what was asserted, and whether it held. */
export interface OmegaVisualProofReceiptCheck {
  /** Check id. Required and non-empty. */
  readonly id: string;
  /** The check's status. */
  readonly status: OmegaProofReceiptCheckStatus;
  /** The viewport the check ran at, for a visual check, such as `1440x900`. */
  readonly viewport?: string;
  /**
   * What the check asserted, one statement each. At least one is required; blanks and duplicates are
   * removed.
   */
  readonly assertions: readonly string[];
  /** One-sentence result. */
  readonly summary?: string;
  /** Free-form JSON. */
  readonly metadata?: JsonObject;
}

/** Input to `createOmegaVisualProofReceipt`. `surface` and at least one check are required. */
export interface OmegaVisualProofReceiptInput {
  /** Protocol id. Defaults to `OMEGA_BUILDER_VISUAL_PROOF_RECEIPT_PROTOCOL`. */
  readonly protocol?: typeof OMEGA_BUILDER_VISUAL_PROOF_RECEIPT_PROTOCOL;
  /** Receipt status. Defaults to the status derived from the checks. */
  readonly status?: OmegaProofReceiptStatus;
  /** ISO-8601 time. Defaults to now. */
  readonly generatedAt?: string;
  /** The UI surface checked, such as a page or component name. Required. */
  readonly surface: string;
  /** The command that produced the receipt. */
  readonly command?: OmegaVisualProofReceiptCommand;
  /** The URL that was checked. */
  readonly url?: string;
  /** Screenshot paths, by name. */
  readonly screenshots?: Readonly<Record<string, string>>;
  /** The checks. At least one is required. */
  readonly checks: readonly OmegaVisualProofReceiptCheck[];
  /** Measured values, as JSON. */
  readonly metrics?: JsonObject;
  /** Free-form JSON. */
  readonly metadata?: JsonObject;
}

/** A visual proof receipt, as created by `createOmegaVisualProofReceipt`. */
export interface OmegaVisualProofReceipt extends Required<Pick<OmegaVisualProofReceiptInput, "protocol" | "status" | "generatedAt" | "surface" | "checks">> {
  readonly command?: OmegaVisualProofReceiptCommand;
  readonly url?: string;
  readonly screenshots?: Readonly<Record<string, string>>;
  readonly metrics?: JsonObject;
  readonly metadata?: JsonObject;
}

/** What an evidence receipt is about. */
export interface OmegaEvidenceProofReceiptSubject {
  /** The subject's kind, such as `agent`, `release` or `suite`. */
  readonly kind: string;
  /** The subject's id. */
  readonly id: string;
  /** A version or reference, such as `2.1.0` or a commit. */
  readonly ref?: string;
  /** Free-form JSON. */
  readonly metadata?: JsonObject;
}

/**
 * Input to `createOmegaEvidenceProofReceipt`. `surface`, `subject` and at least one check are required.
 */
export interface OmegaEvidenceProofReceiptInput {
  /** Protocol id. Defaults to `OMEGA_EVIDENCE_PROOF_RECEIPT_PROTOCOL`. */
  readonly protocol?: typeof OMEGA_EVIDENCE_PROOF_RECEIPT_PROTOCOL;
  /** Receipt status. Defaults to the status derived from the checks. */
  readonly status?: OmegaProofReceiptStatus;
  /** ISO-8601 time. Defaults to now. */
  readonly generatedAt?: string;
  /** The process or gate that produced the evidence, such as `support-bot-release-gate`. Required. */
  readonly surface: string;
  /** What the receipt is about. Required. */
  readonly subject: OmegaEvidenceProofReceiptSubject;
  /** The checks. At least one is required. */
  readonly checks: readonly OmegaVisualProofReceiptCheck[];
  /** Files or records backing the checks, grouped by name. */
  readonly evidenceRefs?: Readonly<Record<string, readonly string[]>>;
  /** Measured values, as JSON. */
  readonly metrics?: JsonObject;
  /** Free-form JSON. */
  readonly metadata?: JsonObject;
}

/** An evidence proof receipt, as created by `createOmegaEvidenceProofReceipt`. */
export interface OmegaEvidenceProofReceipt extends Required<Pick<OmegaEvidenceProofReceiptInput, "protocol" | "status" | "generatedAt" | "surface" | "subject" | "checks">> {
  readonly evidenceRefs?: Readonly<Record<string, readonly string[]>>;
  readonly metrics?: JsonObject;
  readonly metadata?: JsonObject;
}

/** Either kind of proof receipt. The `protocol` field tells them apart. */
export type OmegaProofReceipt = OmegaVisualProofReceipt | OmegaEvidenceProofReceipt;

/** A short verdict for a receipt, from `summarizeOmegaProofReceiptStatus`. */
export interface OmegaProofReceiptStatusSummary {
  /** The receipt's protocol. */
  readonly protocol: string;
  /** The receipt's declared status, as written. */
  readonly status: OmegaProofReceiptStatus;
  /** True only when the declared status is passed or warning AND no check failed. */
  readonly passed: boolean;
  /** The receipt's surface. */
  readonly surface?: string;
  /** The receipt's time. */
  readonly generatedAt?: string;
  /** Number of checks. */
  readonly checks: number;
  /** Number of failed checks. */
  readonly failedChecks: number;
  /** Number of checks with warnings. */
  readonly warningChecks: number;
  /** Number of skipped checks. */
  readonly skippedChecks: number;
  /** One line: protocol, status, surface and counts. */
  readonly summary: string;
}

/**
 * JSON Schema (draft 2020-12) for both kinds of proof receipt. `omega schema proof-receipt` prints it,
 * and `schemas/proof-receipt.schema.json` is a committed copy.
 */
export const omegaProofReceiptSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: `${OMEGA_PUBLISHED_DOCS_URL}schemas/proof-receipt.schema.json`,
  title: "Omega Proof Receipt",
  description:
    "Portable proof receipt contract for visual, command, release, and agent-review evidence that automation can validate before promotion.",
  oneOf: [{ $ref: "#/$defs/VisualProofReceipt" }, { $ref: "#/$defs/EvidenceProofReceipt" }],
  $defs: {
    JsonValue: {
      $anchor: "JsonValue",
      description: "Any JSON-compatible value.",
      oneOf: [
        { type: "null" },
        { type: "string" },
        { type: "number" },
        { type: "boolean" },
        { type: "array", items: { $ref: "#/$defs/JsonValue" } },
        {
          type: "object",
          additionalProperties: { $ref: "#/$defs/JsonValue" }
        }
      ]
    },
    JsonObject: {
      type: "object",
      additionalProperties: { $ref: "#/$defs/JsonValue" }
    },
    ProofReceiptStatus: {
      type: "string",
      enum: ["passed", "failed", "warning", "skipped"]
    },
    VisualProofReceiptCommand: {
      type: "object",
      additionalProperties: false,
      properties: {
        package: { type: "string", minLength: 1 },
        script: { type: "string", minLength: 1 },
        recommendedRootCommand: { type: "string", minLength: 1 },
        args: {
          type: "array",
          items: { type: "string" }
        },
        metadata: { $ref: "#/$defs/JsonObject" }
      }
    },
    VisualProofReceiptCheck: {
      type: "object",
      additionalProperties: false,
      required: ["id", "status", "assertions"],
      properties: {
        id: { type: "string", minLength: 1 },
        status: { $ref: "#/$defs/ProofReceiptStatus" },
        viewport: { type: "string", minLength: 1 },
        assertions: {
          type: "array",
          minItems: 1,
          items: { type: "string", minLength: 1 }
        },
        summary: { type: "string" },
        metadata: { $ref: "#/$defs/JsonObject" }
      }
    },
    VisualProofReceipt: {
      type: "object",
      additionalProperties: false,
      required: ["protocol", "status", "generatedAt", "surface", "checks"],
      properties: {
        protocol: { const: OMEGA_BUILDER_VISUAL_PROOF_RECEIPT_PROTOCOL },
        status: { $ref: "#/$defs/ProofReceiptStatus" },
        generatedAt: { type: "string", minLength: 1 },
        surface: { type: "string", minLength: 1 },
        command: { $ref: "#/$defs/VisualProofReceiptCommand" },
        url: { type: "string", minLength: 1 },
        screenshots: {
          type: "object",
          additionalProperties: { type: "string", minLength: 1 }
        },
        checks: {
          type: "array",
          minItems: 1,
          items: { $ref: "#/$defs/VisualProofReceiptCheck" }
        },
        metrics: { $ref: "#/$defs/JsonObject" },
        metadata: { $ref: "#/$defs/JsonObject" }, integrity: omegaEvidenceIntegritySchema
      }
    },
    EvidenceProofReceiptSubject: {
      type: "object",
      additionalProperties: false,
      required: ["kind", "id"],
      properties: {
        kind: { type: "string", minLength: 1 },
        id: { type: "string", minLength: 1 },
        ref: { type: "string", minLength: 1 },
        metadata: { $ref: "#/$defs/JsonObject" }
      }
    },
    EvidenceRefs: {
      type: "object",
      additionalProperties: {
        type: "array",
        items: { type: "string", minLength: 1 }
      }
    },
    EvidenceProofReceipt: {
      type: "object",
      additionalProperties: false,
      required: ["protocol", "status", "generatedAt", "surface", "subject", "checks"],
      properties: {
        protocol: { const: OMEGA_EVIDENCE_PROOF_RECEIPT_PROTOCOL },
        status: { $ref: "#/$defs/ProofReceiptStatus" },
        generatedAt: { type: "string", minLength: 1 },
        surface: { type: "string", minLength: 1 },
        subject: { $ref: "#/$defs/EvidenceProofReceiptSubject" },
        checks: {
          type: "array",
          minItems: 1,
          items: { $ref: "#/$defs/VisualProofReceiptCheck" }
        },
        evidenceRefs: { $ref: "#/$defs/EvidenceRefs" },
        metrics: { $ref: "#/$defs/JsonObject" },
        metadata: { $ref: "#/$defs/JsonObject" }, integrity: omegaEvidenceIntegritySchema
      }
    }
  }
} satisfies JsonObject;

/**
 * Builds a visual proof receipt. Its status, unless given, is `failed` when any check failed, `warning`
 * when any warned, `skipped` when every check was skipped, and `passed` otherwise.
 *
 * @param input - The surface, checks and optional command, URL and screenshots.
 * @returns The receipt.
 * @throws Error - When there are no checks, a check has no assertion or an invalid status, or `surface`
 * is blank.
 */
export function createOmegaVisualProofReceipt(input: OmegaVisualProofReceiptInput): OmegaVisualProofReceipt {
  const checks = input.checks.map((check, index) => normalizeProofReceiptCheck(check, `checks[${index}]`));
  if (checks.length === 0) {
    throw new Error("Omega visual proof receipt requires at least one check.");
  }
  const status = input.status ?? aggregateProofReceiptStatus(checks.map((check) => check.status));
  return withOmegaEvidenceIntegrity(cleanObject({
    protocol: input.protocol ?? OMEGA_BUILDER_VISUAL_PROOF_RECEIPT_PROTOCOL,
    status,
    generatedAt: optionalText(input.generatedAt) ?? new Date().toISOString(),
    surface: requiredText(input.surface, "surface"),
    command: normalizeVisualProofCommand(input.command),
    url: optionalText(input.url),
    screenshots: normalizeStringRecord(input.screenshots),
    checks,
    metrics: input.metrics,
    metadata: input.metadata
  })) as unknown as OmegaVisualProofReceipt;
}

/**
 * Builds an evidence proof receipt. Its status, unless given, is `failed` when any check failed,
 * `warning` when any warned, `skipped` when every check was skipped, and `passed` otherwise.
 *
 * @param input - The surface, subject, checks and optional evidence references and metrics.
 * @returns The receipt.
 * @throws Error - When there are no checks, a check has no assertion or an invalid status, or a
 * required text field is blank.
 *
 * @example
 * ```ts
 * import { createOmegaEvidenceProofReceipt } from "@omega/core";
 *
 * const receipt = createOmegaEvidenceProofReceipt({
 *   surface: "support-bot-release-gate",
 *   subject: { kind: "agent", id: "support-bot", ref: "2.1.0" },
 *   checks: [{ id: "eval-suite", status: "passed", assertions: ["omega eval: 12/12 cases passed"] }],
 *   evidenceRefs: { eval: ["eval-results.json"] }
 * });
 * ```
 * Recipe 59 (`examples/cookbook/59-proof-receipts-and-promotion-ledger`) builds and gates on one.
 */
export function createOmegaEvidenceProofReceipt(input: OmegaEvidenceProofReceiptInput): OmegaEvidenceProofReceipt {
  const checks = input.checks.map((check, index) => normalizeProofReceiptCheck(check, `checks[${index}]`));
  if (checks.length === 0) {
    throw new Error("Omega evidence proof receipt requires at least one check.");
  }
  const status = input.status ?? aggregateProofReceiptStatus(checks.map((check) => check.status));
  return withOmegaEvidenceIntegrity(cleanObject({
    protocol: input.protocol ?? OMEGA_EVIDENCE_PROOF_RECEIPT_PROTOCOL,
    status,
    generatedAt: optionalText(input.generatedAt) ?? new Date().toISOString(),
    surface: requiredText(input.surface, "surface"),
    subject: normalizeEvidenceProofSubject(input.subject),
    checks,
    evidenceRefs: normalizeStringListRecord(input.evidenceRefs),
    metrics: input.metrics,
    metadata: input.metadata
  })) as unknown as OmegaEvidenceProofReceipt;
}

/**
 * Validates a value as a proof receipt of either kind and returns it typed.
 *
 * @param value - Any value, typically parsed JSON.
 * @returns The receipt.
 * @throws Error - "Invalid OmegaProofReceipt:" followed by one line per issue.
 */
export function parseOmegaProofReceipt(value: unknown): OmegaProofReceipt {
  const validation = validateOmegaProofReceipt(value);
  if (!validation.ok) {
    throw new Error(`Invalid OmegaProofReceipt:\n${validation.issues.map((issue) => `${issue.path}: ${issue.message}`).join("\n")}`);
  }
  return value as OmegaProofReceipt;
}

/**
 * Validates a value as a visual proof receipt and returns it typed.
 *
 * @param value - Any value.
 * @returns The receipt.
 * @throws Error - "Invalid OmegaVisualProofReceipt:" followed by one line per issue.
 */
export function parseOmegaVisualProofReceipt(value: unknown): OmegaVisualProofReceipt {
  const validation = validateOmegaVisualProofReceipt(value);
  if (!validation.ok) {
    throw new Error(`Invalid OmegaVisualProofReceipt:\n${validation.issues.map((issue) => `${issue.path}: ${issue.message}`).join("\n")}`);
  }
  return value as OmegaVisualProofReceipt;
}

/**
 * Checks a value against the proof receipt contract, dispatching on `protocol`, without throwing.
 *
 * @param value - Any value.
 * @returns `ok` and every issue found. An unknown protocol is an issue.
 */
export function validateOmegaProofReceipt(value: unknown): { readonly ok: boolean; readonly issues: readonly { readonly path: string; readonly message: string }[] } {
  const issues: { path: string; message: string }[] = [];
  if (!isJsonObject(value)) {
    issues.push({ path: "$", message: "Proof receipt must be an object." });
    return { ok: false, issues };
  }
  if (value.protocol === OMEGA_BUILDER_VISUAL_PROOF_RECEIPT_PROTOCOL) {
    validateVisualProofReceipt(value, "$", issues);
  } else if (value.protocol === OMEGA_EVIDENCE_PROOF_RECEIPT_PROTOCOL) {
    validateEvidenceProofReceipt(value, "$", issues);
  } else {
    requireString(value.protocol, "$.protocol", issues);
    if (typeof value.protocol === "string" && value.protocol.trim().length > 0) {
      issues.push({ path: "$.protocol", message: `Unsupported proof receipt protocol: ${value.protocol}.` });
    }
  }
  return { ok: issues.length === 0, issues };
}

/**
 * Checks a value against the visual proof receipt contract without throwing.
 *
 * @param value - Any value.
 * @returns `ok` and every issue found.
 */
export function validateOmegaVisualProofReceipt(value: unknown): { readonly ok: boolean; readonly issues: readonly { readonly path: string; readonly message: string }[] } {
  const issues: { path: string; message: string }[] = [];
  validateVisualProofReceipt(value, "$", issues);
  return { ok: issues.length === 0, issues };
}

/**
 * @param value - Any value.
 * @returns Whether it is a valid visual proof receipt.
 */
export function isOmegaVisualProofReceipt(value: unknown): value is OmegaVisualProofReceipt {
  return validateOmegaVisualProofReceipt(value).ok;
}

/**
 * @param value - Any value.
 * @returns Whether it is a valid evidence proof receipt.
 */
export function isOmegaEvidenceProofReceipt(value: unknown): value is OmegaEvidenceProofReceipt {
  return validateOmegaProofReceipt(value).ok && isJsonObject(value) && value.protocol === OMEGA_EVIDENCE_PROOF_RECEIPT_PROTOCOL;
}

/**
 * @param value - Any value.
 * @returns Whether it is a valid proof receipt of either kind.
 */
export function isOmegaProofReceipt(value: unknown): value is OmegaProofReceipt {
  return validateOmegaProofReceipt(value).ok;
}

/**
 * Summarizes a receipt's verdict and check counts.
 *
 * @param value - A proof receipt, or any value.
 * @returns The summary, or `undefined` when the value is not an object with a known protocol.
 * @throws Error - When the value has a known protocol but is not a valid receipt.
 */
export function summarizeOmegaProofReceiptStatus(value: unknown): OmegaProofReceiptStatusSummary | undefined {
  if (!isJsonObject(value)) {
    return undefined;
  }
  if (value.protocol === OMEGA_BUILDER_VISUAL_PROOF_RECEIPT_PROTOCOL) {
    const receipt = parseOmegaVisualProofReceipt(value);
    return withProofReceiptIntegrity(value, summarizeProofReceipt(
      receipt.protocol,
      receipt.status,
      receipt.surface,
      receipt.generatedAt,
      receipt.checks
    ));
  }
  if (value.protocol === OMEGA_EVIDENCE_PROOF_RECEIPT_PROTOCOL) {
    const receipt = parseOmegaProofReceipt(value) as OmegaEvidenceProofReceipt;
    return withProofReceiptIntegrity(value, summarizeProofReceipt(
      receipt.protocol,
      receipt.status,
      receipt.surface,
      receipt.generatedAt,
      receipt.checks,
      `subject=${receipt.subject.kind}:${receipt.subject.id}`
    ));
  }
  return undefined;
}

/**
 * @param receipt - A proof receipt.
 * @returns The receipt as plain JSON, with only its own fields.
 */
export function omegaProofReceiptToJson(receipt: OmegaProofReceipt): JsonObject {
  if (receipt.protocol === OMEGA_EVIDENCE_PROOF_RECEIPT_PROTOCOL) {
    return cleanObject({
      protocol: receipt.protocol,
      status: receipt.status,
      generatedAt: receipt.generatedAt,
      surface: receipt.surface,
      subject: receipt.subject,
      checks: receipt.checks.map((check) => ({ ...check })),
      evidenceRefs: receipt.evidenceRefs,
      metrics: receipt.metrics,
      metadata: receipt.metadata
    }) as unknown as JsonObject;
  }
  return cleanObject({
    protocol: receipt.protocol,
    status: receipt.status,
    generatedAt: receipt.generatedAt,
    surface: receipt.surface,
    command: receipt.command,
    url: receipt.url,
    screenshots: receipt.screenshots,
    checks: receipt.checks.map((check) => ({ ...check })),
    metrics: receipt.metrics,
    metadata: receipt.metadata
  }) as unknown as JsonObject;
}

function summarizeProofReceipt(
  protocol: string,
  status: OmegaProofReceiptStatus,
  surface: string,
  generatedAt: string,
  checks: readonly OmegaVisualProofReceiptCheck[],
  extra?: string
): OmegaProofReceiptStatusSummary {
  const failedChecks = checks.filter((check) => check.status === "failed").length;
  const warningChecks = checks.filter((check) => check.status === "warning").length;
  const skippedChecks = checks.filter((check) => check.status === "skipped").length;
  // A receipt whose checks contradict its declared status never passes: `status` stays as written (so a
  // reader sees what was claimed), but a failed check keeps `passed` false and `--require-passed` fails.
  const passed = (status === "passed" || status === "warning") && failedChecks === 0;
  const summary = [
    `${protocol}`,
    `status=${status}`,
    `surface=${surface}`,
    ...(extra !== undefined ? [extra] : []),
    `checks=${checks.length}`,
    ...(failedChecks > 0 ? [`failed=${failedChecks}`] : []),
    ...(warningChecks > 0 ? [`warnings=${warningChecks}`] : []),
    ...(skippedChecks > 0 ? [`skipped=${skippedChecks}`] : [])
  ].join(" ");
  return {
    protocol,
    status,
    passed,
    surface,
    generatedAt,
    checks: checks.length,
    failedChecks,
    warningChecks,
    skippedChecks,
    summary
  };
}

function normalizeProofReceiptCheck(check: OmegaVisualProofReceiptCheck, path: string): OmegaVisualProofReceiptCheck {
  const assertions = uniqueStrings(check.assertions.map((assertion) => assertion.trim()).filter(Boolean));
  if (assertions.length === 0) {
    throw new Error(`Omega proof receipt requires ${path}.assertions.`);
  }
  if (!isProofReceiptStatus(check.status)) {
    throw new Error(`Omega proof receipt ${path}.status must be passed, failed, warning, or skipped.`);
  }
  return cleanObject({
    id: requiredText(check.id, `${path}.id`),
    status: check.status,
    viewport: optionalText(check.viewport),
    assertions,
    summary: optionalText(check.summary),
    metadata: check.metadata
  }) as unknown as OmegaVisualProofReceiptCheck;
}

function normalizeEvidenceProofSubject(subject: OmegaEvidenceProofReceiptSubject): OmegaEvidenceProofReceiptSubject {
  return cleanObject({
    kind: requiredText(subject.kind, "subject.kind"),
    id: requiredText(subject.id, "subject.id"),
    ref: optionalText(subject.ref),
    metadata: subject.metadata
  }) as unknown as OmegaEvidenceProofReceiptSubject;
}

function normalizeStringListRecord(value: Readonly<Record<string, readonly string[]>> | undefined): Readonly<Record<string, readonly string[]>> | undefined {
  if (value === undefined) {
    return undefined;
  }
  const output: Record<string, string[]> = {};
  for (const [rawKey, rawItems] of Object.entries(value)) {
    const key = rawKey.trim();
    const items = uniqueStrings(rawItems.map((item) => item.trim()).filter(Boolean));
    if (key.length > 0 && items.length > 0) {
      output[key] = items;
    }
  }
  return cleanObject(output) as Readonly<Record<string, readonly string[]>>;
}

function normalizeVisualProofCommand(command: OmegaVisualProofReceiptCommand | undefined): OmegaVisualProofReceiptCommand | undefined {
  if (command === undefined) {
    return undefined;
  }
  return cleanObject({
    package: optionalText(command.package),
    script: optionalText(command.script),
    recommendedRootCommand: optionalText(command.recommendedRootCommand),
    args: command.args?.map((arg) => arg.trim()).filter(Boolean),
    metadata: command.metadata
  }) as unknown as OmegaVisualProofReceiptCommand;
}

function validateVisualProofReceipt(value: unknown, path: string, issues: { path: string; message: string }[]): void {
  if (!isJsonObject(value)) {
    issues.push({ path, message: "Proof receipt must be an object." });
    return;
  }
  requireString(value.protocol, `${path}.protocol`, issues);
  if (value.protocol !== OMEGA_BUILDER_VISUAL_PROOF_RECEIPT_PROTOCOL) {
    issues.push({ path: `${path}.protocol`, message: `Unsupported proof receipt protocol: ${String(value.protocol)}.` });
  }
  requireProofReceiptStatus(value.status, `${path}.status`, issues);
  requireString(value.generatedAt, `${path}.generatedAt`, issues);
  requireString(value.surface, `${path}.surface`, issues);
  if (value.command !== undefined) {
    validateVisualProofCommand(value.command, `${path}.command`, issues);
  }
  if (value.url !== undefined) {
    requireString(value.url, `${path}.url`, issues);
  }
  if (value.screenshots !== undefined) {
    validateStringRecord(value.screenshots, `${path}.screenshots`, issues);
  }
  if (!Array.isArray(value.checks) || value.checks.length === 0) {
    issues.push({ path: `${path}.checks`, message: "Proof receipt requires at least one check." });
  } else {
    value.checks.forEach((check, index) => validateVisualProofCheck(check, `${path}.checks[${index}]`, issues));
  }
  if (value.metrics !== undefined && !isJsonObject(value.metrics)) {
    issues.push({ path: `${path}.metrics`, message: "Proof receipt metrics must be an object." });
  }
  if (value.metadata !== undefined && !isJsonObject(value.metadata)) {
    issues.push({ path: `${path}.metadata`, message: "Proof receipt metadata must be an object." });
  }
}

function validateEvidenceProofReceipt(value: unknown, path: string, issues: { path: string; message: string }[]): void {
  if (!isJsonObject(value)) {
    issues.push({ path, message: "Proof receipt must be an object." });
    return;
  }
  requireString(value.protocol, `${path}.protocol`, issues);
  if (value.protocol !== OMEGA_EVIDENCE_PROOF_RECEIPT_PROTOCOL) {
    issues.push({ path: `${path}.protocol`, message: `Unsupported proof receipt protocol: ${String(value.protocol)}.` });
  }
  requireProofReceiptStatus(value.status, `${path}.status`, issues);
  requireString(value.generatedAt, `${path}.generatedAt`, issues);
  requireString(value.surface, `${path}.surface`, issues);
  validateEvidenceProofSubject(value.subject, `${path}.subject`, issues);
  if (!Array.isArray(value.checks) || value.checks.length === 0) {
    issues.push({ path: `${path}.checks`, message: "Proof receipt requires at least one check." });
  } else {
    value.checks.forEach((check, index) => validateVisualProofCheck(check, `${path}.checks[${index}]`, issues));
  }
  if (value.evidenceRefs !== undefined) {
    validateStringListRecord(value.evidenceRefs, `${path}.evidenceRefs`, issues);
  }
  if (value.metrics !== undefined && !isJsonObject(value.metrics)) {
    issues.push({ path: `${path}.metrics`, message: "Proof receipt metrics must be an object." });
  }
  if (value.metadata !== undefined && !isJsonObject(value.metadata)) {
    issues.push({ path: `${path}.metadata`, message: "Proof receipt metadata must be an object." });
  }
}

function validateEvidenceProofSubject(value: unknown, path: string, issues: { path: string; message: string }[]): void {
  if (!isJsonObject(value)) {
    issues.push({ path, message: "Proof receipt subject must be an object." });
    return;
  }
  requireString(value.kind, `${path}.kind`, issues);
  requireString(value.id, `${path}.id`, issues);
  if (value.ref !== undefined) {
    requireString(value.ref, `${path}.ref`, issues);
  }
  if (value.metadata !== undefined && !isJsonObject(value.metadata)) {
    issues.push({ path: `${path}.metadata`, message: "Proof receipt subject metadata must be an object." });
  }
}

function validateVisualProofCommand(value: unknown, path: string, issues: { path: string; message: string }[]): void {
  if (!isJsonObject(value)) {
    issues.push({ path, message: "Proof receipt command must be an object." });
    return;
  }
  for (const key of ["package", "script", "recommendedRootCommand"] as const) {
    if (value[key] !== undefined) {
      requireString(value[key], `${path}.${key}`, issues);
    }
  }
  if (value.args !== undefined && (!Array.isArray(value.args) || !value.args.every((item) => typeof item === "string" && item.trim().length > 0))) {
    issues.push({ path: `${path}.args`, message: "Proof receipt command args must be non-empty strings." });
  }
  if (value.metadata !== undefined && !isJsonObject(value.metadata)) {
    issues.push({ path: `${path}.metadata`, message: "Proof receipt command metadata must be an object." });
  }
}

function validateVisualProofCheck(value: unknown, path: string, issues: { path: string; message: string }[]): void {
  if (!isJsonObject(value)) {
    issues.push({ path, message: "Proof receipt check must be an object." });
    return;
  }
  requireString(value.id, `${path}.id`, issues);
  requireProofReceiptStatus(value.status, `${path}.status`, issues);
  if (value.viewport !== undefined) {
    requireString(value.viewport, `${path}.viewport`, issues);
  }
  if (!Array.isArray(value.assertions) || value.assertions.length === 0 || !value.assertions.every((item) => typeof item === "string" && item.trim().length > 0)) {
    issues.push({ path: `${path}.assertions`, message: "Proof receipt check requires at least one non-empty assertion." });
  }
  if (value.summary !== undefined) {
    requireString(value.summary, `${path}.summary`, issues);
  }
  if (value.metadata !== undefined && !isJsonObject(value.metadata)) {
    issues.push({ path: `${path}.metadata`, message: "Proof receipt check metadata must be an object." });
  }
}

function validateStringRecord(value: unknown, path: string, issues: { path: string; message: string }[]): void {
  if (!isJsonObject(value)) {
    issues.push({ path, message: "Expected an object of string paths." });
    return;
  }
  for (const [key, item] of Object.entries(value)) {
    if (typeof item !== "string" || item.trim().length === 0) {
      issues.push({ path: `${path}.${key}`, message: "Expected a non-empty string path." });
    }
  }
}

function validateStringListRecord(value: unknown, path: string, issues: { path: string; message: string }[]): void {
  if (!isJsonObject(value)) {
    issues.push({ path, message: "Expected an object of string arrays." });
    return;
  }
  for (const [key, items] of Object.entries(value)) {
    if (!Array.isArray(items) || !items.every((item) => typeof item === "string" && item.trim().length > 0)) {
      issues.push({ path: `${path}.${key}`, message: "Expected an array of non-empty string refs." });
    }
  }
}

function requireProofReceiptStatus(value: unknown, path: string, issues: { path: string; message: string }[]): void {
  if (!isProofReceiptStatus(value)) {
    issues.push({ path, message: "Expected passed, failed, warning, or skipped." });
  }
}

function requireString(value: unknown, path: string, issues: { path: string; message: string }[]): void {
  if (typeof value !== "string" || value.trim().length === 0) {
    issues.push({ path, message: "Expected a non-empty string." });
  }
}

function aggregateProofReceiptStatus(statuses: readonly OmegaProofReceiptStatus[]): OmegaProofReceiptStatus {
  if (statuses.some((status) => status === "failed")) {
    return "failed";
  }
  if (statuses.some((status) => status === "warning")) {
    return "warning";
  }
  if (statuses.every((status) => status === "skipped")) {
    return "skipped";
  }
  return "passed";
}

function requiredText(value: string | undefined, field: string): string {
  const text = value?.trim() ?? "";
  if (text.length === 0) {
    throw new Error(`Omega proof receipt requires ${field}.`);
  }
  return text;
}

function optionalText(value: string | undefined): string | undefined {
  const text = value?.trim();
  return text ? text : undefined;
}

function normalizeStringRecord(value: Readonly<Record<string, string>> | undefined): Readonly<Record<string, string>> | undefined {
  if (value === undefined) {
    return undefined;
  }
  const output: Record<string, string> = {};
  for (const [rawKey, rawItem] of Object.entries(value)) {
    const key = rawKey.trim();
    const item = rawItem.trim();
    if (key.length > 0 && item.length > 0) {
      output[key] = item;
    }
  }
  return cleanObject(output) as Readonly<Record<string, string>>;
}

function isProofReceiptStatus(value: unknown): value is OmegaProofReceiptStatus {
  return value === "passed" || value === "failed" || value === "warning" || value === "skipped";
}

function uniqueStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values));
}

function isJsonObject(value: unknown): value is JsonObject {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function cleanObject<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T;
}

// Known issue #80: a receipt records a sha256 digest of its content where it is created, and its summary says
// whether the digest holds. Declared here, by interface merging, so the line numbers above are unchanged.
export interface OmegaVisualProofReceipt {
  /** sha256 of the receipt's canonical JSON without this field, recorded by `createOmegaVisualProofReceipt`. */
  readonly integrity?: OmegaEvidenceIntegrity;
}

export interface OmegaEvidenceProofReceipt {
  /** sha256 of the receipt's canonical JSON without this field, recorded by `createOmegaEvidenceProofReceipt`. */
  readonly integrity?: OmegaEvidenceIntegrity;
}

export interface OmegaProofReceiptStatusSummary {
  /**
   * `verified` when the receipt's digest matches its content, `unverified` when it records none (written by hand
   * or before digests; still readable), `mismatch` when it changed after it was written. A mismatch never passes.
   */
  readonly integrity?: OmegaEvidenceIntegrityState;
}

function withProofReceiptIntegrity(value: unknown, summary: OmegaProofReceiptStatusSummary): OmegaProofReceiptStatusSummary {
  const integrity = verifyOmegaEvidenceIntegrity(value).state;
  return { ...summary, passed: summary.passed && integrity !== "mismatch", integrity };
}
