import { createHmac, randomBytes } from "node:crypto";
import { contextLeftOf } from "./context-left.js";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { ensurePrivateOmegaDir } from "./config.js";
import { onDiskDirectoryIdentity } from "./directory-trust.js";
import path from "node:path";
import { connectHomeDir } from "../connect/store.js";

/**
 * W3-16 local-first diagnostics — the OPT-IN, machine-local crash/latency ledger + the redaction the
 * export reuses. Omega never phones home: this ledger is written ONLY to the operator's disk
 * (`<workspace>/.omega/local-diagnostics.json`, 0600, atomic), HMAC-chained with a machine-local key
 * (`<omega home>/local-diagnostics.key`, 0600) so a copied-in file can never self-validate — the SAME
 * integrity discipline the approval-rules store uses. Recording is opt-in (`/privacy diagnostics on`);
 * nothing is appended until then and nothing is ever uploaded. `local-feedback-pack.ts` builds the
 * redacted export from this ledger. One concern here: the ledger store + consent flag + redaction.
 */

/** Workspace-relative path of the diagnostics ledger (for receipts/UI copy). */
export const LOCAL_DIAGNOSTICS_RELATIVE_PATH = ".omega/local-diagnostics.json";

/** Versioned protocol id stamped into the ledger and mixed into every entry hash. */
const LOCAL_DIAGNOSTICS_PROTOCOL = "omega-local-diagnostics/v1";

/** The chain anchor: the first entry's `prevHash`. */
const GENESIS_HASH = "genesis";

/** What a diagnostic entry records. `crash`/`error` are failures; `latency` is a turn-timing sample. */
export type DiagnosticEventKind = "crash" | "error" | "latency";

/** A bounded local receipt for one settled TUI turn. It contains no prompt, provider, or model data. */
export interface DiagnosticPerfSample {
  readonly version: string;
  readonly durationMs: number;
  readonly toolCount: number;
  readonly toolTimeMs: number;
  readonly context: {
    readonly used: number;
    readonly max: number;
    readonly pct: number;
    readonly estimated: boolean;
  };
  readonly ttftMs?: number;
}

/** One hash-chained diagnostic entry. `summary`/`detail` are stored ALREADY redacted. */
export interface DiagnosticEntry {
  readonly id: number;
  readonly kind: DiagnosticEventKind;
  readonly summary: string;
  readonly detail?: string;
  readonly latencyMs?: number;
  readonly perf?: DiagnosticPerfSample;
  readonly createdAt: string;
  readonly sessionId?: string;
  readonly prevHash: string;
  readonly hash: string;
}

export interface DiagnosticPerfStats {
  readonly count: number;
  readonly medianMs?: number;
  readonly p95Ms?: number;
}

export interface DiagnosticPerfReceipt extends DiagnosticPerfSample {
  readonly id: number;
  readonly createdAt: string;
  readonly sessionId?: string;
}

export interface DiagnosticPerfReport {
  readonly enabled: boolean;
  readonly chainOk: boolean;
  readonly samples: readonly DiagnosticPerfReceipt[];
  readonly currentSession: DiagnosticPerfStats;
  readonly baseline: DiagnosticPerfStats;
  readonly p95DeltaMs?: number;
  readonly contextHigh: boolean;
  readonly hint?: string;
  /** The timing history by Omega version, the version used last first. */
  readonly versions?: readonly DiagnosticPerfVersion[];
  /** Where the turns of this session spend most of their time; absent before its first recorded turn. */
  readonly slowestPhase?: DiagnosticPerfPhaseShare;
  /** Set when this version is clearly slower than the one used before it. */
  readonly versionRegression?: DiagnosticPerfRegression;
}

/** A ledger that failed verification and was moved aside by a save (never silently discarded). */
export interface LocalDiagnosticsQuarantine {
  readonly file: string;
  readonly at: string;
}

export interface LocalDiagnosticsSnapshot {
  /** Opt-in consent: recording is off until the operator turns it on. Default false. */
  readonly enabled: boolean;
  /** When consent was last changed (ISO), if ever. */
  readonly consentAt?: string;
  readonly entries: readonly DiagnosticEntry[];
  /**
   * True when every entry's keyed HMAC links to its predecessor under THIS machine's key. A tampered /
   * copied-in ledger fails verification — treated as "untrusted history" (listable, quarantined on the
   * next append), never honored.
   */
  readonly chainOk: boolean;
  readonly quarantined?: readonly LocalDiagnosticsQuarantine[];
}

