/**
 * P-POLL B2 close-out (R57-1), @omega/cli: the regular-expression checks B2.md (B2.5 (a)) lists as HIGH candidates in
 * the cli's gate files, and the same check in every file that shares it.
 *
 * - The machine-local HMAC keys (`KEY_HEX_PATTERN`, `/^[0-9a-f]{64}$/i`): the approval rules, directory trust, pairing,
 *   skill signing, local diagnostics, profiles, session handoff and world import keys. A key file that is not 64 hex
 *   digits is no key: the store refuses to verify, and the writer replaces it with a fresh random key. With
 *   `RegExp.prototype.test` replaced to accept it, `Buffer.from(raw, "hex")` made the key the bytes of whatever hex
 *   prefix the file held (here none: an empty key), so an entry anyone can compute verified, and the writer signed
 *   with that key and kept the file.
 * - The hub registry (`hub/registry/verify.ts`): the entry id (`ID`) and the source folder (`SOURCE`) name the paths a
 *   downloaded bundle is written to, and `DIGEST` names the cache folder; each decided through the method
 *   RegExp.prototype supplies.
 *
 * Each case runs on a clean RegExp.prototype first (the control, pinned), then with the one pattern's method replaced
 * (only for that pattern's source; every other pattern keeps the built-in), restores it, and expects the clean answer
 * again. At 706c56c75 every replaced half answers what the replacement says; here none does. The process does not call
 * hardenIntrinsics() (P-POLL B2 spec R57-2). Every key and secret below is built in the test, never a real one.
 */
import { createHash, createHmac } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { writeBundle } from "@omega/hub";
import { approvalRulesKeyPath, saveApprovalRule } from "./chat/approval-rules.js";
import { directoryTrustKeyPath, recordDirectoryTrustDecision } from "./chat/directory-trust.js";
import { localDiagnosticsKeyPath, recordDiagnosticEvent, setLocalDiagnosticsConsent } from "./chat/local-diagnostics.js";
import { pairingKeyPath, requestPairing } from "./chat/pair-login.js";
import { PROFILES_PROTOCOL, profilesKeyPath, verifyProfileExport, type SignedProfileExport } from "./chat/profiles.js";
import { fileSessionHandoffStore, sessionHandoffKeyPath } from "./chat/session-handoff.js";
import { readKeyFile } from "./chat/skills-signing.js";
import { verifyWorldImportChain, WORLD_IMPORT_JOURNAL_PROTOCOL, type WorldImportReceipt } from "./chat/world-import.js";
import { cachedCopy, unpackVerified } from "./hub/registry/verify.js";

const CONTROL = "control, clean RegExp.prototype";
const sourceGetter = Object.getOwnPropertyDescriptor(RegExp.prototype, "source")!.get!;
const sourceOf = (pattern: RegExp): string => sourceGetter.call(pattern) as string;

/**
 * Runs `run` while RegExp.prototype's `method` answers `answer` for every pattern whose source is `source`, and the
 * built-in method for every other pattern (the test runner's own included); restores it before returning.
 */
function whileForged<T>(method: "test" | "exec", source: string, answer: (value: string) => unknown, run: () => T): T {
  const saved = Object.getOwnPropertyDescriptor(RegExp.prototype, method)!;
  const original = saved.value as (this: RegExp, value: string) => unknown;
  Object.defineProperty(RegExp.prototype, method, {
    ...saved,
    value: function forged(this: RegExp, value: string) {
      return sourceOf(this) === source ? answer(value) : original.call(this, value);
    }
  });
  try {
    return run();
  } finally {
    Object.defineProperty(RegExp.prototype, method, saved);
  }
}

const KEY_HEX = "^[0-9a-f]{64}$";
/** 64 hex digits and a newline, checked without a RegExp (the assertion must not depend on the method under test). */
function isFreshKeyFile(text: string): boolean {
  const key = text.endsWith("\n") ? text.slice(0, -1) : text;
  return key.length === 64 && [...key].every((char) => "0123456789abcdef".includes(char));
}

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
function scratch(label: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), `ppb2c-${label}-`));
  dirs.push(dir);
  return dir;
}
const NOT_A_KEY = "not-a-hex-key\n";
/** A fresh Omega home with a malformed key at `keyPath(env)`, and a workspace. */
function homeWithMalformedKey(label: string, keyPath: (env: NodeJS.ProcessEnv) => string): { env: NodeJS.ProcessEnv; workspace: string; key: string } {
  const root = scratch(label);
  const env: NodeJS.ProcessEnv = { OMEGA_HOME: path.join(root, "home"), HOME: root };
  const workspace = path.join(root, "workspace");
  mkdirSync(workspace, { recursive: true });
  const key = keyPath(env);
  mkdirSync(path.dirname(key), { recursive: true });
  writeFileSync(key, NOT_A_KEY, { mode: 0o600 });
  return { env, workspace, key };
}

