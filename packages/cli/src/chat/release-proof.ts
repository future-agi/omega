/**
 * Release proof packs (W3-15) — every release ships an offline-verifiable `omega-proof-pack/v1`
 * bundle (Phase-12F) whose receipts are the acceptance gates that had to pass to cut the release.
 * `/changelog` renders those gate receipts once the pack verifies OFFLINE; `omega update` verifies
 * the shipped pack and reads its recorded prior version for one-command rollback.
 *
 * This module is the pure build / verify / load / render layer. It REUSES the core proof-pack
 * primitives (`buildProofPack` / `verifyProofPack`, which seal + re-hash with the house canonical
 * sha256) rather than re-implementing hashing, so a release pack is verifiable by the exact same
 * third-party tooling as any other proof pack — with NO network and NO store.
 *
 * PRODUCER (release build step, out of this packet's scope — see notes): run the gates, then call
 * `buildReleaseProofPack` with the real results and write the returned JSON to `release-proof.json`
 * beside CHANGELOG.md in the shipped artifact. Until a release does that, nothing is shown — a gate
 * is never fabricated, and a pack that fails offline verification is surfaced as a warning, not hidden.
 */
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import {
  OMEGA_PROOF_PACK_PROTOCOL,
  buildProofPack,
  verifyProofPack,
  type ProofPack,
  type ProofPackSpend,
  type ProofPackVerification
} from "@omega/core";

/** `task.category` stamped on a release proof pack so a reader can tell it apart from a task pack. */
export const RELEASE_TASK_CATEGORY = "release" as const;
/** `kind` on each acceptance-gate receipt carried in `receipts.groundTruth`. */
export const RELEASE_GATE_RECEIPT_KIND = "acceptance-gate" as const;
/** `kind` on the single release-metadata receipt (version + rollback target). */
export const RELEASE_META_RECEIPT_KIND = "release-meta" as const;

/** One acceptance gate that had to pass (or is honestly recorded as failed) to cut the release. */
export interface AcceptanceGate {
  /** Stable id, e.g. `typecheck`. */
  readonly id: string;
  /** Human title, e.g. `TypeScript typecheck`. */
  readonly title: string;
  readonly status: "passed" | "failed";
  /** Short evidence, e.g. `0 errors` / `1284 passing`. */
  readonly detail?: string;
  /** The command that produced the evidence, e.g. `pnpm --filter @omega/cli typecheck`. */
  readonly command?: string;
}

/** The release metadata carried on a pack: its version and the prior release to roll back to. */
export interface ReleaseMeta {
  readonly version?: string;
  readonly date?: string;
  readonly priorVersion?: string;
  readonly commit?: string;
}

type ReceiptRecord = Readonly<Record<string, unknown>>;

// ── Build ───────────────────────────────────────────────────────────────────────────

/** Inputs to {@link buildReleaseProofPack}; the release build step assembles these from real runs. */
export interface BuildReleaseProofPackInput {
  readonly version: string;
  readonly date?: string;
  readonly summary?: string;
  readonly gates: readonly AcceptanceGate[];
  /** The CHANGELOG entry markdown for this version, embedded as an artifact so the pack is complete. */
  readonly changelog?: string;
  /** The prior release version — the one `omega update rollback` targets. */
  readonly priorVersion?: string;
  /** The git commit this release was cut from (recorded for provenance). */
  readonly commit?: string;
  readonly spend?: ProofPackSpend;
  /** Injectable ISO clock for deterministic packs (tests). */
  readonly now?: () => string;
}

/**
 * Assemble a release proof pack: an `omega-proof-pack/v1` bundle whose ground-truth receipts are the
 * acceptance gates + one release-metadata record, sealed by the core builder. Pure.
 *
 * @throws {Error} when the version is empty.
 */
export function buildReleaseProofPack(input: BuildReleaseProofPackInput): ProofPack {
  const version = (input.version ?? "").trim();
  if (version.length === 0) {
    throw new Error("release proof pack requires a version.");
  }
  const summary = (input.summary ?? "").trim().length > 0 ? input.summary!.trim() : `Omega CLI ${version}`;
  const meta: ReceiptRecord = {
    kind: RELEASE_META_RECEIPT_KIND,
    version,
    ...(input.date !== undefined ? { date: input.date } : {}),
    ...(input.priorVersion !== undefined ? { priorVersion: input.priorVersion } : {}),
    ...(input.commit !== undefined ? { commit: input.commit } : {})
  };
  const gateReceipts: ReceiptRecord[] = input.gates.map(gateToReceipt);
  const artifacts = input.changelog !== undefined
    ? [{ name: `CHANGELOG-${version}.md`, kind: "changelog", mediaType: "text/markdown", content: new TextEncoder().encode(input.changelog) }]
    : [];
  return buildProofPack({
    task: { id: version, title: `Omega CLI ${version}`, category: RELEASE_TASK_CATEGORY, summary },
    answer: summary,
    ...(input.spend !== undefined ? { spend: input.spend } : {}),
    groundTruthReceipts: [meta, ...gateReceipts],
    ...(input.commit !== undefined ? { promotionRefs: [`commit:${input.commit}`] } : {}),
    artifacts,
    ...(input.now !== undefined ? { now: input.now } : {})
  });
}

