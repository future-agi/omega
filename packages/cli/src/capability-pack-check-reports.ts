// Capability-pack check reports: the file `omega capability-packs check` writes after it runs a pack's doctor or eval
// commands, and the only supplied evidence `plan` and `install` accept for the doctor_passed and eval_passed gates
// (`--doctor-report`, `--eval-report`). A bare `--doctor-passed`/`--eval-passed` is not evidence. A report counts only
// when it is:
// - shaped as below, with a passing run of each of its commands;
// - bound to this pack: its id, its version, and its content fingerprint (`pack.integrity.fingerprint`, which covers
//   the source files, the normalized manifest and the source version);
// - made by the same check: the same omega version and the same commands the invocation would run (its
//   `--doctor-command`/`--eval-command`, else the pack's own);
// - no older than CAPABILITY_PACK_CHECK_REPORT_MAX_AGE_MS (24 hours), and not dated in the future.
// Every read of the file is an own-field read. A report is not signed: it is bound to the pack, not to whoever made it.

import type { CapabilityPackCommandLabel, CapabilityPackCommandReport, CapabilityPackCommandRun, CapabilityPackManifest } from "@omega/core";
import { cutForDisplay } from "./display-cut.js";

/** The `kind` of a check report file. */
export const CAPABILITY_PACK_CHECK_REPORT_KIND = "omega.capability-pack.check-report.v1";
/** How old a check report may be when it is used: 24 hours. */
export const CAPABILITY_PACK_CHECK_REPORT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** How far in the future a report's time may be (clock skew between machines). */
const FUTURE_SKEW_MS = 5 * 60 * 1000;

/** A check report file: one doctor or eval run, bound to the pack it checked and the omega that ran it. */
export interface CapabilityPackCheckReportFile {
  readonly kind: typeof CAPABILITY_PACK_CHECK_REPORT_KIND;
  readonly label: CapabilityPackCommandLabel;
  readonly packId: string;
  readonly packVersion: string;
  /** The pack's content fingerprint (`pack.integrity.fingerprint`). */
  readonly fingerprint: string;
  /** The omega version that ran the check. */
  readonly omegaVersion: string;
  /** The commands that were run, in order. */
  readonly commands: readonly string[];
  readonly createdAt: string;
  readonly report: CapabilityPackCommandReport;
}

export type CapabilityPackCheckReportVerification =
  | { readonly ok: true; readonly report: CapabilityPackCommandReport }
  | { readonly ok: false; readonly reason: string };

/** The check report file for a run of `label` over `pack`. */
export function createCapabilityPackCheckReportFile(
  pack: CapabilityPackManifest, report: CapabilityPackCommandReport, commands: readonly string[], omegaVersion: string, now: Date
): CapabilityPackCheckReportFile {
  return {
    kind: CAPABILITY_PACK_CHECK_REPORT_KIND, label: report.label, packId: pack.id, packVersion: pack.version, fingerprint: pack.integrity.fingerprint,
    omegaVersion, commands: [...commands], createdAt: now.toISOString(), report
  };
}