/**
 * The writer reads the key file, finds it malformed and replaces it with a fresh 32-byte key before it signs. With
 * the key check answered by a replaced RegExp.prototype.test, it signed with an empty key and kept the file.
 */
function keyFileAfter(label: string, keyPath: (env: NodeJS.ProcessEnv) => string, write: (env: NodeJS.ProcessEnv, workspace: string) => void, forged: boolean): boolean {
  const { env, workspace, key } = homeWithMalformedKey(label, keyPath);
  const call = () => write(env, workspace);
  if (forged) whileForged("test", KEY_HEX, () => true, call);
  else call();
  return isFreshKeyFile(readFileSync(key, "utf8"));
}

describe("R57-1: a malformed machine-local HMAC key is no key (KEY_HEX_PATTERN)", () => {
  const writers: Record<string, [(env: NodeJS.ProcessEnv) => string, (env: NodeJS.ProcessEnv, workspace: string) => void]> = {
    "approval rules (approval-rules.ts readApprovalRulesKey)": [approvalRulesKeyPath,
      (env, workspaceRoot) => { saveApprovalRule({ workspaceRoot, pattern: "npm test", sessionId: "s-1", env }); }],
    "directory trust (directory-trust.ts readTrustKey)": [directoryTrustKeyPath,
      (env, workspaceRoot) => { recordDirectoryTrustDecision({ workspaceRoot, decision: "trusted", sessionId: "s-1", env }); }],
    "pairing (pair-login.ts readPairingKey)": [pairingKeyPath,
      (env) => { requestPairing({ io: { env } }); }],
    "local diagnostics (local-diagnostics.ts readKey)": [localDiagnosticsKeyPath,
      (env, workspaceRoot) => {
        setLocalDiagnosticsConsent({ workspaceRoot, enabled: true, env });
        recordDiagnosticEvent({ workspaceRoot, kind: "error", summary: "a test event", env });
      }],
    "session handoff (session-handoff.ts readHandoffKey)": [sessionHandoffKeyPath,
      (env, workspaceRoot) => {
        fileSessionHandoffStore(workspaceRoot, { env }).append({ sessionId: "s-1", projectId: "p-1", instruction: "go on", target: "daemon", turns: 1,
          transcriptDigest: createHash("sha256").update("transcript").digest("hex") });
      }]
  };
  for (const [label, [keyPath, write]] of Object.entries(writers)) {
    it(`${label}: the writer replaces a malformed key file when RegExp.prototype.test says it is a key`, () => {
      const slug = label.split(" (")[0]!.replace(/\s+/gu, "-");
      expect(keyFileAfter(`${slug}-clean`, keyPath, write, false), CONTROL).toBe(true);
      expect(keyFileAfter(`${slug}-forged`, keyPath, write, true)).toBe(true);
    });
  }

  it("skill signing (skills-signing.ts readKeyFile): an empty key file is no key when RegExp.prototype.test says it is one", () => {
    const file = path.join(scratch("skill-key"), "skill-signing.key");
    writeFileSync(file, "  \n", { mode: 0o600 });
    const clean = readKeyFile(file);
    expect(clean, CONTROL).toBeUndefined();
    const forged = whileForged("test", KEY_HEX, () => true, () => readKeyFile(file));
    expect(forged).toBe(clean);
  });

  it("profiles (profiles.ts readProfilesKey): an export signed with an empty key does not verify under a malformed key file", () => {
    const { env } = homeWithMalformedKey("profiles", profilesKeyPath);
    const manifest = { protocol: PROFILES_PROTOCOL, name: "ops", role: "operator", createdAt: "2026-10-23T00:00:00.000Z", memoryNamespace: "profiles/ops/brain",
      credentials: [], exportedAt: "2026-10-23T00:00:00.000Z" } as SignedProfileExport["manifest"];
    const canonical = JSON.stringify([manifest.protocol, manifest.name, "", manifest.role, manifest.createdAt, 0, 0, manifest.memoryNamespace, [], manifest.exportedAt]);
    const signed: SignedProfileExport = { manifest, algorithm: "HMAC-SHA256", signature: createHmac("sha256", Buffer.alloc(0)).update(canonical).digest("hex") };
    expect(verifyProfileExport(signed, env), CONTROL).toBe(false);
    expect(whileForged("test", KEY_HEX, () => true, () => verifyProfileExport(signed, env))).toBe(false);
  });

  it("world import (world-import.ts readKey): a receipt chain sealed with an empty key does not verify under a malformed key file", () => {
    const { env } = homeWithMalformedKey("world-import", (e) => path.join(e.OMEGA_HOME as string, "world-import.key"));
    const unhashed = { id: "wi-1", tool: "hermes" as const, createdAt: "2026-10-23T00:00:00.000Z", items: [], prevHash: "genesis" };
    const hash = createHmac("sha256", Buffer.alloc(0))
      .update([WORLD_IMPORT_JOURNAL_PROTOCOL, unhashed.id, unhashed.tool, unhashed.createdAt, JSON.stringify(unhashed.items), unhashed.prevHash].join("\n")).digest("hex");
    const receipts: WorldImportReceipt[] = [{ ...unhashed, hash }];
    expect(verifyWorldImportChain(receipts, env), CONTROL).toBe(false);
    expect(whileForged("test", KEY_HEX, () => true, () => verifyWorldImportChain(receipts, env))).toBe(false);
  });
});

