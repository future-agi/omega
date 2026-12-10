// `omega deploy sbom` and `omega deploy vulnerabilities`: a deployed revision's software list (CycloneDX 1.5) and its
// report-only vulnerability findings (omega-vulns/1), read from the control plane through the typed deployments client.
// The revision defaults to the live one, read from the deployment. Each request is sent once; nothing here gates.
import { closeSync, constants, fchmodSync, lstatSync, openSync, statSync, unlinkSync, writeSync } from "node:fs";
import path from "node:path";
import {
  DEPLOYMENT_VULNERABILITY_SEVERITIES, type DeploymentOsVulnerabilityFinding, type DeploymentRevisionVulnerabilities, type DeploymentVulnerabilityFinding,
  type DeploymentVulnerabilitySeverity
} from "@omega/agent-server";
import type { DeployArgs, DeployCommandIo } from "./deploy-command.js";
import { createDeployOutputRedactor, type DeployOutputRedactor } from "./deploy-connection-output.js";
import { managementFailure, managementName, openManagementSession, type DeploymentClientFactory, type ManagementSession } from "./deploy-list.js";
import { cutForDisplay } from "./display-cut.js";
import { ownField } from "./own-fields.js";

/** How many components the human summary lists before it says how many more there are. */
const SHOWN_COMPONENTS = 20;

/** A bad --severity or --revision value for sbom or vulnerabilities: a usage error, so omega deploy exits 2. */
export class DeploySbomUsageError extends Error {}

/** --severity: one value of the contract's scale, any case; refused before any request. */
export function severityOption(value: string): DeploymentVulnerabilitySeverity {
  const upper = value.toUpperCase();
  const found = DEPLOYMENT_VULNERABILITY_SEVERITIES.find((item) => item === upper);
  if (found === undefined) throw new DeploySbomUsageError("--severity must be CRITICAL, HIGH, MODERATE, LOW or UNKNOWN (the contract's scale, highest first).");
  return found;
}

/** A filesystem error's own code, such as ENOSPC. */
function fsCode(error: unknown): string {
  const code = error instanceof Error ? ownField(error, "code") : undefined;
  return typeof code === "string" ? code : "unknown error";
}

/**
 * --out for sbom, before any request: a new file only (an existing path, a symlink included, is refused), in a folder
 * that exists; a path that cannot be checked is refused too, so no SBOM is downloaded for a file that cannot be written.
 * The folder may be reached through a symlink (macOS /tmp is one); only the file itself must not be a link.
 */
export function sbomOutCheck(out: string): void {
  let entry: ReturnType<typeof lstatSync> | undefined;
  try { entry = lstatSync(out, { throwIfNoEntry: false }); } catch (error) { throw new Error(`--out ${out}: cannot check it (${fsCode(error)}). Choose another --out.`); }
  if (entry !== undefined) throw new Error(`--out ${out} already exists; omega deploy sbom writes a new file only. Choose another --out.`);
  const folder = path.dirname(out);
  let parent: ReturnType<typeof statSync> | undefined;
  try { parent = statSync(folder, { throwIfNoEntry: false }); } catch (error) { throw new Error(`--out ${out}: cannot check its folder ${folder} (${fsCode(error)}). Choose another --out.`); }
  if (parent === undefined || !parent.isDirectory()) throw new Error(`--out ${out}: its folder ${folder} ${parent === undefined ? "does not exist" : "is not a folder"}. Create it, or choose another --out.`);
}

/** The revision to read: --revision, else the live one from GET /workspace/deployments/{id}. */
async function targetRevision(session: ManagementSession, parsed: DeployArgs, id: string, name: string): Promise<number> {
  const given = ownField(parsed, "revision");
  if (given !== undefined) return given;
  const detail = await session.client.get(id);
  if (detail.liveRevision === null) throw new Error(`${name} has no live revision; choose one with --revision <n>.`);
  return detail.liveRevision;
}

