import { createHmac } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import path from "node:path";
import { OMEGA_SKILL_ARTIFACT_PROTOCOL, type OmegaSkillArtifact, type OmegaSkillVerification, type SkillManifest } from "@omega/core";
import { connectHomeDir } from "../connect/store.js";
import {
  admitAndSignSkill,
  loadOrCreateHexKey,
  readKeyFile,
  skillSigningKeyPath,
  verifySkillArtifact,
  writeFileAtomic
} from "./skills-signing.js";

/**
 * W3-04 skills-with-proof — the durable registry: persist / activate / roll back skill packs at
 * `<workspace>/.omega/skills.json` (atomic, 0600), and expose which skills are LIVE (active AND
 * signature-verified — see `skills-signing.ts`) so a caller registers them as `/skill-name` commands
 * and `@skill` mentions. A pack whose signature does NOT verify is INERT (listed with a reason, never
 * callable). The capability-pack JOURNAL is an append-only HMAC-chained log (machine-local 0600 key at
 * `<omega home>/skills-journal.key`) that makes history tamper-evident and powers rollback; a journal
 * that fails keyed verification is fail-closed (rollback refuses, next write quarantines the store).
 */

// Re-export the trust boundary so `./skills-registry.js` stays the single import surface for callers.
export { admitAndSignSkill, verifySkillArtifact, skillSigningKeyPath };

/** The store path relative to the workspace root (for receipts/UI copy). */
export const SKILLS_STORE_RELATIVE_PATH = ".omega/skills.json";

/** Versioned protocol id stamped into the store file. */
export const SKILLS_PACK_PROTOCOL = "omega-skill-pack/v1" as const;

/** The journal chain anchor. */
const GENESIS_HASH = "genesis";

export type SkillJournalKind = "install" | "activate" | "deactivate" | "uninstall" | "rollback";

/** One HMAC-chained lifecycle event in the capability-pack journal (`fingerprint` is `-` for rollback). */
export interface SkillJournalEntry {
  readonly seq: number;
  readonly kind: SkillJournalKind;
  readonly skillName: string;
  readonly fingerprint: string;
  readonly at: string;
  readonly sessionId: string;
  readonly prevHash: string;
  readonly hash: string;
  readonly note?: string;
}

/** A stored skill pack: the signed artifact plus the operator's activation intent (LIVE also needs a verified signature). */
export interface SkillPackRecord {
  readonly id: number;
  readonly artifact: OmegaSkillArtifact;
  readonly installedAt: string;
  readonly sessionId: string;
  readonly active: boolean;
}

/** A pack evaluated against the trust gate at load time; `live` = active AND verified. */
export interface EvaluatedSkillPack {
  readonly record: SkillPackRecord;
  readonly verification: OmegaSkillVerification;
  readonly live: boolean;
}

export interface SkillPacksSnapshot {
  readonly packs: readonly EvaluatedSkillPack[];
  readonly journal: readonly SkillJournalEntry[];
  /** True when the journal is an intact keyed HMAC chain under this machine's journal key. */
  readonly journalOk: boolean;
  readonly quarantined?: readonly SkillStoreQuarantine[];
}

export interface SkillStoreQuarantine {
  readonly file: string;
  readonly at: string;
}

// Paths + keys

export function resolveSkillsStorePath(workspaceRoot: string): string {
  return path.join(workspaceRoot, ".omega", "skills.json");
}

/** Machine-local journal-chain-key path (0600, under the Omega home). Never the signing key. */
export function skillsJournalKeyPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(connectHomeDir(env), "skills-journal.key");
}

// Store load

export function loadSkillPacks(workspaceRoot: string, env: NodeJS.ProcessEnv = process.env): SkillPacksSnapshot {
  const file = resolveSkillsStorePath(workspaceRoot);
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return { packs: [], journal: [], journalOk: true };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { packs: [], journal: [], journalOk: false };
  }
  const container = parsed as { readonly packs?: unknown; readonly journal?: unknown; readonly quarantined?: unknown };
  const records = Array.isArray(container?.packs) ? container.packs.filter(isSkillPackShape) : [];
  const rawJournal = Array.isArray(container?.journal) ? container.journal : [];
  const journal = rawJournal.filter(isJournalEntryShape);
  const journalOk = journal.length === rawJournal.length && verifyJournalChain(journal, env);
  const quarantined = readQuarantineNotices(container?.quarantined, workspaceRoot);
  const held = skillsHeld(file, env); const packs = records.map((record) => {
    const verification = held === undefined ? verifySkillArtifact(record.artifact, env) : { ok: false, blockedReason: held };
    return { record, verification, live: record.active && verification.ok };
  });
  return { packs, journal, journalOk, ...(quarantined.length > 0 ? { quarantined } : {}) };
}

