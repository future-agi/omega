import { createHmac, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { ensurePrivateOmegaDir } from "./config.js";
import path from "node:path";
import { connectHomeDir } from "../connect/store.js";
import { normalizeWhitespace } from "./operator-state.js";
import { directoryFirstTrustedAt, directoryTrustAllowsRelaxations, directoryTrustRecordedBefore, resolveDirectoryKey } from "./directory-trust.js";

/**
 * W1-05 durable approval rules — the disk store that makes the approval overlay's "always" choice
 * real across sessions. One concern: persist / verify / match exact-command rules at
 * `<workspace>/.omega/approval-rules.json` (written atomically, 0600, HMAC-chained with a
 * machine-local key so a file shipped inside a cloned repo can never self-validate).
 *
 * Scope contract (stated everywhere a rule is consulted): a rule ONLY skips the confirmation
 * prompt, and only for the EXACT command the operator approved (whitespace-normalized equality —
 * `npm install` never covers `npm install other-pkg`). It never lifts the safety floors — the
 * sandbox denylist/anti-leak still governs at execution time, the destructive-shape/opaque-payload
 * escalation refuses the skip, and plan mode blocks mutation tools before rules are even consulted.
 *
 * Integrity model: every entry's hash is HMAC-SHA256 over its fields, its workspace's real path + the previous hash, keyed by
 * a 0600 secret at `<omega home>/approval-rules.key` (generated on first save; NEVER inside the
 * workspace). A store that fails keyed verification — hand-edits, forged repo-shipped files, and
 * pre-key legacy stores alike — is fail-closed: listable, never honored, refused by revoke, and
 * moved aside to `approval-rules.json.corrupt-<ts>` (not silently discarded) by the next save.
 */

/** The store path relative to the workspace root (for receipts/UI copy). */
export const APPROVAL_RULES_STORE_RELATIVE_PATH = ".omega/approval-rules.json";

/**
 * Versioned protocol id stamped into the store file and mixed into every entry hash. v3 binds each entry to its
 * workspace's real path, so a rules file copied into another directory never verifies there.
 */
const APPROVAL_RULES_PROTOCOL = "omega-approval-rules/v3";
/**
 * What releases before 1.10 wrote: the same key and chain without the workspace. Such a store is read under its own
 * id (see `readEarlierStore`). The id is part of every hash, so neither version's entries verify as the other's.
 */
const EARLIER_APPROVAL_RULES_PROTOCOL = "omega-approval-rules/v2";

/** The chain anchor: the first entry's `prevHash`. */
const GENESIS_HASH = "genesis";

/**
 * `exact-command` is what "always" saves today (whitespace-normalized full-command equality).
 * `command-prefix` holds a script or tool of the project in one folder (`familyRule` in kept-families.ts), which an
 * earlier release compares as a whole line and so asks about. The legacy rules of this kind are matched exactly too
 * (tightening), but legacy stores predate the keyed chain so they never verify or auto-run.
 */
export type ApprovalRuleKind = "exact-command" | "command-prefix";

export interface ApprovalRule {
  readonly id: number;
  readonly kind: ApprovalRuleKind;
  readonly pattern: string;
  readonly createdAt: string;
  readonly sessionId: string;
  readonly prevHash: string;
  readonly hash: string;
}

/** A store that failed verification and was moved aside by a save (never silently discarded). */
export interface ApprovalRulesQuarantine {
  /** Workspace-relative path of the moved-aside file (delete it to clear the warning). */
  readonly file: string;
  /** ISO timestamp of when it was moved aside. */
  readonly at: string;
}

export interface ApprovalRulesSnapshot {
  readonly rules: readonly ApprovalRule[];
  /**
   * True when every entry's keyed HMAC links to its predecessor and re-computes to its stored
   * hash under THIS machine's key. A hand-edited, forged, copied-from-elsewhere, or corrupt store
   * fails verification — callers MUST treat `chainOk: false` as "no rules" for auto-approval
   * (fail-closed) while still being able to LIST what the file claims.
   */
  readonly chainOk: boolean;
  /** Prior stores that failed verification and were quarantined (only ones still on disk). */
  readonly quarantined?: readonly ApprovalRulesQuarantine[];
  /** Present for an intact store of a release before 1.10: its answers that do not count, not in `rules`, and why. `countOnceTrusted`: see `readEarlierStore`. */
  readonly askedAgain?: { readonly rules: readonly ApprovalRule[]; readonly because: "tracked-by-git" | "git-cannot-tell" | "older-than-trust" | "not-trusted-now" | "never-trusted" | LinkHold; readonly countOnceTrusted?: number };
}

/** Absolute path of the rules store for `workspaceRoot`. */
export function approvalRulesPath(workspaceRoot: string): string {
  return path.join(workspaceRoot, ".omega", "approval-rules.json");
}

/**
 * Absolute path of the machine-local HMAC key (0600, under the Omega home — honors `OMEGA_HOME`).
 * Deliberately OUTSIDE the workspace: a cloned repo can ship a rules file but never the key that
 * makes one verify, so repo-shipped stores are inert until the operator re-approves here.
 */
export function approvalRulesKeyPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(connectHomeDir(env), "approval-rules.key");
}