function gateToReceipt(gate: AcceptanceGate): ReceiptRecord {
  return {
    kind: RELEASE_GATE_RECEIPT_KIND,
    id: gate.id,
    title: gate.title,
    status: gate.status,
    ...(gate.detail !== undefined ? { detail: gate.detail } : {}),
    ...(gate.command !== undefined ? { command: gate.command } : {})
  };
}

// ── Verify (offline) ──────────────────────────────────────────────────────────────────

/** The result of {@link verifyReleaseProofPack}: the core crypto result + release-level facts. */
export interface ReleaseProofVerification {
  /** Cryptographically sealed AND structurally a well-formed release pack. NOT the gate outcome. */
  readonly ok: boolean;
  /** The core offline verification (bundle hash + per-artifact content addresses). */
  readonly pack: ProofPackVerification;
  readonly version?: string;
  /** The sealed bundle hash (for the `sha256 …` receipt line). */
  readonly sealHash?: string;
  readonly gates: readonly AcceptanceGate[];
  readonly gatesPassed: number;
  readonly gatesTotal: number;
  /** True iff every recorded gate passed (a failed gate is honest, not a verification failure). */
  readonly allGatesPassed: boolean;
  /** Human-readable structural / crypto problems (empty when `ok`). */
  readonly violations: readonly string[];
}

/**
 * Verify a release proof pack OFFLINE (no network, no store). Recomputes the bundle seal + artifact
 * content addresses via the core verifier, then checks it is a release-shaped pack carrying gates. A
 * tamper or a malformed pack is reported (never thrown). Pure.
 */
export function verifyReleaseProofPack(bundle: unknown): ReleaseProofVerification {
  let pack: ProofPackVerification;
  try {
    pack = verifyProofPack(bundle);
  } catch (error) {
    const message = error instanceof Error ? error.message : "not an omega-proof-pack/v1 bundle";
    return { ok: false, pack: { ok: false, checkedArtifacts: 0, embeddedArtifacts: 0, violations: [] }, gates: [], gatesPassed: 0, gatesTotal: 0, allGatesPassed: false, violations: [message] };
  }
  const violations: string[] = pack.violations.map((v) => `${v.code}: ${v.detail}`);
  const record = isRecord(bundle) ? bundle : {};
  const task = isRecord(record.task) ? record.task : undefined;
  const version = task !== undefined && typeof task.id === "string" ? task.id : undefined;
  const sealHash = isRecord(record.integrity) && typeof record.integrity.hash === "string" ? record.integrity.hash : undefined;
  if (task?.category !== RELEASE_TASK_CATEGORY) {
    violations.push(`not a release proof pack (task.category=${String(task?.category)})`);
  }
  const gates = extractAcceptanceGates(bundle);
  if (gates.length === 0) {
    violations.push("release proof pack carries no acceptance-gate receipts");
  }
  const gatesPassed = gates.filter((gate) => gate.status === "passed").length;
  return {
    ok: pack.ok && violations.length === 0,
    pack,
    ...(version !== undefined ? { version } : {}),
    ...(sealHash !== undefined ? { sealHash } : {}),
    gates,
    gatesPassed,
    gatesTotal: gates.length,
    allGatesPassed: gates.length > 0 && gatesPassed === gates.length,
    violations
  };
}

/** Pull the acceptance-gate receipts out of a pack (defensive; skips malformed records). Pure. */
export function extractAcceptanceGates(bundle: unknown): readonly AcceptanceGate[] {
  const gates: AcceptanceGate[] = [];
  for (const receipt of groundTruthRecords(bundle)) {
    if (receipt.kind !== RELEASE_GATE_RECEIPT_KIND) {
      continue;
    }
    const id = typeof receipt.id === "string" ? receipt.id : undefined;
    const title = typeof receipt.title === "string" ? receipt.title : undefined;
    const status = receipt.status === "passed" || receipt.status === "failed" ? receipt.status : undefined;
    if (id === undefined || title === undefined || status === undefined) {
      continue;
    }
    gates.push({
      id,
      title,
      status,
      ...(typeof receipt.detail === "string" ? { detail: receipt.detail } : {}),
      ...(typeof receipt.command === "string" ? { command: receipt.command } : {})
    });
  }
  return gates;
}

/** Read the release-metadata receipt (version + rollback target) from a pack. Pure. */
export function readReleaseMeta(bundle: unknown): ReleaseMeta | undefined {
  for (const receipt of groundTruthRecords(bundle)) {
    if (receipt.kind !== RELEASE_META_RECEIPT_KIND) {
      continue;
    }
    return {
      ...(typeof receipt.version === "string" ? { version: receipt.version } : {}),
      ...(typeof receipt.date === "string" ? { date: receipt.date } : {}),
      ...(typeof receipt.priorVersion === "string" ? { priorVersion: receipt.priorVersion } : {}),
      ...(typeof receipt.commit === "string" ? { commit: receipt.commit } : {})
    };
  }
  return undefined;
}

