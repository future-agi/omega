import { chmodSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import {
  REDACTION_RULE_NAMES,
  summarizeDiagnostics,
  type DiagnosticEntry,
  type DiagnosticEventKind,
  type LocalDiagnosticsSnapshot
} from "./local-diagnostics.js";
import { withholdRedactedText } from "./withhold-redacted.js";

/**
 * W3-16 — the redacted, LOCAL-ONLY feedback pack that `/feedback export` produces. One concern:
 * assemble the session feedback + the local diagnostics ledger into a self-contained, user-inspectable
 * bundle (the proof-pack export pattern: a protocol tag + content + a `sha256` integrity hash) with
 * EVERY free-text field passed through {@link withholdRedactedText}. Nothing here is ever uploaded — the
 * caller writes the file under `.omega/` for the operator to inspect and share by hand.
 */

/** Protocol id stamped on an exported feedback pack. */
export const LOCAL_FEEDBACK_PACK_PROTOCOL = "omega-local-feedback-pack/v1";

/** One feedback note as carried into the export (text is redacted before it lands here). */
export interface FeedbackPackNote {
  readonly id: string;
  readonly text: string;
  readonly createdAt: string;
}

export interface BuildFeedbackPackInput {
  readonly workspaceRoot: string;
  readonly feedbackItems: readonly FeedbackPackNote[];
  readonly diagnostics: LocalDiagnosticsSnapshot;
  readonly now: Date;
  readonly session?: { readonly id?: string; readonly model?: string; readonly provider?: string };
  readonly appVersion?: string;
}

/** The self-contained, redacted, local-only feedback pack. */
export interface FeedbackPack {
  readonly protocol: typeof LOCAL_FEEDBACK_PACK_PROTOCOL;
  readonly generatedAt: string;
  readonly appVersion?: string;
  readonly posture: { readonly phoneHome: false; readonly storedLocally: true; readonly uploaded: false };
  readonly session?: { readonly id?: string; readonly model?: string; readonly provider?: string };
  readonly feedback: readonly FeedbackPackNote[];
  readonly diagnostics: {
    readonly enabled: boolean;
    readonly chainOk: boolean;
    readonly count: number;
    readonly byKind: Record<DiagnosticEventKind, number>;
    readonly entries: readonly Omit<DiagnosticEntry, "hash" | "prevHash">[];
  };
  readonly redaction: { readonly applied: true; readonly rules: readonly string[]; readonly redactedFields: number };
  readonly integrity: { readonly algorithm: "sha256"; readonly hash: string };
}

/**
 * Build a redacted feedback pack from the session feedback + the local ledger. Every free-text field
 * is passed through {@link withholdRedactedText} (belt-and-suspenders even for the already-redacted
 * ledger), the count of fields actually changed is reported, and a `sha256` integrity hash is computed
 * over the canonical content so the file self-attests. Pure — the caller decides where to write it.
 */
export function buildFeedbackPack(input: BuildFeedbackPackInput): FeedbackPack {
  let redactedFields = 0;
  const redact = (value: string): string => {
    const out = withholdRedactedText(value);
    if (out !== value) {
      redactedFields += 1;
    }
    return out;
  };
  const feedback = input.feedbackItems.map((item) => ({ id: item.id, text: redact(item.text), createdAt: item.createdAt }));
  const entries = input.diagnostics.entries.map((entry) => ({
    id: entry.id,
    kind: entry.kind,
    summary: redact(entry.summary),
    ...(entry.detail !== undefined ? { detail: redact(entry.detail) } : {}),
    ...(entry.latencyMs !== undefined ? { latencyMs: entry.latencyMs } : {}),
    createdAt: entry.createdAt,
    ...(entry.sessionId !== undefined ? { sessionId: entry.sessionId } : {})
  }));
  const session = input.session !== undefined ? redactSession(input.session, redact) : undefined;
  const body = {
    protocol: LOCAL_FEEDBACK_PACK_PROTOCOL as typeof LOCAL_FEEDBACK_PACK_PROTOCOL,
    generatedAt: input.now.toISOString(),
    ...(input.appVersion !== undefined ? { appVersion: input.appVersion } : {}),
    posture: { phoneHome: false as const, storedLocally: true as const, uploaded: false as const },
    ...(session !== undefined ? { session } : {}),
    feedback,
    diagnostics: {
      enabled: input.diagnostics.enabled,
      chainOk: input.diagnostics.chainOk,
      count: entries.length,
      byKind: summarizeDiagnostics(input.diagnostics.entries),
      entries
    },
    redaction: { applied: true as const, rules: REDACTION_RULE_NAMES, redactedFields }
  };
  return { ...body, integrity: { algorithm: "sha256", hash: canonicalSha256(body) } };
}

function redactSession(
  session: { readonly id?: string; readonly model?: string; readonly provider?: string },
  redact: (value: string) => string
): { readonly id?: string; readonly model?: string; readonly provider?: string } {
  return {
    ...(session.id !== undefined ? { id: redact(session.id) } : {}),
    ...(session.model !== undefined ? { model: redact(session.model) } : {}),
    ...(session.provider !== undefined ? { provider: redact(session.provider) } : {})
  };
}

/** Workspace-relative path of a freshly-written feedback pack (timestamped, never overwrites). */
export function feedbackPackRelativePath(at: Date): string {
  const stamp = at.toISOString().replace(/[:.]/g, "-");
  return path.join(".omega", `feedback-pack-${stamp}.json`);
}

export interface WrittenFeedbackPack {
  readonly pack: FeedbackPack;
  readonly relativePath: string;
  readonly absolutePath: string;
}

/** Build + atomically write the pack to `<workspace>/.omega/feedback-pack-<ts>.json` (0600). */
export function writeFeedbackPack(input: BuildFeedbackPackInput): WrittenFeedbackPack {
  const pack = buildFeedbackPack(input);
  const relativePath = feedbackPackRelativePath(input.now);
  const absolutePath = path.join(input.workspaceRoot, relativePath);
  mkdirSync(path.dirname(absolutePath), { recursive: true });
  writeFileAtomic(absolutePath, `${JSON.stringify(pack, null, 2)}\n`);
  return { pack, relativePath, absolutePath };
}

/** sha256 over a key-order-independent canonical JSON encoding (the house hashing discipline). */
function canonicalSha256(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
}

/** 0600 tmp-file + rename so a crash mid-write can never leave a truncated pack behind. */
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