// ── Redaction ────────────────────────────────────────────────────────────────────
export { REDACTION_RULE_NAMES, redactSensitiveText, redactApprovalVisibleText, redactApprovalTextWithCount } from "./sensitive-text-redaction.js";
import { redactSensitiveText } from "./sensitive-text-redaction.js";

// ── Paths + machine-local key ──────────────────────────────────────────────────────

/** Absolute path of the diagnostics ledger for `workspaceRoot`. */
export function localDiagnosticsPath(workspaceRoot: string): string {
  return path.join(workspaceRoot, ".omega", "local-diagnostics.json");
}

/**
 * Absolute path of the machine-local HMAC key (0600, under the Omega home — honors `OMEGA_HOME`).
 * Deliberately OUTSIDE the workspace, like the approval-rules key: a cloned repo can ship a ledger file
 * but never the key that makes one verify.
 */
export function localDiagnosticsKeyPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(connectHomeDir(env), "local-diagnostics.key");
}

const KEY_HEX_PATTERN = /^[0-9a-f]{64}$/i;

function readKey(env: NodeJS.ProcessEnv): Buffer | undefined {
  let raw: string;
  try {
    raw = readFileSync(localDiagnosticsKeyPath(env), "utf8").trim();
  } catch {
    return undefined;
  }
  return regExpTest(KEY_HEX_PATTERN, raw) ? Buffer.from(raw, "hex") : undefined;
}

function loadOrCreateKey(env: NodeJS.ProcessEnv): Buffer {
  const existing = readKey(env);
  if (existing !== undefined) {
    return existing;
  }
  const key = randomBytes(32);
  const file = localDiagnosticsKeyPath(env);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileAtomic(file, `${key.toString("hex")}\n`);
  return key;
}

function entryHash(key: Buffer, entry: Omit<DiagnosticEntry, "hash">): string {
  const fields = [
    LOCAL_DIAGNOSTICS_PROTOCOL,
    String(entry.id),
    entry.kind,
    entry.summary,
    entry.detail ?? "",
    entry.latencyMs !== undefined ? String(entry.latencyMs) : ""
  ];
  // Only a timing sample adds a field, so entries recorded without one keep their original hash.
  if (entry.perf !== undefined) {
    const { version, durationMs, toolCount, toolTimeMs, context, ttftMs } = entry.perf;
    fields.push([durationMs, toolCount, toolTimeMs, context.used, context.max, context.pct, context.estimated, ttftMs ?? "", version].join(" "));
  }
  fields.push(entry.createdAt, entry.sessionId ?? "", entry.prevHash);
  return createHmac("sha256", key).update(fields.join("\n")).digest("hex");
}

/**
 * Signs the operator's opt-in for this one project folder. An `enabled` flag that arrives with a cloned repo turns
 * nothing on, and neither does another project's ledger that the repo links to or carries a copy of.
 */
function consentSignature(key: Buffer, workspaceRoot: string, consentAt: string): string {
  const signed = JSON.stringify([LOCAL_DIAGNOSTICS_PROTOCOL, "consent", onDiskDirectoryIdentity(workspaceRoot), consentAt]);
  return createHmac("sha256", key).update(signed).digest("hex");
}

/** True when `entries` form an intact keyed-HMAC chain from genesis under this machine's key. */
export function verifyDiagnosticsChain(entries: readonly DiagnosticEntry[], env: NodeJS.ProcessEnv = process.env): boolean {
  if (entries.length === 0) {
    return true;
  }
  const key = readKey(env);
  if (key === undefined) {
    return false;
  }
  let prev = GENESIS_HASH;
  for (const entry of entries) {
    if (entry.prevHash !== prev || entryHash(key, entry) !== entry.hash) {
      return false;
    }
    prev = entry.hash;
  }
  return true;
}

// ── Load / consent / record ────────────────────────────────────────────────────────