const KEY_HEX_PATTERN = /^[0-9a-f]{64}$/i;

/** The key when present and well-formed; undefined otherwise (⇒ non-empty stores cannot verify). */
function readApprovalRulesKey(env: NodeJS.ProcessEnv): Buffer | undefined {
  let raw: string;
  try {
    raw = readFileSync(approvalRulesKeyPath(env), "utf8").trim();
  } catch {
    return undefined;
  }
  return regExpTest(KEY_HEX_PATTERN, raw) ? Buffer.from(raw, "hex") : undefined;
}

/** Read the key, generating a fresh 32-byte secret (0700 dir, 0600 file, atomic) on first use. */
function loadOrCreateApprovalRulesKey(env: NodeJS.ProcessEnv): Buffer {
  const existing = readApprovalRulesKey(env);
  if (existing !== undefined) {
    return existing;
  }
  const key = randomBytes(32);
  const file = approvalRulesKeyPath(env);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileAtomic(file, `${key.toString("hex")}\n`);
  return key;
}

function ruleHash(key: Buffer, workspaceRoot: string, entry: Omit<ApprovalRule, "hash">, protocol = APPROVAL_RULES_PROTOCOL): string {
  return createHmac("sha256", key)
    .update([
      protocol,
      // The directory itself, not the route to it: the same key the directory-trust store uses.
      ...(protocol === EARLIER_APPROVAL_RULES_PROTOCOL ? [] : [resolveDirectoryKey(workspaceRoot)]),
      String(entry.id),
      entry.kind,
      entry.pattern,
      entry.createdAt,
      entry.sessionId,
      entry.prevHash
    ].join("\n"))
    .digest("hex");
}

/**
 * True when `rules` forms an intact keyed-HMAC chain from the genesis anchor under this machine's
 * key, for the workspace at `workspaceRoot`. An empty list is trivially intact; a non-empty list with
 * no key on disk, or one written for another workspace, can never verify.
 */
export function verifyApprovalRuleChain(rules: readonly ApprovalRule[], workspaceRoot: string, env: NodeJS.ProcessEnv = process.env, protocol = APPROVAL_RULES_PROTOCOL): boolean {
  if (rules.length === 0) {
    return true;
  }
  const key = readApprovalRulesKey(env);
  if (key === undefined) {
    return false;
  }
  let prev = GENESIS_HASH;
  for (const rule of rules) {
    if (rule.prevHash !== prev || ruleHash(key, workspaceRoot, rule, protocol) !== rule.hash) {
      return false;
    }
    prev = rule.hash;
  }
  return true;
}

/**
 * Re-link `entries` into a fresh valid chain (ids and payload fields preserved). Used after a
 * revoke removes an entry from the middle of a VERIFIED chain: the chain attests the CURRENT
 * file's integrity, so the survivors are re-anchored rather than left dangling from a removed
 * hash. Never reached for an unverified store — revoke fails closed before re-chaining.
 */
