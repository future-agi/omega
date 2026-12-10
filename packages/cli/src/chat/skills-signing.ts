import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  createHmacSkillSigner,
  createHmacSkillVerifier,
  createSecretPatternSkillScan,
  defineSkillArtifact,
  permissionManifestFromSkill,
  verifyOmegaSkillArtifact,
  type OmegaSkillArtifact,
  type OmegaSkillPermissionManifest,
  type OmegaSkillVerification,
  type SkillManifest
} from "@omega/core";
import { connectHomeDir } from "../connect/store.js";

/**
 * W3-04 skills — the TRUST boundary (one concern): sign / verify skill artifacts and resolve the HMAC
 * keys. Reuses `@omega/core`'s `skill-signing.ts` primitives (no new crypto). The signing secret is the
 * shared team key from `OMEGA_SKILL_SIGNING_KEY` when set (so a team's skills verify on every member's
 * machine), else a machine-local 0600 key at `<omega home>/skill-signing.key` generated on first sign.
 *
 * Also home to the low-level atomic-write / key-file primitives shared with the registry's journal
 * chain, kept here so the dependency runs one way (`skills-registry` → `skills-signing`, never back).
 */

const KEY_HEX_PATTERN = /^[0-9a-f]{64}$/i;

/** Machine-local signing-key path (0600, under the Omega home). Overridden by the env key when set. */
export function skillSigningKeyPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(connectHomeDir(env), "skill-signing.key");
}

/** Read a key file; returns the trimmed secret when present (hex or any non-empty content), else undefined. */
export function readKeyFile(file: string): string | undefined {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8").trim();
  } catch {
    return undefined;
  }
  return regExpTest(KEY_HEX_PATTERN, raw) || raw.length > 0 ? raw : undefined;
}

/** Read the key at `file`, generating a fresh 0600 hex secret (0700 dir) on first use. */
export function loadOrCreateHexKey(file: string): string {
  const existing = readKeyFile(file);
  if (existing !== undefined) {
    return existing;
  }
  const key = randomBytes(32).toString("hex");
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileAtomic(file, `${key}\n`);
  return key;
}

/** 0600 tmp-file + rename so a crash mid-write can never leave a truncated store/key behind. */
export function writeFileAtomic(file: string, content: string): void {
  const tmp = `${file}.tmp-${process.pid.toString(36)}`;
  writeFileSync(tmp, content, { mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    // best-effort — the write itself succeeded
  }
  renameSync(tmp, file);
}

/**
 * The HMAC signing secret: the shared team key from `OMEGA_SKILL_SIGNING_KEY` when set, else the
 * machine-local 0600 key. With `create`, a missing machine-local key is generated; without it,
 * resolution is read-only (a machine that has never signed has no key ⇒ any provenance is
 * unverifiable ⇒ the skill is inert).
 */
function resolveSigningKey(env: NodeJS.ProcessEnv, create: boolean): string | undefined {
  const envKey = env.OMEGA_SKILL_SIGNING_KEY?.trim();
  if (envKey !== undefined && envKey.length > 0) {
    return envKey;
  }
  const file = skillSigningKeyPath(env);
  if (create) {
    return loadOrCreateHexKey(file);
  }
  return readKeyFile(file);
}

/**
 * The forge → verify → sign step: run the secret-pattern install scan (verify), then HMAC-sign the
 * skill + its permission manifest into a shareable artifact. Blocked (never signed) when the scan
 * flags the body. A missing permission manifest is derived least-authority from the skill's tools.
 */
export function admitAndSignSkill(
  skill: SkillManifest,
  permissions: OmegaSkillPermissionManifest | undefined,
  env: NodeJS.ProcessEnv = process.env
): { readonly ok: true; readonly artifact: OmegaSkillArtifact } | { readonly ok: false; readonly blockedReason: string } {
  const manifest = permissions ?? permissionManifestFromSkill(skill);
  const draft = defineSkillArtifact(skill, manifest);
  const scan = createSecretPatternSkillScan()(draft);
  if (!scan.ok) {
    return { ok: false, blockedReason: scan.reason ?? "install scan failed" };
  }
  const key = resolveSigningKey(env, true);
  if (key === undefined) {
    return { ok: false, blockedReason: "no signing key available (set OMEGA_SKILL_SIGNING_KEY or allow a machine key)" };
  }
  const provenance = createHmacSkillSigner({ key }).sign(skill, manifest);
  return { ok: true, artifact: defineSkillArtifact(skill, manifest, provenance) };
}

/**
 * Full fail-closed verification: requires a signature, cryptographically checks it against this
 * machine's resolvable key, and runs the install scan. A signed artifact this machine has NO key to
 * check is inert (never falls back to the presence-only path) — a shared skill stays inert until its
 * signing key is present.
 */
export function verifySkillArtifact(artifact: OmegaSkillArtifact, env: NodeJS.ProcessEnv = process.env): OmegaSkillVerification {
  const key = resolveSigningKey(env, false);
  if (artifact.provenance !== undefined && key === undefined) {
    return { ok: false, blockedReason: "no signing key on this machine to verify the signature (set OMEGA_SKILL_SIGNING_KEY)" };
  }
  const verifySignature = key !== undefined ? createHmacSkillVerifier({ key }) : undefined;
  return verifyOmegaSkillArtifact(artifact, {
    requireSignature: true,
    scan: createSecretPatternSkillScan(),
    ...(verifySignature !== undefined ? { verifySignature } : {})
  });
}
// P-POLL B2 close-out (R57-1): the key check above calls the RegExp method own-fields.ts captured at load.
import { regExpTest } from "../own-fields.js";