/** Whether `value` (a parsed report file) is a passing `label` check of this pack by this omega, recent enough to use. */
export function verifyCapabilityPackCheckReportFile(value: unknown, expected: {
  readonly pack: CapabilityPackManifest;
  readonly label: CapabilityPackCommandLabel;
  readonly omegaVersion: string;
  /** The commands the invocation would run: the report must have run exactly these. */
  readonly commands: readonly string[];
  readonly now: Date;
}): CapabilityPackCheckReportVerification {
  const refuse = (reason: string): CapabilityPackCheckReportVerification => ({ ok: false, reason });
  if (!isRecord(value)) return refuse("the report is not a JSON object");
  if (own(value, "kind") !== CAPABILITY_PACK_CHECK_REPORT_KIND) return refuse(`the report is not a ${CAPABILITY_PACK_CHECK_REPORT_KIND} file`);
  if (own(value, "label") !== expected.label) return refuse(`the report is not a ${expected.label} report`);
  const { pack } = expected;
  if (own(value, "packId") !== pack.id) return refuse(`the report is for another pack (${describe(own(value, "packId"))}, not ${pack.id})`);
  if (own(value, "packVersion") !== pack.version) {
    return refuse(`the report is for another version of the pack (${describe(own(value, "packVersion"))}, not ${pack.version})`);
  }
  if (own(value, "fingerprint") !== pack.integrity.fingerprint) return refuse("the report is for other pack content (its fingerprint does not match)");
  if (own(value, "omegaVersion") !== expected.omegaVersion) {
    return refuse(`the report was made by another omega version (${describe(own(value, "omegaVersion"))}, not ${expected.omegaVersion})`);
  }
  const commands = stringList(own(value, "commands"));
  if (commands === undefined || commands.length === 0) return refuse("the report names no commands");
  if (!sameList(commands, expected.commands)) return refuse("the report ran other commands than this check runs");
  const createdAt = own(value, "createdAt");
  const at = typeof createdAt === "string" ? Date.parse(createdAt) : Number.NaN;
  if (!Number.isFinite(at)) return refuse("the report has no valid createdAt");
  const maxAgeMs = CAPABILITY_PACK_CHECK_REPORT_MAX_AGE_MS;
  if (expected.now.getTime() - at > maxAgeMs) return refuse(`the report is older than ${String(Math.round(maxAgeMs / 3_600_000))} hours; run the check again`);
  if (at - expected.now.getTime() > FUTURE_SKEW_MS) return refuse("the report is dated in the future");
  const report = commandReport(own(value, "report"), expected.label);
  if (report === undefined) return refuse("the report's run is not a command report");
  if (!report.passed || report.results.some((result) => result.exitCode !== 0)) return refuse(`the report's ${expected.label} run did not pass`);
  if (!sameList(report.results.map((result) => result.command), commands)) return refuse("the report's runs do not match its commands");
  return { ok: true, report };
}

function commandReport(value: unknown, label: CapabilityPackCommandLabel): CapabilityPackCommandReport | undefined {
  if (!isRecord(value) || own(value, "label") !== label || typeof own(value, "passed") !== "boolean") return undefined;
  const results = own(value, "results");
  if (!Array.isArray(results) || results.length === 0) return undefined;
  const runs: CapabilityPackCommandRun[] = [];
  for (const item of results) {
    const run = commandRun(item, label);
    if (run === undefined) return undefined;
    runs.push(run);
  }
  const createdAt = own(value, "createdAt");
  return {
    label, passed: own(value, "passed") === true, results: runs, ...(typeof createdAt === "string" ? { createdAt } : {}), source: "check-report"
  };
}

function commandRun(value: unknown, label: CapabilityPackCommandLabel): CapabilityPackCommandRun | undefined {
  if (!isRecord(value)) return undefined;
  const command = own(value, "command"), cwd = own(value, "cwd"), exitCode = own(value, "exitCode"), signal = own(value, "signal");
  const durationMs = own(value, "durationMs"), stdout = own(value, "stdout"), stderr = own(value, "stderr"), outputTruncated = own(value, "outputTruncated");
  if (own(value, "label") !== label || typeof command !== "string" || typeof cwd !== "string") return undefined;
  if (!(exitCode === null || (typeof exitCode === "number" && Number.isInteger(exitCode)))) return undefined;
  if (!(signal === null || typeof signal === "string") || typeof durationMs !== "number" || typeof stdout !== "string" || typeof stderr !== "string") return undefined;
  if (typeof outputTruncated !== "boolean") return undefined;
  return { label, command, cwd, exitCode, signal, durationMs, stdout, stderr, outputTruncated };
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function own(value: Readonly<Record<string, unknown>>, key: string): unknown {
  return Object.hasOwn(value, key) ? value[key] : undefined;
}

function stringList(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((item): item is string => typeof item === "string") ? [...value] : undefined;
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

function describe(value: unknown): string {
  return typeof value === "string" ? cutForDisplay(value, 200) : "none";
}