function chainApprovalRules(key: Buffer, workspaceRoot: string, entries: readonly Omit<ApprovalRule, "prevHash" | "hash">[], protocol = APPROVAL_RULES_PROTOCOL): ApprovalRule[] {
  const chained: ApprovalRule[] = [];
  let prev = GENESIS_HASH;
  for (const entry of entries) {
    const unhashed = { ...entry, prevHash: prev };
    const rule: ApprovalRule = { ...unhashed, hash: ruleHash(key, workspaceRoot, unhashed, protocol) };
    chained.push(rule);
    prev = rule.hash;
  }
  return chained;
}

/**
 * The rule matching `command`, if any — EXACT full-command equality after whitespace
 * normalization, matching the overlay's "always allow this exact command" promise. A saved
 * `npm install` never covers `npm install other-pkg`. Legacy `command-prefix` rules are matched
 * exactly too (tightening only).
 */
export function matchApprovalRule(rules: readonly ApprovalRule[], command: string): ApprovalRule | undefined {
  const normalized = normalizeWhitespace(command);
  return rules.find((rule) => normalizeWhitespace(rule.pattern) === normalized);
}

/**
 * Load + verify the store. Missing file ⇒ empty and trustworthy. Unparseable JSON or
 * structurally-invalid entries ⇒ whatever survives parsing is returned for LISTING, with
 * `chainOk: false` so nothing is honored for auto-approval.
 */
export function loadApprovalRules(workspaceRoot: string, env: NodeJS.ProcessEnv = process.env): ApprovalRulesSnapshot {
  const file = approvalRulesPath(workspaceRoot);
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return { rules: [], chainOk: true };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { rules: [], chainOk: false };
  }
  const container = parsed as { readonly protocol?: unknown; readonly rules?: unknown; readonly quarantined?: unknown };
  const quarantined = readQuarantineNotices(container?.quarantined, workspaceRoot);
  const list = Array.isArray(container?.rules) ? container.rules : undefined;
  if (list === undefined) {
    return { rules: [], chainOk: false, ...(quarantined.length > 0 ? { quarantined } : {}) };
  }
  const rules = list.filter(isApprovalRuleShape);
  const allValid = rules.length === list.length;
  if (container.protocol === EARLIER_APPROVAL_RULES_PROTOCOL && allValid && verifyApprovalRuleChain(rules, workspaceRoot, env, EARLIER_APPROVAL_RULES_PROTOCOL)) {
    return { ...readEarlierStore(rules, workspaceRoot, env), chainOk: true, ...(quarantined.length > 0 ? { quarantined } : {}) };
  }
  return {
    rules,
    chainOk: allValid && (verifyApprovalRuleChain(rules, workspaceRoot, env) || homeOfRules(rules, workspaceRoot, env) !== undefined),
    ...(quarantined.length > 0 ? { quarantined } : {})
  };
}

/**
 * Which answers of an intact store from before 1.10 still count: none unless the directory is trusted now. Its entries
 * do not name the workspace, so it also takes proof that they were given here. Either the store is the file an earlier
 * release used in this directory, trusted then and unchanged since; or an entry is younger than the first recorded
 * trust in this very directory and git does not track the store. One that came with a project is older than the trust,
 * newer than the update, or tracked. What a rule covers, and every check beside it, is the same for both versions.
 * While the directory is not trusted, `countOnceTrusted` is how many a yes to it brings back; git is not asked then, so none may.
 * None counts, trusted or not, when links lead to the rules of another project or came with this one (`linkedFile`).
 */