/** Load + verify the ledger. Missing file ⇒ empty, disabled, trustworthy. */
export function loadLocalDiagnostics(workspaceRoot: string, env: NodeJS.ProcessEnv = process.env): LocalDiagnosticsSnapshot {
  let raw: string;
  try {
    raw = readFileSync(localDiagnosticsPath(workspaceRoot), "utf8");
  } catch {
    return { enabled: false, entries: [], chainOk: true };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { enabled: false, entries: [], chainOk: false };
  }
  const container = parsed as { readonly enabled?: unknown; readonly consentAt?: unknown; readonly consentSig?: unknown; readonly entries?: unknown; readonly quarantined?: unknown };
  const consentAt = typeof container?.consentAt === "string" ? container.consentAt : undefined;
  const key = readKey(env);
  const enabled = container?.enabled === true
    && consentAt !== undefined
    && key !== undefined
    && container.consentSig === consentSignature(key, workspaceRoot, consentAt);
  const quarantined = readQuarantineNotices(container?.quarantined, workspaceRoot);
  const list = Array.isArray(container?.entries) ? container.entries : undefined;
  if (list === undefined) {
    return { enabled, entries: [], chainOk: enabled ? false : true, ...withConsent(consentAt), ...withQuarantine(quarantined) };
  }
  const entries = list.filter(isDiagnosticEntryShape);
  const chainOk = entries.length === list.length && verifyDiagnosticsChain(entries, env);
  return { enabled, entries, chainOk, ...withConsent(consentAt), ...withQuarantine(quarantined) };
}

function withConsent(consentAt: string | undefined): { readonly consentAt?: string } {
  return consentAt !== undefined ? { consentAt } : {};
}

function withQuarantine(q: readonly LocalDiagnosticsQuarantine[]): { readonly quarantined?: readonly LocalDiagnosticsQuarantine[] } {
  return q.length > 0 ? { quarantined: q } : {};
}

function readQuarantineNotices(value: unknown, workspaceRoot: string): LocalDiagnosticsQuarantine[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .filter((entry): entry is LocalDiagnosticsQuarantine => {
      const notice = entry as Partial<LocalDiagnosticsQuarantine> | null;
      return notice !== null && typeof notice === "object" && typeof notice.file === "string" && typeof notice.at === "string";
    })
    .filter((notice) => existsSync(path.join(workspaceRoot, notice.file)));
}

function finiteNonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isDiagnosticPerfSample(value: unknown): value is DiagnosticPerfSample {
  const sample = value as Partial<DiagnosticPerfSample> | null;
  const context = sample?.context as Partial<DiagnosticPerfSample["context"]> | null | undefined;
  return (
    sample !== null &&
    typeof sample === "object" &&
    typeof sample.version === "string" &&
    sample.version.length <= 128 &&
    finiteNonNegative(sample.durationMs) &&
    typeof sample.toolCount === "number" &&
    Number.isInteger(sample.toolCount) &&
    sample.toolCount <= 10_000 &&
    finiteNonNegative(sample.toolTimeMs) &&
    context !== null &&
    typeof context === "object" &&
    finiteNonNegative(context.used) &&
    finiteNonNegative(context.max) &&
    finiteNonNegative(context.pct) &&
    typeof context.estimated === "boolean" &&
    (sample.ttftMs === undefined || finiteNonNegative(sample.ttftMs))
  );
}

/**
 * A copy of `value` holding only the known timing fields, or undefined when it is not a valid sample.
 * Used on write and on read, so no other key (prompt text, model, provider) reaches the ledger or a report.
 */
function pickPerfSample(value: unknown): DiagnosticPerfSample | undefined {
  if (!isDiagnosticPerfSample(value)) return undefined;
  const { context } = value;
  return {
    version: value.version,
    durationMs: value.durationMs,
    toolCount: value.toolCount,
    toolTimeMs: value.toolTimeMs,
    context: { used: context.used, max: context.max, pct: context.pct, estimated: context.estimated },
    ...(value.ttftMs !== undefined ? { ttftMs: value.ttftMs } : {})
  };
}

function isDiagnosticEntryShape(value: unknown): value is DiagnosticEntry {
  const entry = value as Partial<DiagnosticEntry> | null;
  return (
    entry !== null &&
    typeof entry === "object" &&
    typeof entry.id === "number" &&
    Number.isInteger(entry.id) &&
    (entry.kind === "crash" || entry.kind === "error" || entry.kind === "latency") &&
    typeof entry.summary === "string" &&
    (entry.detail === undefined || typeof entry.detail === "string") &&
    (entry.latencyMs === undefined || typeof entry.latencyMs === "number") &&
    (entry.perf === undefined || isDiagnosticPerfSample(entry.perf)) &&
    typeof entry.createdAt === "string" &&
    (entry.sessionId === undefined || typeof entry.sessionId === "string") &&
    typeof entry.prevHash === "string" &&
    typeof entry.hash === "string"
  );
}

export interface SetDiagnosticsConsentInput {
  readonly workspaceRoot: string;
  readonly enabled: boolean;
  readonly now?: () => Date;
  readonly env?: NodeJS.ProcessEnv;
}

