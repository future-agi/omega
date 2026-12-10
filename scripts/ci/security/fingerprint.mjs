// A finding's fingerprint, the identity a baseline entry names: the sha256, as 64 lowercase hex, of the
// finding's identity string. adapters.mjs builds the string per scanner (gitleaks: rule, file and the
// sha256 of the secret; Semgrep: rule, file and the sha256 of the matched source; OSV: package and
// advisory id; actionlint and zizmor: rule, file and position) and keeps only its digest. Until the
// baseline held digests, the string itself was the value: its rule id and path (generic-api-key, a path
// naming a key, a token or a secret) before a digest made gitleaks read baseline.json as a credential,
// and the rule and the file already have their own fields in an entry.
import { createHash } from "node:crypto";

/** A fingerprint: a bare sha256 digest, lowercase hex. */
export const FINGERPRINT = /^[0-9a-f]{64}$/;

/** The fingerprint of an identity string. Pure. */
export const fingerprintOf = (identity) => createHash("sha256").update(identity).digest("hex");

/** Whether `value` is a fingerprint. Pure. */
export const isFingerprint = (value) => typeof value === "string" && FINGERPRINT.test(value);

const tail = (value, prefix, rest) => typeof value === "string" && value.startsWith(prefix) && rest.test(value.slice(prefix.length));
const named = (...values) => values.every((value) => typeof value === "string" && value.length > 0);

/**
 * How an entry's identity string looked when it was the value, per tool: what baseline-migrate.mjs
 * digests. gitleaks and Semgrep: `<rule>:<file>:<sha256>`, with the entry's own rule and file; OSV:
 * `<package>:<advisory id>`, with the entry's own package. Each returns whether `value` has that form.
 */
export const IDENTITY_FORMS = {
  gitleaks: (entry, value) => named(entry.rule, entry.file) && tail(value, `${entry.rule}:${entry.file}:`, FINGERPRINT),
  semgrep: (entry, value) => named(entry.rule, entry.file) && tail(value, `${entry.rule}:${entry.file}:`, FINGERPRINT),
  "osv-scanner": (entry, value) => named(entry.package) && tail(value, `${entry.package}:`, /^[^\s:]+$/),
  actionlint: (entry, value) => typeof value === "string" && /^[^:]+:.+:\d+:\d+$/.test(value),
  zizmor: (entry, value) => typeof value === "string" && /^[^:]+:.*:\d+$/.test(value),
};