function readEarlierStore(rules: readonly ApprovalRule[], workspaceRoot: string, env: NodeJS.ProcessEnv): Pick<ApprovalRulesSnapshot, "rules" | "askedAgain"> {
  const trusted = directoryTrustAllowsRelaxations({ workspaceRoot, env });
  const linked = linkedFile(approvalRulesPath(workspaceRoot), env)?.because;
  if (linked !== undefined) return { rules: [], askedAgain: { rules, because: linked, ...(trusted ? {} : { countOnceTrusted: 0 }) } };
  if (trusted && usedByEarlierRelease(workspaceRoot, env)) return { rules, askedAgain: { rules: [], because: "older-than-trust" } };
  const trustedSince = directoryFirstTrustedAt({ workspaceRoot, env });
  const givenHere = rules.filter((rule) => trustedSince !== undefined && trustedSince <= rule.createdAt);
  if (!trusted) return { rules: [], askedAgain: { rules, because: givenHere.length > 0 ? "not-trusted-now" : "never-trusted", countOnceTrusted: givenHere.length } };
  const held = givenHere.length > 0 ? gitMayTrack(approvalRulesPath(workspaceRoot), env) : undefined;
  return held !== undefined
    ? { rules: [], askedAgain: { rules, because: held } }
    : { rules: givenHere, askedAgain: { rules: rules.filter((rule) => !givenHere.includes(rule)), because: "older-than-trust" } };
}

/** Whether the store of a trusted directory is the one an earlier release read here: in place, unchanged since, and the trust recorded before. */
function usedByEarlierRelease(workspaceRoot: string, env: NodeJS.ProcessEnv): boolean {
  const end = earlierReleaseEnd(env);
  const file = approvalRulesPath(workspaceRoot);
  if (end === undefined || !directoryTrustRecordedBefore({ workspaceRoot, env, end })) return false;
  // A link could make an old file elsewhere this directory's file today.
  return resolveDirectoryKey(file) === approvalRulesPath(resolveDirectoryKey(workspaceRoot)) && unchangedSinceEarlierRelease(file, env);
}

/** One line about the answers of an earlier release that do not count, with what a script can do; undefined when all count. */
export function earlierRulesNotCounted(snapshot: ApprovalRulesSnapshot): string | undefined {
  const asked = snapshot.askedAgain;
  if (asked === undefined || asked.rules.length === 0) return undefined;
  const { rules, because } = asked;
  const count = `${rules.length} saved approval${rules.length === 1 ? "" : "s"} from before 1.10`;
  const chat = asked.countOnceTrusted === undefined ? "omega chat" : "omega chat --trust-directory trusted";
  const inScript = `in a script, "/approve <command>" as the first line of what is piped into "${chat}" (not with -p) allows a command for that chat`;
  if (because === "another-project")
    return `Omega does not use ${count} here: ".omega" is a link to another project, so they may have been given there; to save answers for this folder, replace the link with a folder of its own; ${inScript}.`;
  const saveAgain = `save them again with "always" in a chat at a terminal; ${inScript}`;
  const cannotTell = `"git status" here shows why; saving them again with "always" works too`;
  const afterTrust = asked.countOnceTrusted === undefined ? undefined : `after "/trust", save them again with "always"`;
  const [why, wayOut] = because === "tracked-by-git"
    ? ["git tracks the file, so it may have come with the project", `"git rm --cached ${APPROVAL_RULES_STORE_RELATIVE_PATH}" lets it count again`]
    : because === "git-cannot-tell"
    ? ["git could not be asked whether the file came with the project", cannotTell]
    : because === "link-tracked-by-git"
    ? ["git tracks the link they are behind, so it may have come with the project", afterTrust ?? saveAgain]
    : because === "link-git-cannot-tell"
    ? ["git could not be asked whether the link they are behind came with the project", afterTrust ?? cannotTell]
    : because === "not-trusted-now"
    ? ["this folder is not trusted now", `after "/trust", answers saved while it was trusted can count again; do that before you save one with "always", which puts the earlier ones aside`]
    : because === "never-trusted"
    ? ["this folder is not trusted", `after "/trust", save them again with "always"`]
    : ["given while this folder was not trusted", saveAgain];
  return `Omega asks once more about ${count}: ${why}; ${wayOut}.`;
}

/** Notices whose quarantined file still exists (deleting the file clears the warning). */
function readQuarantineNotices(value: unknown, workspaceRoot: string): ApprovalRulesQuarantine[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .filter((entry): entry is ApprovalRulesQuarantine => {
      const notice = entry as Partial<ApprovalRulesQuarantine> | null;
      return notice !== null && typeof notice === "object" && typeof notice.file === "string" && typeof notice.at === "string";
    })
    .filter((notice) => existsSync(path.join(workspaceRoot, notice.file)));
}