/**
 * Turn recording on or off. Persists the consent flag while PRESERVING existing (already redacted)
 * entries verbatim — toggling consent never appends, rechains, or uploads anything.
 */
export function setLocalDiagnosticsConsent(input: SetDiagnosticsConsentInput): LocalDiagnosticsSnapshot {
  const env = input.env ?? process.env;
  const now = input.now ?? (() => new Date());
  const snapshot = loadLocalDiagnostics(input.workspaceRoot, env);
  const consentAt = now().toISOString();
  writeLedger(input.workspaceRoot, env, {
    enabled: input.enabled,
    consentAt,
    entries: snapshot.entries,
    quarantined: snapshot.quarantined ?? []
  });
  return { ...snapshot, enabled: input.enabled, consentAt };
}

export interface RecordDiagnosticInput {
  readonly workspaceRoot: string;
  readonly kind: DiagnosticEventKind;
  readonly summary: string;
  readonly detail?: string;
  readonly latencyMs?: number;
  readonly perf?: DiagnosticPerfSample;
  readonly sessionId?: string;
  readonly now?: () => Date;
  readonly env?: NodeJS.ProcessEnv;
}

export interface RecordDiagnosticResult {
  /** False when recording is off (opt-in) — the event is dropped, never buffered or sent. */
  readonly recorded: boolean;
  readonly reason?: "disabled";
  readonly entry?: DiagnosticEntry;
  /** Workspace-relative path a tampered ledger was moved to before a clean append started. */
  readonly quarantinedTo?: string;
}

/** Turn-timing samples kept in the ledger; older ones are dropped so a per-turn append stays cheap. */
export const MAX_PERF_SAMPLES = 200;

/** Re-link already verified entries from genesis under `key`; ids and content are unchanged. */
function rechain(key: Buffer, entries: readonly DiagnosticEntry[]): DiagnosticEntry[] {
  let prevHash = GENESIS_HASH;
  return entries.map((entry) => {
    const unhashed = { ...entry, prevHash };
    const hash = entryHash(key, unhashed);
    prevHash = hash;
    return { ...unhashed, hash };
  });
}

/**
 * Append one diagnostic event — but ONLY when the operator has opted in. `summary`/`detail` are
 * REDACTED at the source by the redaction rules, so a credential those rules match does not reach disk. FAIL-CLOSED on tamper: an unverifiable
 * ledger is quarantined to `local-diagnostics.json.corrupt-<ts>` and a clean chain is started.
 * Past {@link MAX_PERF_SAMPLES} timing samples the oldest ones are dropped (crash and error entries are
 * kept) and the verified remainder is re-linked under the same key.
 */
export function recordDiagnosticEvent(input: RecordDiagnosticInput): RecordDiagnosticResult {
  const env = input.env ?? process.env;
  const now = input.now ?? (() => new Date());
  const snapshot = loadLocalDiagnostics(input.workspaceRoot, env);
  if (!snapshot.enabled) {
    return { recorded: false, reason: "disabled" };
  }
  const base = snapshot.chainOk ? [...snapshot.entries] : [];
  const notices = [...(snapshot.quarantined ?? [])];
  let quarantinedTo: string | undefined;
  if (!snapshot.chainOk && existsSync(localDiagnosticsPath(input.workspaceRoot))) {
    quarantinedTo = quarantineLedger(input.workspaceRoot, now());
    notices.push({ file: quarantinedTo, at: now().toISOString() });
  }
  const key = loadOrCreateKey(env);
  const id = base.reduce((max, entry) => Math.max(max, entry.id), 0) + 1;
  const detail = input.detail !== undefined ? redactSensitiveText(input.detail) : undefined;
  const perf = pickPerfSample(input.perf);
  const unhashed = {
    id,
    kind: input.kind,
    summary: redactSensitiveText(input.summary),
    ...(detail !== undefined ? { detail } : {}),
    ...(input.latencyMs !== undefined ? { latencyMs: input.latencyMs } : {}),
    ...(perf !== undefined ? { perf } : {}),
    createdAt: now().toISOString(),
    ...(input.sessionId !== undefined ? { sessionId: redactSensitiveText(input.sessionId) } : {}),
    prevHash: base.length > 0 ? (base[base.length - 1] as DiagnosticEntry).hash : GENESIS_HASH
  };
  let entries: DiagnosticEntry[] = [...base, { ...unhashed, hash: entryHash(key, unhashed) }];
  let excess = entries.filter((candidate) => candidate.perf !== undefined).length - MAX_PERF_SAMPLES;
  if (excess > 0) {
    entries = rechain(key, entries.filter((candidate) => candidate.perf === undefined || excess-- <= 0));
  }
  writeLedger(input.workspaceRoot, env, {
    enabled: true,
    ...(snapshot.consentAt !== undefined ? { consentAt: snapshot.consentAt } : {}),
    entries,
    quarantined: notices
  });
  const entry = entries[entries.length - 1] as DiagnosticEntry;
  return { recorded: true, entry, ...(quarantinedTo !== undefined ? { quarantinedTo } : {}) };
}