export async function deploySbomCommand(
  parsed: DeployArgs, io: DeployCommandIo, output: DeployOutputRedactor = createDeployOutputRedactor(), connect?: DeploymentClientFactory
): Promise<number> {
  const name = managementName(parsed);
  const out = ownField(parsed, "out");
  if (out !== undefined) sbomOutCheck(out);
  const session = openManagementSession(parsed, io, output, connect);
  try {
    if (session.client.revisionSbom === undefined) throw new Error("This deployment client does not support revision SBOMs.");
    const found = await session.find(name);
    const revision = await targetRevision(session, parsed, found.id, name);
    const sbom = await session.client.revisionSbom(found.id, revision);
    const count = sbom.components.length;
    const summary = `${name} revision ${revision} SBOM: ${sbom.format} ${sbom.specVersion}, ${count} component${count === 1 ? "" : "s"}; OS packages: ${sbom.osInventory ?? "not reported"}.`;
    // The output redactor keeps keys as they are; a server-supplied document can carry a credential as a key, so its
    // keys are masked here, through the session's own redaction (a JSON string round trip), before it is printed or written.
    const collisions = { renamed: 0 };
    const document = maskedKeys(sbom.document, (key) => JSON.parse(session.jsonLine(key)) as string, collisions);
    // One line on stderr, never a raw key: the count only.
    if (collisions.renamed > 0) io.printError(session.safe(`Note: ${collisions.renamed} SBOM key(s) masked to the same text; numbered " (2)", " (3)" … to keep each.`));
    if (out !== undefined) {
      writeNewFile(out, `${session.jsonLine(document)}\n`);
      io.print(session.safe(`Wrote ${out} (${summary})`));
      return 0;
    }
    const shown = sbom.components.filter((_item, index) => index < SHOWN_COMPONENTS);
    session.emit(document, [
      summary,
      // Masked (the bearer included) before the cut, so a cut never leaves a credential's start behind.
      ...shown.map((item) => `  ${cutForDisplay(session.safe(item.name), 80, "…")}  ${cutForDisplay(session.safe(item.version), 40, "…")}`),
      ...(count > shown.length ? [`  … and ${count - shown.length} more; --json or --out <new file> lists all.`] : [])
    ]);
    return 0;
  } catch (error) {
    throw managementFailure(error, parsed);
  }
}

/**
 * A JSON value with every object key passed through `mask`; arrays and values are kept (values are masked on output).
 * A key whose masked text is already taken gets the first unused `<masked> (2)`, `(3)` …, so no entry is lost; each
 * rename is counted in `collisions`.
 */
function maskedKeys(value: unknown, mask: (key: string) => string, collisions: { renamed: number }): unknown {
  if (Array.isArray(value)) return value.map((item: unknown) => maskedKeys(item, mask, collisions));
  if (value === null || typeof value !== "object") return value;
  const copy = Object.create(null) as Record<string, unknown>;
  for (const key of Object.keys(value)) {
    let masked = mask(key);
    if (Object.hasOwn(copy, masked)) {
      const base = masked;
      for (let suffix = 2; Object.hasOwn(copy, masked); suffix += 1) masked = `${base} (${suffix})`;
      collisions.renamed += 1;
    }
    Object.defineProperty(copy, masked, { value: maskedKeys(ownField(value, key), mask, collisions), enumerable: true, writable: true, configurable: true });
  }
  return copy;
}

/** One row of the table: an npm finding, or an OS finding with its ecosystem before the package. */
export interface Row { readonly id: string; readonly severity: DeploymentVulnerabilitySeverity; readonly package: string; readonly version: string; readonly fixed: string | null }

const rank = (severity: DeploymentVulnerabilitySeverity) => DEPLOYMENT_VULNERABILITY_SEVERITIES.indexOf(severity);

/** Highest severity first, then package and id, so the same report prints the same order. */
export function bySeverity<T extends { readonly severity: DeploymentVulnerabilitySeverity; readonly package: string; readonly id: string }>(items: readonly T[], least: DeploymentVulnerabilitySeverity | undefined): T[] {
  const bound = least === undefined ? DEPLOYMENT_VULNERABILITY_SEVERITIES.length - 1 : rank(least);
  return items.filter((item) => rank(item.severity) <= bound).sort((left, right) =>
    rank(left.severity) - rank(right.severity) || compare(left.package, right.package) || compare(left.id, right.id));
}

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export async function deployVulnerabilitiesCommand(
  parsed: DeployArgs, io: DeployCommandIo, output: DeployOutputRedactor = createDeployOutputRedactor(), connect?: DeploymentClientFactory
): Promise<number> {
  const name = managementName(parsed);
  const severityText = ownField(parsed, "severity");
  const least = severityText === undefined ? undefined : severityOption(severityText);
  const session = openManagementSession(parsed, io, output, connect);
  let found: { readonly id: string }, revision: number, report: DeploymentRevisionVulnerabilities;
  try {
    if (session.client.revisionVulnerabilities === undefined) throw new Error("This deployment client does not support vulnerability reports.");
    found = await session.find(name);
    revision = await targetRevision(session, parsed, found.id, name);
    report = await session.client.revisionVulnerabilities(found.id, revision);
  } catch (error) {
    throw managementFailure(error, parsed);
  }
  const npm: DeploymentVulnerabilityFinding[] = bySeverity(report.findings, least);
  const os: DeploymentOsVulnerabilityFinding[] = report.os === null ? [] : bySeverity(report.os.findings, least);
  const value = {
    deployment: { id: found.id, name }, revision, severity: least ?? null, format: report.format, mirror: report.mirror, scanned: report.scanned,
    findings: npm, os: report.os === null ? null : { ...report.os, findings: os }
  };
  const rows: Row[] = bySeverity([...npm, ...os.map((item) => ({ ...item, package: `${item.ecosystem}/${item.package}` }))], least);
  session.emit(value, vulnerabilityLines(name, revision, report, rows, least, npm.length, os.length, session.safe));
  // Report only: a successful read exits 0 whatever it found.
  return 0;
}