/** LIVE skills (active AND verified) — the ones whose `/skill-name` command + `@skill` mention apply. */
export function liveSkills(snapshot: SkillPacksSnapshot): readonly OmegaSkillArtifact[] {
  return snapshot.packs.filter((pack) => pack.live).map((pack) => pack.record.artifact);
}

/** Active-but-inert skills (operator activated them, signature does not verify) + the reason. */
export function inertSkills(snapshot: SkillPacksSnapshot): ReadonlyArray<{ readonly artifact: OmegaSkillArtifact; readonly reason: string }> {
  return snapshot.packs
    .filter((pack) => pack.record.active && !pack.verification.ok)
    .map((pack) => ({ artifact: pack.record.artifact, reason: pack.verification.blockedReason ?? "unverified" }));
}

// Lifecycle (install / activate / deactivate / uninstall / rollback)

export interface SkillLifecycleInput {
  readonly workspaceRoot: string;
  readonly sessionId: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => Date;
}

export interface SkillLifecycleResult {
  readonly ok: boolean;
  readonly reason?: string;
  readonly snapshot: SkillPacksSnapshot;
  /** Workspace-relative path a tampered store was moved to (never silently discarded). */
  readonly quarantinedTo?: string;
}

/** Install (and activate) a signed artifact. A duplicate name replaces the prior pack (re-installs). */
export function installSkill(input: SkillLifecycleInput & { readonly artifact: OmegaSkillArtifact }): SkillLifecycleResult {
  const name = input.artifact.skill?.name;
  if (typeof name !== "string" || name.trim().length === 0) {
    return { ok: false, reason: "artifact has no skill name", snapshot: loadSkillPacks(input.workspaceRoot, input.env ?? process.env) };
  }
  return mutateStore(input, (packs) => {
    const now = (input.now ?? (() => new Date()))();
    const survivors = packs.filter((pack) => pack.artifact.skill?.name !== name);
    const id = packs.reduce((max, pack) => Math.max(max, pack.id), 0) + 1;
    const record: SkillPackRecord = { id, artifact: input.artifact, installedAt: now.toISOString(), sessionId: input.sessionId, active: true };
    return { packs: [...survivors, record], event: { kind: "install", skillName: name, fingerprint: fingerprintOf(input.artifact) } };
  });
}

/** Flip a pack's activation intent. No-op result when the name is unknown or already in that state. */
export function setSkillActive(input: SkillLifecycleInput & { readonly name: string; readonly active: boolean }): SkillLifecycleResult {
  return mutateStore(input, (packs) => {
    const target = packs.find((pack) => pack.artifact.skill?.name === input.name);
    if (target === undefined) return { error: `no skill named '${input.name}'` };
    if (target.active === input.active) return { error: `skill '${input.name}' is already ${input.active ? "active" : "inactive"}` };
    return {
      packs: packs.map((pack) => (pack === target ? { ...pack, active: input.active } : pack)),
      event: { kind: input.active ? "activate" : "deactivate", skillName: input.name, fingerprint: fingerprintOf(target.artifact) }
    };
  });
}

/** Remove a pack entirely. */
export function uninstallSkill(input: SkillLifecycleInput & { readonly name: string }): SkillLifecycleResult {
  return mutateStore(input, (packs) => {
    const target = packs.find((pack) => pack.artifact.skill?.name === input.name);
    if (target === undefined) return { error: `no skill named '${input.name}'` };
    return {
      packs: packs.filter((pack) => pack !== target),
      event: { kind: "uninstall", skillName: input.name, fingerprint: fingerprintOf(target.artifact) }
    };
  });
}

/**
 * Undo the most recent lifecycle op (activate↔deactivate, install→uninstall). Fail-closed: refuses
 * when the journal chain does not verify. Appends a `rollback` marker recording what it undid.
 */