function groundTruthRecords(bundle: unknown): readonly Record<string, unknown>[] {
  const record = isRecord(bundle) ? bundle : undefined;
  const receipts = record !== undefined && isRecord(record.receipts) ? record.receipts.groundTruth : undefined;
  return Array.isArray(receipts) ? receipts.filter(isRecord) : [];
}

// ── Load (from the running install) ────────────────────────────────────────────────────

const RELEASE_PROOF_FILE = "release-proof.json";

export interface ReleaseProofIoSeam {
  /** The running entry script; defaults to `process.argv[1]` (realpath-resolved when possible). */
  readonly entryPath?: string;
  /** Read seam: return the file's text, or undefined when it doesn't exist. Defaults to node:fs. */
  readonly readFile?: (file: string) => string | undefined;
}

/** Candidate `release-proof.json` paths, nearest-first, walking up from the entry script. Pure. */
export function releaseProofCandidatePaths(entryPath: string | undefined): readonly string[] {
  if (entryPath === undefined || entryPath.length === 0) {
    return [];
  }
  const dir = path.dirname(entryPath);
  return [dir, path.join(dir, ".."), path.join(dir, "..", "..")].map((base) => path.normalize(path.join(base, RELEASE_PROOF_FILE)));
}

/** Load the nearest release proof pack for this install, or undefined when none ships / is corrupt. */
export function loadReleaseProofPack(seam: ReleaseProofIoSeam = {}): { readonly path: string; readonly bundle: unknown } | undefined {
  let entry = seam.entryPath ?? process.argv[1];
  if (entry !== undefined && seam.entryPath === undefined) {
    try {
      entry = realpathSync(entry);
    } catch {
      /* keep the raw path */
    }
  }
  const readFile = seam.readFile ?? defaultReadFile;
  for (const candidate of releaseProofCandidatePaths(entry)) {
    const raw = readFile(candidate);
    if (raw === undefined) {
      continue;
    }
    try {
      return { path: candidate, bundle: JSON.parse(raw) };
    } catch {
      /* a corrupt pack reads as absent — never crash a command over it */
    }
  }
  return undefined;
}

function defaultReadFile(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

// ── Render ───────────────────────────────────────────────────────────────────────────

/** Do two version strings name the same release (ignoring `v`, brackets, case, surrounding space)? */
export function releaseVersionMatches(a: string | undefined, b: string | undefined): boolean {
  const na = normalizeVersion(a);
  return na.length > 0 && na === normalizeVersion(b);
}

function normalizeVersion(value: string | undefined): string {
  return (value ?? "").replace(/^\[|\]$/gu, "").replace(/^v/iu, "").trim().toLowerCase();
}

/** Render the release-proof block for the transcript (`/changelog`). Pure. */
export function formatReleaseProofBlock(verification: ReleaseProofVerification): string {
  const shortHash = verification.sealHash !== undefined ? verification.sealHash.slice(0, 12) : "?";
  if (!verification.ok) {
    const why = verification.violations[0] ?? "offline verification failed";
    return `release proof — ✗ this build's proof pack FAILED offline verification: ${why} — acceptance gates not shown.\n`;
  }
  const header = verification.allGatesPassed
    ? `release proof — ${OMEGA_PROOF_PACK_PROTOCOL} · verified ✓ · sha256 ${shortHash} · ${verification.gatesPassed}/${verification.gatesTotal} acceptance gates passed`
    : `release proof — ${OMEGA_PROOF_PACK_PROTOCOL} · verified ✓ · sha256 ${shortHash} · ${verification.gatesPassed}/${verification.gatesTotal} gates passed (${verification.gatesTotal - verification.gatesPassed} FAILED)`;
  const lines = [header];
  for (const gate of verification.gates) {
    const mark = gate.status === "passed" ? "✓" : "✗";
    lines.push(`  ${mark} ${gate.title}${gate.detail !== undefined ? ` — ${gate.detail}` : ""}`);
  }
  return `${lines.join("\n")}\n`;
}

/** One-line release-proof verdict for `omega update` (undefined = no pack ships → stay silent). Pure. */
export function formatReleaseProofUpdateLine(verification: ReleaseProofVerification | undefined): string | undefined {
  if (verification === undefined) {
    return undefined;
  }
  const shortHash = verification.sealHash !== undefined ? verification.sealHash.slice(0, 12) : "?";
  if (!verification.ok) {
    return `  ⚠ release proof — this build's proof pack FAILED offline verification (${verification.violations[0] ?? "invalid"}).`;
  }
  const warn = verification.allGatesPassed ? "" : " · WARNING: not all gates passed";
  return `  ✓ release proof — ${verification.version ?? "?"} · ${verification.gatesPassed}/${verification.gatesTotal} gates · sha256 ${shortHash} (offline-verified)${warn}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