/** Count entries by kind — used by `/privacy` and the export receipt. */
export function summarizeDiagnostics(entries: readonly DiagnosticEntry[]): Record<DiagnosticEventKind, number> {
  const counts: Record<DiagnosticEventKind, number> = { crash: 0, error: 0, latency: 0 };
  for (const entry of entries) {
    counts[entry.kind] += 1;
  }
  return counts;
}

const RECENT_PERF_SAMPLE_LIMIT = 8;

/**
 * The parts of a turn that the recorded timings can tell apart: the wait for the first word, the tools, and the rest (the model
 * writing its answer, and Omega drawing it). What this computer itself took is not measured on its own.
 */
export type DiagnosticPerfPhase = "first-token" | "tools" | "answer";
const PERF_PHASES: readonly DiagnosticPerfPhase[] = ["first-token", "tools", "answer"];

export interface DiagnosticPerfPhaseShare {
  readonly phase: DiagnosticPerfPhase;
  readonly medianMs: number;
  /** Its part of the measured time of a turn, in whole percent. */
  readonly sharePct: number;
}

/** What the turns with one version of Omega took. */
export interface DiagnosticPerfVersion {
  readonly version: string;
  readonly count: number;
  readonly lastUsedAt: string;
  readonly medianMs: number;
  readonly p95Ms: number;
  /** The median of each phase, over the turns that measured it. */
  readonly phases: Partial<Record<DiagnosticPerfPhase, number>>;
}

export interface DiagnosticPerfRegression {
  readonly version: string;
  readonly comparedTo: string;
  readonly phase: DiagnosticPerfPhase | "turn";
  readonly medianMs: number;
  readonly comparedMedianMs: number;
  readonly ratio: number;
}

/** So many turns each version needs before one is called slower than the other: a single slow answer is no regression. */
const REGRESSION_MIN_SAMPLES = 3;
const REGRESSION_MIN_RATIO = 1.5;
const REGRESSION_MIN_DELTA_MS = 500;

function perfStats(samples: readonly DiagnosticPerfReceipt[]): DiagnosticPerfStats {
  const durations = samples.map((sample) => sample.durationMs).sort((a, b) => a - b);
  if (durations.length === 0) return { count: 0 };
  const middle = Math.floor(durations.length / 2);
  const medianMs = durations.length % 2 === 0
    ? Math.round((durations[middle - 1]! + durations[middle]!) / 2)
    : durations[middle]!;
  const p95Ms = durations[Math.max(0, Math.ceil(durations.length * 0.95) - 1)]!;
  return { count: durations.length, medianMs, p95Ms };
}

/** The time of one turn, phase by phase. A turn whose first word was not measured has no `first-token`, and then `answer` holds that wait too, so it is left out. */
function phasesOf(sample: DiagnosticPerfSample): Partial<Record<DiagnosticPerfPhase, number>> {
  const tools = Math.min(sample.toolTimeMs, sample.durationMs); // tools that run beside each other add up to more than the turn
  const first = ownField(sample, "ttftMs");
  if (first === undefined) return { tools };
  return { "first-token": first, tools, answer: Math.max(0, sample.durationMs - first - tools) };
}

function phaseMedians(samples: readonly DiagnosticPerfSample[]): Partial<Record<DiagnosticPerfPhase, number>> {
  const measured = samples.map(phasesOf);
  return Object.fromEntries(PERF_PHASES.flatMap((phase) => {
    const middle = medianOf(measured.flatMap((one) => ownField(one, phase) ?? []));
    return middle === undefined ? [] : [[phase, middle]];
  }));
}

function medianOf(values: readonly number[]): number | undefined {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length === 0) return undefined;
  return sorted.length % 2 === 0 ? Math.round((sorted[middle - 1]! + sorted[middle]!) / 2) : sorted[middle]!;
}