export function rollbackLastSkillChange(input: SkillLifecycleInput): SkillLifecycleResult {
  const env = input.env ?? process.env;
  const snapshot = loadSkillPacks(input.workspaceRoot, env);
  if (!snapshot.journalOk) return { ok: false, reason: "capability journal failed verification — rollback refused (fail-closed)", snapshot };
  const last = [...snapshot.journal].reverse().find((entry) => entry.kind !== "rollback");
  if (last === undefined) return { ok: false, reason: "no capability change to roll back", snapshot };
  const undo = invertLifecycle(last, snapshot.packs.map((pack) => pack.record));
  if (undo === undefined) return { ok: false, reason: `cannot roll back a ${last.kind} of '${last.skillName}' (state already changed)`, snapshot };
  return mutateStore(input, () => ({
    packs: undo.packs,
    event: { kind: "rollback", skillName: last.skillName, fingerprint: "-", note: `undo ${last.kind}` }
  }));
}

function invertLifecycle(
  last: SkillJournalEntry,
  records: readonly SkillPackRecord[]
): { readonly packs: readonly SkillPackRecord[] } | undefined {
  const target = records.find((pack) => pack.artifact.skill?.name === last.skillName);
  switch (last.kind) {
    case "activate":
      return target?.active === true ? { packs: records.map((p) => (p === target ? { ...p, active: false } : p)) } : undefined;
    case "deactivate":
      return target?.active === false ? { packs: records.map((p) => (p === target ? { ...p, active: true } : p)) } : undefined;
    case "install":
      return target !== undefined ? { packs: records.filter((p) => p !== target) } : undefined;
    // An uninstall discards the artifact bytes; it is not reversible by rollback (refuse, don't fabricate).
    case "uninstall":
      return undefined;
    default:
      return undefined;
  }
}

interface MutationOutcome {
  readonly packs?: readonly SkillPackRecord[];
  readonly event?: { readonly kind: SkillJournalKind; readonly skillName: string; readonly fingerprint: string; readonly note?: string };
  readonly error?: string;
}

/** The single write path: load → verify journal → quarantine-on-tamper → mutate → append a chained
 *  journal event → atomic 0600 write. Every mutation re-anchors from a VERIFIED base only. */
function mutateStore(input: SkillLifecycleInput, mutate: (packs: readonly SkillPackRecord[]) => MutationOutcome): SkillLifecycleResult {
  const env = input.env ?? process.env;
  const now = (input.now ?? (() => new Date()))();
  const snapshot = loadSkillPacks(input.workspaceRoot, env), held = skillsHeld(resolveSkillsStorePath(input.workspaceRoot), env); if (held !== undefined) return { ok: false, reason: `nothing was changed: ${held}`, snapshot };
  const outcome = mutate(snapshot.packs.map((pack) => pack.record));
  if (outcome.error !== undefined || outcome.packs === undefined || outcome.event === undefined) {
    return { ok: false, reason: outcome.error ?? "no change", snapshot };
  }

  const notices = [...(snapshot.quarantined ?? [])];
  let quarantinedTo: string | undefined;
  const baseJournal = snapshot.journalOk ? snapshot.journal : [];
  if (!snapshot.journalOk && existsSync(resolveSkillsStorePath(input.workspaceRoot))) {
    quarantinedTo = quarantineStore(input.workspaceRoot, now);
    notices.push({ file: quarantinedTo, at: now.toISOString() });
  }

  const key = loadOrCreateHexKey(skillsJournalKeyPath(env));
  const seq = baseJournal.reduce((max, entry) => Math.max(max, entry.seq), 0) + 1;
  const prevHash = baseJournal.length > 0 ? (baseJournal[baseJournal.length - 1] as SkillJournalEntry).hash : GENESIS_HASH;
  const unhashed = {
    seq,
    kind: outcome.event.kind,
    skillName: outcome.event.skillName,
    fingerprint: outcome.event.fingerprint,
    at: now.toISOString(),
    sessionId: input.sessionId,
    prevHash,
    ...(outcome.event.note !== undefined ? { note: outcome.event.note } : {})
  };
  const entry: SkillJournalEntry = { ...unhashed, hash: journalHash(key, unhashed) };
  writeStore(input.workspaceRoot, outcome.packs, [...baseJournal, entry], notices);
  return {
    ok: true,
    snapshot: loadSkillPacks(input.workspaceRoot, env),
    ...(quarantinedTo !== undefined ? { quarantinedTo } : {})
  };
}

// Journal integrity

function journalHash(key: string, entry: Omit<SkillJournalEntry, "hash">): string {
  return createHmac("sha256", key)
    .update([
      SKILLS_PACK_PROTOCOL,
      String(entry.seq),
      entry.kind,
      entry.skillName,
      entry.fingerprint,
      entry.at,
      entry.sessionId,
      entry.prevHash,
      entry.note ?? ""
    ].join("\n"))
    .digest("hex");
}