function isApprovalRuleShape(value: unknown): value is ApprovalRule {
  const rule = value as Partial<ApprovalRule> | null;
  return (
    rule !== null &&
    typeof rule === "object" &&
    typeof rule.id === "number" &&
    Number.isInteger(rule.id) &&
    (rule.kind === "exact-command" || rule.kind === "command-prefix") &&
    typeof rule.pattern === "string" &&
    typeof rule.createdAt === "string" &&
    typeof rule.sessionId === "string" &&
    typeof rule.prevHash === "string" &&
    typeof rule.hash === "string"
  );
}

export interface SaveApprovalRuleInput {
  readonly workspaceRoot: string;
  readonly pattern: string;
  /** `exact-command` when absent. */
  readonly kind?: ApprovalRuleKind;
  readonly sessionId: string;
  readonly now?: () => Date;
  readonly env?: NodeJS.ProcessEnv;
}

export interface SaveApprovalRuleResult {
  readonly rule: ApprovalRule;
  /** False when an identical pattern already existed (the existing rule is returned unchanged). */
  readonly created: boolean;
  /**
   * Workspace-relative path the prior store was moved to when it failed verification (tamper,
   * crash-truncation, or a pre-key legacy store). Preserved on disk for review — never silently
   * discarded; `/permissions rules` warns until the file is deleted.
   */
  readonly quarantinedTo?: string;
  /** Workspace-relative path an intact store from before 1.10 is kept under when some of its answers are asked for again. */
  readonly earlierKeptAt?: string;
}

/**
 * Append a rule for the exact `pattern` (whitespace-normalized) and write the store atomically
 * (tmp + rename, 0600). FAIL-CLOSED on tamper: a store whose chain does not verify is never
 * appended to — the file is QUARANTINED to `approval-rules.json.corrupt-<ts>` (its untrusted
 * entries were already ignored for auto-approval) rather than laundered into a fresh valid chain,
 * and the new rule starts a clean store carrying a visible quarantine notice.
 * Behind a link to a folder that keeps its own rules there, nothing is written: `ApprovalRulesOfOtherFolderError`.
 */
export function saveApprovalRule(input: SaveApprovalRuleInput): SaveApprovalRuleResult {
  return whileAlone(input.workspaceRoot, () => saveApprovalRuleAlone(input));
}

/** Two windows of Omega that save at the same moment keep both answers: one reads and writes the store after the other. */
function whileAlone<T>(workspaceRoot: string, write: () => T): T {
  const file = approvalRulesPath(workspaceRoot);
  try {
    ensurePrivateOmegaDir(path.dirname(file));
    accessSync(path.dirname(file), constants.W_OK);
  } catch {
    return write(); // no folder for a lock: the write itself says what is wrong
  }
  return withFileLock(`${file}.lock`, write);
}