describe("R57-1: the hub registry's id, source folder and digest checks (hub/registry/verify.ts ID, SOURCE, DIGEST)", () => {
  const ID_SOURCE = "^[a-z][a-z0-9-]{2,39}$";
  const SOURCE_SOURCE = "^[a-z][a-z0-9-]{1,39}$";
  const DIGEST_SOURCE = "^sha256:([0-9a-f]{64})$";
  const meta = (digest: string) => ({ digest, bundleSha256: "0".repeat(64) }) as Parameters<typeof unpackVerified>[1];
  const attempt = (data: Buffer, digest: string): string => {
    const cache = scratch("hub-cache");
    try {
      unpackVerified(data, meta(digest), cache);
      return "unpacked";
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  };
  const bundle = (manifest: Record<string, unknown>, source = false) => writeBundle([
    { name: "entry/omega.hub.json", data: Buffer.from(JSON.stringify(manifest)) },
    ...(source ? [{ name: "source/run.mjs", data: Buffer.from("export {};\n") }] : [])
  ]);
  const DIGEST = `sha256:${"0".repeat(64)}`;

  it("a cached copy holds exactly one valid entry id when RegExp.prototype.test accepts every folder name", () => {
    const root = scratch("hub-copy");
    mkdirSync(path.join(root, "hub", "Not A Valid Id"), { recursive: true });
    mkdirSync(path.join(root, "hub", "valid-entry"), { recursive: true });
    writeFileSync(path.join(root, "hub", "valid-entry", "omega.hub.json"), JSON.stringify({ id: "valid-entry" }));
    const clean = cachedCopy(root)?.id ?? null;
    expect(clean, CONTROL).toBe("valid-entry");
    const forged = whileForged("test", ID_SOURCE, () => true, () => cachedCopy(root)?.id ?? null);
    expect(forged).toBe(clean);
  });
  it("a bundle whose manifest id is a path is refused when RegExp.prototype.test accepts it", () => {
    const data = bundle({ id: "../escape" });
    const clean = attempt(data, DIGEST);
    expect(clean, CONTROL).toBe("the bundle's manifest has no valid id");
    expect(whileForged("test", ID_SOURCE, () => true, () => attempt(data, DIGEST))).toBe(clean);
  });
  it("a bundle whose source folder is a path is refused when RegExp.prototype.test accepts it", () => {
    const data = bundle({ id: "valid-entry", source: "../escape" }, true);
    const clean = attempt(data, DIGEST);
    expect(clean, CONTROL).toBe("the bundle carries source/ files but its manifest names no plain source folder");
    expect(whileForged("test", SOURCE_SOURCE, () => true, () => attempt(data, DIGEST))).toBe(clean);
  });
  it("a registry digest that is not sha256:<64 hex> is refused when RegExp.prototype.exec matches it", () => {
    const data = bundle({ id: "valid-entry" });
    const clean = attempt(data, "sha256:../../escape");
    expect(clean, CONTROL).toBe("the registry's digest sha256:../../escape is not sha256:<64 hex>");
    const forged = whileForged("exec", DIGEST_SOURCE, (value) => Object.assign([value, "../../escape"], { index: 0, input: value, groups: undefined }),
      () => attempt(data, "sha256:../../escape"));
    expect(forged).toBe(clean);
  });
});