/** The phase that takes most of a turn. Undefined when no turn measured its first word: the rest cannot be told apart then. */
function slowestPhaseOf(samples: readonly DiagnosticPerfSample[]): DiagnosticPerfPhaseShare | undefined {
  const whole = samples.filter((sample) => ownField(sample, "ttftMs") !== undefined);
  const medians = phaseMedians(whole);
  const total = PERF_PHASES.reduce((sum, phase) => sum + (ownField(medians, phase) ?? 0), 0);
  if (total === 0) return undefined;
  const phase = PERF_PHASES.reduce((slowest, one) => ((ownField(medians, one) ?? 0) > (ownField(medians, slowest) ?? 0) ? one : slowest));
  const medianMs = ownField(medians, phase) ?? 0;
  return { phase, medianMs, sharePct: Math.round((medianMs / total) * 100) };
}

/** The history by version, the one used last first. */
function perfVersions(samples: readonly DiagnosticPerfReceipt[]): DiagnosticPerfVersion[] {
  const byVersion = new Map<string, DiagnosticPerfReceipt[]>();
  for (const sample of [...samples].reverse()) {
    const same = byVersion.get(sample.version);
    if (same === undefined) byVersion.set(sample.version, [sample]);
    else same.push(sample);
  }
  return [...byVersion].map(([version, turns]) => {
    const { count, medianMs = 0, p95Ms = 0 } = perfStats(turns);
    return { version, count, lastUsedAt: turns[0]!.createdAt, medianMs, p95Ms, phases: phaseMedians(turns) };
  });
}

/** The phase (or the whole turn) that got slower by most since the version used before this one. */
function versionRegressionOf([now, before]: readonly DiagnosticPerfVersion[]): DiagnosticPerfRegression | undefined {
  if (now === undefined || before === undefined) return undefined;
  if (now.count < REGRESSION_MIN_SAMPLES || before.count < REGRESSION_MIN_SAMPLES) return undefined;
  const slower = (phase: DiagnosticPerfPhase | "turn", medianMs: number | undefined, comparedMedianMs: number | undefined): DiagnosticPerfRegression[] => {
    if (medianMs === undefined || comparedMedianMs === undefined || medianMs - comparedMedianMs < REGRESSION_MIN_DELTA_MS) return [];
    const ratio = Math.round((medianMs / Math.max(1, comparedMedianMs)) * 10) / 10;
    return ratio < REGRESSION_MIN_RATIO ? [] : [{ version: now.version, comparedTo: before.version, phase, medianMs, comparedMedianMs, ratio }];
  };
  const phases = PERF_PHASES.flatMap((phase) => slower(phase, ownField(now.phases, phase), ownField(before.phases, phase)));
  const lost = (one: DiagnosticPerfRegression): number => one.medianMs - one.comparedMedianMs;
  return phases.sort((a, b) => lost(b) - lost(a))[0] ?? slower("turn", now.medianMs, before.medianMs)[0];
}

const PHASE_WORDS: Readonly<Record<DiagnosticPerfPhase | "turn", string>> = {
  "first-token": "the wait for the first word",
  tools: "the tools",
  answer: "the answer itself",
  turn: "a whole turn"
};
/** What a person can do about each phase. */
const PHASE_ADVICE: Readonly<Record<DiagnosticPerfPhase, string>> = {
  "first-token": "the provider and the size of the chat decide that: /compact makes the chat smaller, /model picks another model",
  tools: "/tasks shows what still runs",
  answer: "/effort and /model decide how long an answer takes"
};

function regressionHint(found: DiagnosticPerfRegression): string {
  return `version ${found.version} is ${found.ratio}x slower than ${found.comparedTo} at ${PHASE_WORDS[found.phase]} (${found.medianMs}ms against ${found.comparedMedianMs}ms); omega update rollback goes back to the version before`;
}

function slowestPhaseHint({ phase, medianMs, sharePct }: DiagnosticPerfPhaseShare): string {
  return `slowest part: ${PHASE_WORDS[phase]} (${medianMs}ms, ${sharePct}% of a turn); ${PHASE_ADVICE[phase]}`;
}