function saveApprovalRuleAlone(input: SaveApprovalRuleInput): SaveApprovalRuleResult {
  const pattern = normalizeWhitespace(input.pattern);
  if (pattern.length === 0) {
    throw new Error("approval rule pattern is empty");
  }
  const env = input.env ?? process.env;
  const now = input.now ?? (() => new Date());
  const snapshot = loadApprovalRules(input.workspaceRoot, env);
  const base = snapshot.chainOk ? [...snapshot.rules] : [];
  const kind = input.kind ?? "exact-command";
  const existing = base.find((rule) => rule.pattern === pattern && (rule.kind === kind || input.kind === undefined));
  if (existing !== undefined) {
    return { rule: existing, created: false };
  }
  const left = rulesOfOtherFolder(input.workspaceRoot, snapshot, env);
  if (left !== undefined) throw new ApprovalRulesOfOtherFolderError(`Approved for this session only. The rule was not saved: ${left}, and ${holdsNoRule(snapshot) ? "nothing was written there" : "the rules there were left as they are"}. To save answers for this folder, ${wayToSaveRules(input.workspaceRoot, env)}.`);
  const notices = [...(snapshot.quarantined ?? [])];
  let quarantinedTo: string | undefined;
  if (!snapshot.chainOk && existsSync(approvalRulesPath(input.workspaceRoot))) {
    quarantinedTo = setStoreAside(input.workspaceRoot, now(), "corrupt");
    notices.push({ file: quarantinedTo, at: now().toISOString() });
  }
  const earlierKeptAt = keepEarlierStore(input.workspaceRoot, snapshot, now());
  const key = loadOrCreateApprovalRulesKey(env);
  const { folder: signer, file } = homeOfRules(base, input.workspaceRoot, env) ?? ownHomeOfRules(input.workspaceRoot);
  // The survivors of an earlier store are linked again, under this version's hash.
  if (snapshot.askedAgain !== undefined) base.splice(0, base.length, ...chainApprovalRules(key, signer, base));
  const id = base.reduce((max, rule) => Math.max(max, rule.id), 0) + 1;
  const unhashed = {
    id,
    kind,
    pattern,
    createdAt: now().toISOString(),
    sessionId: input.sessionId,
    prevHash: base.length > 0 ? (base[base.length - 1] as ApprovalRule).hash : GENESIS_HASH
  };
  const rule: ApprovalRule = { ...unhashed, hash: ruleHash(key, signer, unhashed) };
  writeApprovalRules(file, [...base, rule], notices);
  return { rule, created: true, ...(quarantinedTo !== undefined ? { quarantinedTo } : {}), ...(earlierKeptAt !== undefined ? { earlierKeptAt } : {}) };
}

/** What the person reads after "always". Without the folder's trust most saved answers do not stop the next question. */
export function savedApprovalRuleLine(id: number, folderTrusted: boolean): string {
  const effect = folderTrusted
    ? "this exact command skips the prompt here"
    : `this folder is not trusted, so Omega can ask again, in this chat too; "/trust" makes the answer last`;
  return `✓ saved rule #${id} — ${effect} (sandbox still applies) · /permissions rules to review`;
}

/** Before an earlier store is written anew: keep a copy when it holds answers that are asked for again. The store stays in place until the new one replaces it. */
function keepEarlierStore(workspaceRoot: string, snapshot: ApprovalRulesSnapshot, at: Date): string | undefined {
  return (snapshot.askedAgain?.rules ?? []).length > 0 ? setStoreAside(workspaceRoot, at, "before-1.10") : undefined;
}

/** Move a store that failed verification aside, or copy an intact one (never over an earlier file); workspace-relative result. */
function setStoreAside(workspaceRoot: string, at: Date, why: "corrupt" | "before-1.10"): string {
  const file = approvalRulesPath(workspaceRoot);
  const stamp = at.toISOString().replace(/[:.]/g, "-");
  let target = `${file}.${why}-${stamp}`;
  let attempt = 1;
  while (existsSync(target)) {
    target = `${file}.${why}-${stamp}-${attempt}`;
    attempt += 1;
  }
  if (why === "corrupt") renameSync(file, target);
  else writeFileAtomic(target, readFileSync(file, "utf8"));
  return path.relative(workspaceRoot, target);
}

export interface RevokeApprovalRuleResult {
  readonly removed: ApprovalRule | undefined;
  readonly remaining: number;
  /**
   * False when the store failed verification: revoke REFUSES to rewrite (fail-closed) so a
   * tampered store's unverified survivors are never re-sealed into a chain the gate would honor.
   * Nothing auto-runs from a broken chain; the next "always" quarantines it and starts fresh.
   */
  readonly chainOk: boolean;
  /** Set when nothing was revoked because a link leads to the rules of another folder: where to. */
  readonly ofOtherFolder?: string;
}

/**
 * Remove the rule with `id` and rewrite the store with the survivors re-chained (ids preserved,
 * so a revoked id is never reused within the surviving set; new saves continue from max+1).
 * FAIL-CLOSED on tamper: a store whose chain does not verify is returned untouched with
 * `chainOk: false` — removing one id must never bless the unverified survivors as valid.
 * An answer from before 1.10 that is asked for again can be removed too; see `revokeAskedAgain`.
 */