export function vulnerabilityLines(
  name: string, revision: number, report: DeploymentRevisionVulnerabilities, rows: readonly Row[], least: DeploymentVulnerabilitySeverity | undefined, npm: number, os: number,
  mask: (text: string) => string
): string[] {
  const threshold = least === undefined ? "" : ` at ${least} or above`;
  const counts = DEPLOYMENT_VULNERABILITY_SEVERITIES.map((severity) => `${rows.filter((row) => row.severity === severity).length} ${severity.toLowerCase()}`).join(", ");
  const { mirror, scanned } = report;
  const lines = [
    `${name} revision ${revision}: ${rows.length} finding${rows.length === 1 ? "" : "s"}${threshold} (${npm} npm, ${os} OS; ${counts}). Report only: nothing gates a deploy on it.`,
    `Mirror: ${mirror.source} ${mirror.date} (${mirror.ageDays} day${mirror.ageDays === 1 ? "" : "s"} old${mirror.stale ? ", stale: findings may be missing" : ""}); scanned ${scanned.runtime} runtime and ${scanned.project} project packages${scanned.unparsed === 0 ? "" : `, ${scanned.unparsed} unparsed`}.`,
    report.os === null
      ? "OS packages: not reported (no OS advisory export is loaded, or the base image inventory was not ready or did not match)."
      : `OS packages: ${report.os.os === null ? "unknown OS" : `${report.os.os.id} ${report.os.os.versionId}`}, ${report.os.scanned} scanned, ${report.os.skipped} skipped.`
  ];
  if (rows.length === 0) return [...lines, `No findings${threshold}.`];
  // Each cell is masked (the bearer included) before it is cut, so a cut never leaves a credential's start behind.
  const cell = (text: string, max: number) => cutForDisplay(mask(text), max, "…");
  const cells = rows.map((row) => [cell(row.id, 40), row.severity, cell(row.package, 60), cell(row.version, 32), row.fixed === null ? "-" : cell(row.fixed, 32)]);
  const header = ["ID", "SEVERITY", "PACKAGE", "INSTALLED", "FIXED"];
  const widths = header.map((title, column) => Math.max(title.length, ...cells.map((cell) => cell[column]!.length)));
  const line = (cell: readonly string[]) => cell.map((text, column) => column === cell.length - 1 ? text : text.padEnd(widths[column]!)).join("  ");
  return [...lines, "", line(header), ...cells.map(line)];
}

/**
 * A NEW file: exclusive create, no symlink followed, 0600. Its folder must exist. A file this call created but could
 * not finish is removed, so no truncated SBOM is left behind and a retry can use the same --out.
 */
function writeNewFile(file: string, content: string): void {
  let fd: number;
  try { fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); }
  catch (error) {
    const code = error instanceof Error ? ownField(error, "code") : undefined;
    throw new Error(`--out ${file}: could not create it (${code === "EEXIST" ? "it already exists" : code === "ENOENT" ? `its folder ${path.dirname(file)} does not exist` : typeof code === "string" ? code : "unknown error"}). Choose another --out.`);
  }
  let failed = false, cause: unknown;
  try {
    fchmodSync(fd, 0o600);
    const bytes = Buffer.from(content, "utf8");
    for (let written = 0; written < bytes.length;) written += writeSync(fd, bytes, written, bytes.length - written);
  } catch (error) { failed = true; cause = error; }
  try { closeSync(fd); } catch (error) { if (!failed) { failed = true; cause = error; } }
  if (!failed) return;
  let removed = true;
  try { unlinkSync(file); } catch { removed = false; }
  throw new Error(`--out ${file}: could not write it (${fsCode(cause)});${removed ? "the partial file was removed" : `remove the partial file ${file} before trying again`}. Fix the cause or choose another --out, then try again.`);
}