/** Build the local-only performance receipt shown by `/doctor perf`. */
export function buildDiagnosticPerfReport(
  workspaceRoot: string,
  currentSessionId: string,
  env: NodeJS.ProcessEnv = process.env
): DiagnosticPerfReport {
  const snapshot = loadLocalDiagnostics(workspaceRoot, env);
  if (!snapshot.enabled || !snapshot.chainOk) {
    return {
      enabled: snapshot.enabled,
      chainOk: snapshot.chainOk,
      samples: [],
      currentSession: { count: 0 },
      baseline: { count: 0 },
      contextHigh: false,
      ...(snapshot.enabled && !snapshot.chainOk ? { hint: "local diagnostics history is untrusted; recording starts a fresh chain on the next turn" } : {})
    };
  }
  const all = snapshot.entries.flatMap((entry): DiagnosticPerfReceipt[] => {
    const perf = pickPerfSample(entry.perf);
    if (perf === undefined) return [];
    const sessionId = ownField(entry, "sessionId");
    return [{ id: entry.id, createdAt: entry.createdAt, ...(sessionId !== undefined ? { sessionId } : {}), ...perf }];
  });
  const storedSessionId = redactSensitiveText(currentSessionId);
  const current = all.filter((sample) => ownField(sample, "sessionId") === storedSessionId);
  const baseline = all.filter((sample) => ownField(sample, "sessionId") !== storedSessionId);
  const latestCurrent = current.at(-1);
  const contextHigh = latestCurrent !== undefined && latestCurrent.context.pct >= 80;
  const currentSession = perfStats(current);
  const baselineStats = perfStats(baseline);
  const p95DeltaMs = currentSession.p95Ms !== undefined && baselineStats.p95Ms !== undefined
    ? currentSession.p95Ms - baselineStats.p95Ms
    : undefined;
  const versions = perfVersions(all);
  // Only what this session runs is judged: with no turn of its own yet, the newest history can be another version's.
  const versionRegression = latestCurrent === undefined || versions[0]?.version !== latestCurrent.version ? undefined : versionRegressionOf(versions);
  const slowestPhase = slowestPhaseOf(current);
  const hints = [
    ...(contextHigh ? [`${contextLeftOf(latestCurrent!.context.pct)} — run /compact before the next turn`] : []),
    ...(versionRegression !== undefined ? [regressionHint(versionRegression)] : []),
    ...(!contextHigh && versionRegression === undefined && p95DeltaMs !== undefined && p95DeltaMs > 0
      ? [`current-session p95 is ${p95DeltaMs}ms slower than the local baseline`]
      : []),
    ...(slowestPhase !== undefined ? [slowestPhaseHint(slowestPhase)] : [])
  ];
  const hint = hints.length === 0 ? undefined : hints.join(" · ");
  return {
    enabled: true,
    chainOk: true,
    samples: all.slice(-RECENT_PERF_SAMPLE_LIMIT).reverse(),
    currentSession,
    baseline: baselineStats,
    ...(p95DeltaMs !== undefined ? { p95DeltaMs } : {}),
    contextHigh,
    ...(hint !== undefined ? { hint } : {}),
    versions,
    ...(slowestPhase !== undefined ? { slowestPhase } : {}),
    ...(versionRegression !== undefined ? { versionRegression } : {})
  };
}

// ── Shared low-level: quarantine + atomic write ──────────────────────────────────────

function quarantineLedger(workspaceRoot: string, at: Date): string {
  const file = localDiagnosticsPath(workspaceRoot);
  const stamp = at.toISOString().replace(/[:.]/g, "-");
  let target = `${file}.corrupt-${stamp}`;
  let attempt = 1;
  while (existsSync(target)) {
    target = `${file}.corrupt-${stamp}-${attempt}`;
    attempt += 1;
  }
  renameSync(file, target);
  return path.relative(workspaceRoot, target);
}

function writeLedger(
  workspaceRoot: string,
  env: NodeJS.ProcessEnv,
  ledger: {
    readonly enabled: boolean;
    readonly consentAt?: string;
    readonly entries: readonly DiagnosticEntry[];
    readonly quarantined: readonly LocalDiagnosticsQuarantine[];
  }
): void {
  const file = localDiagnosticsPath(workspaceRoot);
  ensurePrivateOmegaDir(path.dirname(file));
  writeFileAtomic(
    file,
    `${JSON.stringify(
      {
        protocol: LOCAL_DIAGNOSTICS_PROTOCOL,
        enabled: ledger.enabled,
        ...(ledger.consentAt !== undefined ? { consentAt: ledger.consentAt } : {}),
        ...(ledger.enabled && ledger.consentAt !== undefined ? { consentSig: consentSignature(loadOrCreateKey(env), workspaceRoot, ledger.consentAt) } : {}),
        ...(ledger.quarantined.length > 0 ? { quarantined: ledger.quarantined } : {}),
        entries: ledger.entries
      },
      null,
      2
    )}\n`
  );
}