export function revokeApprovalRule(workspaceRoot: string, id: number, env: NodeJS.ProcessEnv = process.env): RevokeApprovalRuleResult {
  return existsSync(approvalRulesPath(workspaceRoot)) ? whileAlone(workspaceRoot, () => revokeApprovalRuleAlone(workspaceRoot, id, env)) : revokeApprovalRuleAlone(workspaceRoot, id, env);
}

function revokeApprovalRuleAlone(workspaceRoot: string, id: number, env: NodeJS.ProcessEnv): RevokeApprovalRuleResult {
  const snapshot = loadApprovalRules(workspaceRoot, env);
  const ofOtherFolder = holdsNoRule(snapshot) ? undefined : rulesOfOtherFolder(workspaceRoot, snapshot, env);
  if (!snapshot.chainOk || ofOtherFolder !== undefined) {
    return { removed: undefined, remaining: snapshot.rules.length, chainOk: snapshot.chainOk, ...(ofOtherFolder !== undefined ? { ofOtherFolder } : {}) };
  }
  const removed = snapshot.rules.find((rule) => rule.id === id);
  if (removed === undefined) {
    return revokeAskedAgain(workspaceRoot, snapshot, id, env);
  }
  const survivors = snapshot.rules.filter((rule) => rule.id !== id);
  const key = loadOrCreateApprovalRulesKey(env);
  const { folder: signer, file } = homeOfRules(snapshot.rules, workspaceRoot, env) ?? ownHomeOfRules(workspaceRoot);
  const rechained = chainApprovalRules(key, signer, survivors.map(({ prevHash: _prev, hash: _hash, ...entry }) => entry));
  keepEarlierStore(workspaceRoot, snapshot, new Date());
  writeApprovalRules(file, rechained, snapshot.quarantined ?? []);
  return { removed, remaining: rechained.length, chainOk: true };
}

/** The store stays one of the earlier version, so removing one answer never makes another one count. */
function revokeAskedAgain(workspaceRoot: string, snapshot: ApprovalRulesSnapshot, id: number, env: NodeJS.ProcessEnv): RevokeApprovalRuleResult {
  const stored = [...snapshot.rules, ...(snapshot.askedAgain?.rules ?? [])].sort((a, b) => a.id - b.id);
  const removed = snapshot.askedAgain?.rules.find((rule) => rule.id === id);
  if (removed === undefined) {
    return { removed, remaining: snapshot.rules.length, chainOk: true };
  }
  const left = chainApprovalRules(loadOrCreateApprovalRulesKey(env), workspaceRoot, stored.filter((rule) => rule !== removed), EARLIER_APPROVAL_RULES_PROTOCOL);
  writeApprovalRules(approvalRulesPath(workspaceRoot), left, snapshot.quarantined ?? [], EARLIER_APPROVAL_RULES_PROTOCOL);
  return { removed, remaining: left.length, chainOk: true };
}

function writeApprovalRules(
  file: string,
  rules: readonly ApprovalRule[],
  quarantined: readonly ApprovalRulesQuarantine[],
  protocol = APPROVAL_RULES_PROTOCOL
): void {
  ensurePrivateOmegaDir(path.dirname(file));
  writeFileAtomic(file, `${JSON.stringify({
    protocol,
    ...(quarantined.length > 0 ? { quarantined } : {}),
    rules
  }, null, 2)}\n`);
}

/** 0600 tmp-file + rename so a crash mid-write can never leave a truncated store/key behind. */
function writeFileAtomic(file: string, content: string): void {
  const tmp = `${file}.tmp-${process.pid.toString(36)}`;
  writeFileSync(tmp, content, { mode: 0o600 });
  try {
    chmodSync(tmp, 0o600); // `mode` only applies on create; enforce on rewrite of a leftover tmp too
  } catch {
    // best-effort: the write itself succeeded; permissions stay whatever the platform allows
  }
  replaceFileSync(tmp, file);
}
// P-POLL B2 close-out (R57-1): the key check above calls the RegExp method own-fields.ts captured at load.
import { regExpTest } from "../own-fields.js";
import { earlierReleaseEnd, unchangedSinceEarlierRelease } from "../first-start.js";
import { gitMayTrack, linkedFile, type LinkHold } from "../project-data-gate.js";
// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { replaceFileSync } from "../replace-file.js";
import { accessSync, constants } from "node:fs";
import { withFileLock } from "./directory-trust-lock.js";
import { printableLine } from "./terminal-text-sanitizer.js";