export function verifyJournalChain(journal: readonly SkillJournalEntry[], env: NodeJS.ProcessEnv = process.env): boolean {
  if (journal.length === 0) {
    return true;
  }
  const key = readKeyFile(skillsJournalKeyPath(env));
  if (key === undefined) {
    return false;
  }
  let prev = GENESIS_HASH;
  for (const entry of journal) {
    const { hash, ...unhashed } = entry;
    if (entry.prevHash !== prev || journalHash(key, unhashed) !== hash) {
      return false;
    }
    prev = hash;
  }
  return true;
}

// Naming helpers (for slash-command + mention registration)

/** Sanitize a skill name into a slash-safe token: lower-case `[a-z0-9-]`, collapsed. Empty ⇒ undefined. */
export function sanitizeSkillToken(name: string): string | undefined {
  const token = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return token.length > 0 ? token : undefined;
}

/** The `/skill-name` command token for a skill, or undefined when the name has no usable token. */
export function skillCommandName(skill: SkillManifest): string | undefined {
  const token = sanitizeSkillToken(skill.name);
  return token !== undefined ? `/${token}` : undefined;
}

// Store persistence internals

function fingerprintOf(artifact: OmegaSkillArtifact): string {
  return artifact.provenance?.fingerprint ?? "-";
}

function writeStore(
  workspaceRoot: string,
  packs: readonly SkillPackRecord[],
  journal: readonly SkillJournalEntry[],
  quarantined: readonly SkillStoreQuarantine[]
): void {
  const file = resolveSkillsStorePath(workspaceRoot);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileAtomic(file, `${JSON.stringify({
    protocol: SKILLS_PACK_PROTOCOL,
    ...(quarantined.length > 0 ? { quarantined } : {}),
    packs,
    journal
  }, null, 2)}\n`);
}

function quarantineStore(workspaceRoot: string, at: Date): string {
  const file = resolveSkillsStorePath(workspaceRoot);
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

function readQuarantineNotices(value: unknown, workspaceRoot: string): SkillStoreQuarantine[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((e): e is SkillStoreQuarantine => e !== null && typeof e === "object" && typeof (e as SkillStoreQuarantine).file === "string" && typeof (e as SkillStoreQuarantine).at === "string")
    .filter((notice) => existsSync(path.join(workspaceRoot, notice.file)));
}

const JOURNAL_KINDS = new Set<SkillJournalKind>(["install", "activate", "deactivate", "uninstall", "rollback"]);

function isSkillPackShape(value: unknown): value is SkillPackRecord {
  const pack = value as Partial<SkillPackRecord> | null;
  if (pack === null || typeof pack !== "object") return false;
  const artifact = pack.artifact as Partial<OmegaSkillArtifact> | undefined;
  return (
    typeof pack.id === "number" && Number.isInteger(pack.id) &&
    typeof pack.installedAt === "string" && typeof pack.sessionId === "string" && typeof pack.active === "boolean" &&
    artifact !== undefined && artifact !== null && typeof artifact === "object" &&
    artifact.protocol === OMEGA_SKILL_ARTIFACT_PROTOCOL && typeof artifact.skill === "object" && artifact.skill !== null
  );
}

function isJournalEntryShape(value: unknown): value is SkillJournalEntry {
  const entry = value as Partial<SkillJournalEntry> | null;
  return (
    entry !== null &&
    typeof entry === "object" &&
    typeof entry.seq === "number" &&
    Number.isInteger(entry.seq) &&
    JOURNAL_KINDS.has(entry.kind as SkillJournalKind) &&
    typeof entry.skillName === "string" &&
    typeof entry.fingerprint === "string" &&
    typeof entry.at === "string" &&
    typeof entry.sessionId === "string" &&
    typeof entry.prevHash === "string" &&
    typeof entry.hash === "string" &&
    (entry.note === undefined || typeof entry.note === "string")
  );
}

/** Why the skills that a link leads to outside this project are neither used nor changed yet, and what the person can do. */
function skillsHeld(file: string, env: NodeJS.ProcessEnv): string | undefined {
  const waits = waitsBehindLink(file, env); // the way on stands first: a long path is cut
  return waits === undefined ? undefined : `to use the skills there, run \`omega permissions trust-directory trusted\` at a terminal, or \`omega chat --trust-directory trusted\`, in ${waits.folders.join(" and in ")}; ${waits.words}`;
}
import { waitsBehindLink } from "../project-data-gate.js";