/** 0600 tmp-file + rename so a crash mid-write can never leave a truncated ledger/key behind. */
function writeFileAtomic(file: string, content: string): void {
  const tmp = `${file}.tmp-${process.pid.toString(36)}`;
  writeFileSync(tmp, content, { mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    // best-effort: the write itself succeeded; permissions stay whatever the platform allows
  }
  renameSync(tmp, file);
}
// P-POLL B2 close-out (R57-1): the key check above calls the RegExp method own-fields.ts captured at load.
import { ownField, regExpTest } from "../own-fields.js";

// ── The certificate of the chosen provider ───────────────────────────────────────────

/** The part of a TLS connection that the check needs. */
export interface TlsProbeSocket {
  once(event: "secureConnect" | "error" | "close", listener: (error?: unknown) => void): unknown;
  setTimeout(ms: number, listener: () => void): unknown;
  unref(): unknown;
  destroy(): unknown;
}

export interface CertificateCheckOptions {
  readonly env?: NodeJS.ProcessEnv;
  /** Nobody waits for the answer, and after this time it no longer matters. */
  readonly timeoutMs?: number;
  /** Test seam: opens the connection. */
  readonly connect?: (at: { readonly host: string; readonly port: number; readonly servername?: string }) => TlsProbeSocket;
}

const PROXIES = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"];

/**
 * Whether this computer refuses the certificate at `address`, and why. It opens one connection, sends no request and no key, and
 * closes it. Undefined for everything else: an address that does not answer, no network and a slow one say nothing about a
 * certificate. Not asked behind a proxy, which this connection would pass by, nor where the person switched the check off.
 */
export async function certificateProblemAt(address: string, options: CertificateCheckOptions = {}): Promise<{ readonly host: string; readonly problem: TlsProblem } | undefined> {
  const env = options.env ?? process.env;
  if (!URL.canParse(address) || env.NODE_TLS_REJECT_UNAUTHORIZED === "0" || PROXIES.some((name) => (env[name] ?? "").trim() !== "")) return undefined;
  const url = new URL(address);
  if (url.protocol !== "https:") return undefined;
  const host = url.hostname.replace(/^\[(.*)\]$/u, "$1");
  try {
    const [{ connect }, { isIP }] = await Promise.all([import("node:tls"), import("node:net")]);
    const socket = (options.connect ?? connect)({ host, port: Number(url.port || 443), ...(isIP(host) === 0 ? { servername: host } : {}) });
    const problem = await new Promise<TlsProblem | undefined>((resolve) => {
      socket.unref();
      socket.once("secureConnect", () => resolve(undefined));
      socket.once("error", (error) => resolve(tlsVerificationProblem(error)));
      socket.once("close", () => resolve(undefined));
      socket.setTimeout(options.timeoutMs ?? 4_000, () => resolve(undefined));
    });
    socket.destroy();
    return problem === undefined ? undefined : { host, problem };
  } catch {
    return undefined;
  }
}

/** The address that the messages of a chat with `provider` go to; undefined where nobody knows it before the first one. */
export async function addressOfProvider(provider: string, env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  if (provider === "gateway") return (await import("./words-of-chats.js")).gatewayAddress(env);
  const [{ vendorBaseUrl }, { anthropicBaseUrlFromEnv, VENDOR_PROFILES }, { loadCustomProviders }] = await Promise.all([
    import("../connect/backend.js"), import("../connect/vendor-metadata.js"), import("./custom-providers/with-overlay.js")
  ]);
  if (provider === "anthropic") return anthropicBaseUrlFromEnv(env) ?? "https://api.anthropic.com";
  if (provider === "openai") return env.OPENAI_BASE_URL?.trim() || "https://api.openai.com";
  if (provider === "openai-chatgpt") return "https://chatgpt.com";
  const profile = ownField(VENDOR_PROFILES as Readonly<Record<string, (typeof VENDOR_PROFILES)[keyof typeof VENDOR_PROFILES]>>, provider);
  const address = profile !== undefined ? vendorBaseUrl(provider as keyof typeof VENDOR_PROFILES, profile, env)
    : loadCustomProviders(env).find(({ id }) => id.toLowerCase() === provider.toLowerCase())?.baseUrl;
  // An address with a part to fill in (`https://{resource}.example`) is none yet.
  return address === undefined || address === "" || address.includes("{") ? undefined : address;
}
import { type TlsProblem, tlsVerificationProblem } from "./auth-error-hint.js";