/** The key of this machine for what a person approved here; undefined when there is none yet. `make`: it is made then. */
export function approvalKey(env: NodeJS.ProcessEnv, missing?: "make"): Buffer | undefined {
  return missing === "make" ? loadOrCreateApprovalRulesKey(env) : readApprovalRulesKey(env);
}
/** The rule is not saved: the file belongs to another project. The message is one line for the person. */
export class ApprovalRulesOfOtherFolderError extends Error {}
/** The folder that rules are signed for, and the file they are written to. */
interface HomeOfRules { readonly folder: string; readonly file: string }
const ownHomeOfRules = (workspaceRoot: string): HomeOfRules => ({ folder: workspaceRoot, file: approvalRulesPath(workspaceRoot) });
/**
 * The home of `rules`, of the folders that share them: this one, or with a link of the person's own its checkout and the worktrees of that (`linkedFile`).
 * For a store without a rule it is the folder that has the file itself. Shared rules are written where the link leads: writing at a link that is the file
 * itself would put a file of this folder in its place, with rules that are signed for the other one. Undefined when they are signed for none of these.
 */
function homeOfRules(rules: readonly ApprovalRule[], workspaceRoot: string, env: NodeJS.ProcessEnv): HomeOfRules | undefined {
  const own = ownHomeOfRules(workspaceRoot);
  if (rules.length > 0 && verifyApprovalRuleChain(rules, workspaceRoot, env)) return own;
  const linked = linkedFile(own.file, env);
  const shared = linked === undefined || linked.because !== undefined ? [] : linked.sameProject;
  const folder = rules.length === 0 ? shared[0] : shared.find((one) => verifyApprovalRuleChain(rules, one, env));
  if (linked !== undefined && folder !== undefined) return { folder, file: linked.place };
  return rules.length === 0 ? own : undefined;
}
/** The way to answers that last in a folder whose rules file belongs to another one: with rules from before 1.10, a worktree's is in its checkout. */
export function wayToSaveRules(workspaceRoot: string, env: NodeJS.ProcessEnv = process.env): string {
  const linked = linkedFile(approvalRulesPath(workspaceRoot), env);
  const checkout = linked?.because === undefined ? linked?.sameProject[0] : undefined;
  return checkout === undefined ? "replace the link with a folder of its own" : `save the first new one in ${printableLine(checkout)}, which shares its rules with this worktree`;
}
/** An intact store without a rule: no file yet, or one whose last rule was revoked. It does not tell whose it is. */
function holdsNoRule({ chainOk, rules, askedAgain }: ApprovalRulesSnapshot): boolean {
  return chainOk && rules.length === 0 && (askedAgain?.rules.length ?? 0) === 0;
}
/**
 * Where a link leads the rules of this folder, when another folder keeps its rules in that file: they are neither replaced, moved aside nor changed from
 * here. A first rule is not written into the `.omega` of another project either; a worktree may start the file of its checkout. Undefined when the file
 * holds this folder's own rules already, as this version writes them, or those it shares with its checkout.
 */
export function rulesOfOtherFolder(workspaceRoot: string, snapshot: ApprovalRulesSnapshot, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const none = holdsNoRule(snapshot);
  if (!none && snapshot.chainOk && snapshot.askedAgain === undefined) return undefined;
  const linked = linkedFile(approvalRulesPath(workspaceRoot), env);
  if (linked === undefined || !(none ? linked.inAnotherProject : linked.keptByAnother)) return undefined;
  return `${APPROVAL_RULES_STORE_RELATIVE_PATH} is a link to ${printableLine(linked.place)}, outside this project`;
}
