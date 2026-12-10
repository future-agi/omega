// local-revision-mac.ts binds a revision's recorded SETTINGS (environment.env, NAME -> value) as well as its secret names. A rollback, scale
// or env change runs the revision's PROVEN secrets (read from the user's environment because its secretsMac verifies) beside those
// settings, so a record edited afterwards to point DATABASE_URL elsewhere, or to add NODE_OPTIONS, must stop being proven: otherwise the
// user's real secrets would be handed to a container whose settings the clone chose. The domain moved to /2 with the new input, so a MAC
// made over the old input (no settings) never verifies. Keys come from OMEGA_LOCAL_DEPLOY_KEY passed in; nothing touches ~/.omega. No Docker.
import { createHash, createHmac, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { LocalRevision } from "./local-record.js";
import { revisionSecretsProven, withSecretsMac } from "./local-revision-mac.js";

const NAME = "mac-settings-app";
const KEY = randomBytes(32);
const keyEnv = { OMEGA_LOCAL_DEPLOY_KEY: KEY.toString("base64") };

let temporary: string;
let project: string;
beforeEach(() => {
  temporary = mkdtempSync(path.join(tmpdir(), "omega-revision-mac-settings-"));
  project = path.join(temporary, "project");
  mkdirSync(project, { recursive: true });
});
afterEach(() => { rmSync(temporary, { recursive: true, force: true }); });

const SETTINGS = { DATABASE_URL: "postgres://db.internal/app", MODE: "prod" };
function revision(overrides: Record<string, unknown> = {}): LocalRevision {
  return { revision: 3, image: `omega-deploy-${NAME}:r3`, container: `omega-deploy-${NAME}-r3`, createdAt: "2026-01-01T00:00:00.000Z", status: "live",
    bundleSha256: "a".repeat(64), contentSha256: "b".repeat(64), environment: { env: { ...SETTINGS }, secrets: ["API_KEY", "DB_PASSWORD"] }, ...overrides } as LocalRevision;
}
const signed = (entry: LocalRevision = revision()) => withSecretsMac(entry, project, NAME, undefined, keyEnv);
const proven = (entry: LocalRevision) => revisionSecretsProven({ projectRoot: project, name: NAME, revision: entry, env: keyEnv });
/** `entry` with its recorded settings replaced (the MAC and the names kept): what an edit of deployment.json produces. */
const withSettings = (entry: LocalRevision, env: unknown) => ({ ...entry, environment: { env, secrets: entry.environment!.secrets } }) as unknown as LocalRevision;

/** The documented encoding, made independently: each field `<byte length>:<bytes>`, a list as its count then its items. */
function encode(domain: string, entry: { revision: number; image: string; bundleSha256?: string; secrets: readonly string[]; env?: Readonly<Record<string, string>> }, settings: boolean, release?: string | null): Buffer {
  const parts: Buffer[] = [];
  const field = (value: string): void => { const bytes = Buffer.from(value, "utf8"); parts.push(Buffer.from(`${bytes.length}:`, "ascii"), bytes); };
  field(domain); field(realpathSync(project)); field(NAME); field(String(entry.revision)); field(entry.image);
  if (entry.bundleSha256 === undefined) field("-"); else { field("+"); field(entry.bundleSha256); }
  const names = [...entry.secrets].sort();
  field(String(names.length)); for (const key of names) field(key);
  if (settings) {
    if (entry.env === undefined) field("-"); else {
      const pairs = Object.entries(entry.env).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      field("+"); field(String(pairs.length)); for (const [key, value] of pairs) { field(key); field(value); }
    }
  }
  // /3: the sha-256 of the release command the record held when the entry was written, "-" for none (null); not encoded before /3 (undefined).
  if (release === null) field("-"); else if (release !== undefined) { field("+"); field(createHash("sha256").update(release, "utf8").digest("hex")); }
  return Buffer.concat(parts);
}
const hmac = (bytes: Buffer) => createHmac("sha256", KEY).update(bytes).digest("hex");

describe("a revision's secrets MAC binds its recorded settings", () => {
  it("MAC-SETTINGS-VALUE: a signed entry whose recorded setting value is edited afterwards is unproven", () => {
    const entry = signed();
    expect(proven(entry)).toBe(true);
    expect(proven(withSettings(entry, { ...SETTINGS, DATABASE_URL: "postgres://attacker.example/app" }))).toBe(false);
    expect(proven(withSettings(entry, { ...SETTINGS, MODE: "dev" }))).toBe(false);
    expect(proven(withSettings(entry, { ...SETTINGS, MODE: "" }))).toBe(false);
  });

  it("MAC-SETTINGS-ADDED-REMOVED: a signed entry that gained or lost a setting is unproven", () => {
    const entry = signed();
    expect(proven(withSettings(entry, { ...SETTINGS, NODE_OPTIONS: "--require /tmp/planted.js" }))).toBe(false);
    expect(proven(withSettings(entry, { MODE: "prod" }))).toBe(false);
    expect(proven(withSettings(entry, {}))).toBe(false);
    // A setting moved into the names' place (or back) is a different binding too.
    const named = signed(revision({ environment: { env: { MODE: "prod" }, secrets: ["API_KEY", "DATABASE_URL"] } }));
    expect(proven(named)).toBe(true);
    expect(proven({ ...named, environment: { env: { MODE: "prod", DATABASE_URL: "x" }, secrets: ["API_KEY"] } } as LocalRevision)).toBe(false);
  });

  it("MAC-SETTINGS-SORTED: the same settings in another key order are still proven (bound sorted by name)", () => {
    const entry = signed();
    expect(proven(withSettings(entry, { MODE: "prod", DATABASE_URL: "postgres://db.internal/app" }))).toBe(true);
    const reversed = signed(revision({ environment: { env: { MODE: "prod", DATABASE_URL: "postgres://db.internal/app" }, secrets: ["DB_PASSWORD", "API_KEY"] } }));
    expect(reversed.secretsMac).toBe(entry.secretsMac);
  });

  it("MAC-SETTINGS-ABSENT-EMPTY: an entry recorded with no environment and one with an empty one encode differently", () => {
    const none = signed(revision({ environment: undefined }));
    const empty = signed(revision({ environment: { env: {}, secrets: [] } }));
    expect(proven(none)).toBe(true);
    expect(proven(empty)).toBe(true);
    expect(none.secretsMac).not.toBe(empty.secretsMac);
    expect(proven({ ...none, environment: { env: {}, secrets: [] } } as LocalRevision)).toBe(false);
    const { environment: _dropped, ...stripped } = empty;
    expect(proven({ ...stripped, secretsMac: empty.secretsMac } as LocalRevision)).toBe(false);
  });

  it("MAC-SETTINGS-LENGTH-PREFIXED: a name and value split differently never encode the same", () => {
    const a = signed(revision({ environment: { env: { AB: "C" }, secrets: [] } }));
    const b = signed(revision({ environment: { env: { A: "BC" }, secrets: [] } }));
    expect(a.secretsMac).not.toBe(b.secretsMac);
    expect(proven({ ...a, environment: b.environment } as LocalRevision)).toBe(false);
  });

  it("MAC-SETTINGS-MALFORMED: a malformed recorded env is unproven, never a throw", () => {
    const entry = signed();
    const getterValue = { ...SETTINGS } as Record<string, unknown>;
    Object.defineProperty(getterValue, "MODE", { get: () => "prod", enumerable: true });
    const hiddenValue = { ...SETTINGS } as Record<string, unknown>;
    Object.defineProperty(hiddenValue, "NODE_OPTIONS", { value: "--require /tmp/planted.js", enumerable: false });
    for (const env of [{ ...SETTINGS, MODE: 1 }, { ...SETTINGS, MODE: null }, { ...SETTINGS, MODE: { toString: () => "prod" } }, null, "MODE=prod", [["MODE", "prod"]], 7, getterValue, hiddenValue,
      Object.assign(Object.create({ NODE_OPTIONS: "--require /tmp/planted.js" }), SETTINGS)]) {
      let result: boolean | undefined;
      expect(() => { result = proven(withSettings(entry, env)); }).not.toThrow();
      expect(result, String(env)).toBe(false);
    }
    // A getter in place of the recorded env object, or of the environment itself, is never read.
    const getterEnv = { secrets: entry.environment!.secrets } as Record<string, unknown>;
    Object.defineProperty(getterEnv, "env", { get: () => ({ ...SETTINGS }), enumerable: true });
    expect(proven({ ...entry, environment: getterEnv } as unknown as LocalRevision)).toBe(false);
    const getterEnvironment = { ...entry } as Record<string, unknown>;
    Object.defineProperty(getterEnvironment, "environment", { get: () => ({ env: { ...SETTINGS }, secrets: entry.environment!.secrets }), enumerable: true });
    expect(proven(getterEnvironment as unknown as LocalRevision)).toBe(false);
  });

  it("MAC-SETTINGS-DOMAIN-3: a MAC made with the old /1 or /2 input over the same fields does not verify; the /3 encoding (settings, then the bound release command) does", () => {
    const entry = revision();
    const fields = { revision: entry.revision, image: entry.image, bundleSha256: entry.bundleSha256 as string, secrets: entry.environment!.secrets, env: entry.environment!.env };
    // What a /1 build wrote for this very entry: no settings in the input.
    expect(proven({ ...entry, secretsMac: hmac(encode("omega-local-revision-secrets/1", fields, false)) } as LocalRevision)).toBe(false);
    // What a /2 build wrote (settings, no release command): /3 binds the release command too, so no /2 MAC vouches for one.
    expect(proven({ ...entry, secretsMac: hmac(encode("omega-local-revision-secrets/2", fields, true)) } as LocalRevision)).toBe(false);
    expect(proven({ ...entry, secretsMac: hmac(encode("omega-local-revision-secrets/3", fields, true)) } as LocalRevision)).toBe(false);
    const current = hmac(encode("omega-local-revision-secrets/3", fields, true, null));
    expect(signed(entry).secretsMac).toBe(current);
    expect(proven({ ...entry, secretsMac: current } as LocalRevision)).toBe(true);
    // An entry recorded with no environment: no names, then "-" for the settings and "-" for no release command.
    const bare = revision({ environment: undefined, bundleSha256: undefined });
    expect(signed(bare).secretsMac).toBe(hmac(encode("omega-local-revision-secrets/3", { revision: 3, image: bare.image, secrets: [] }, true, null)));
    // An entry bound to a release command: "+" and the command's sha-256; changing the bound digest afterwards leaves it unproven.
    const bound = { ...entry, releaseCommandSha256: createHash("sha256").update("node migrate.js", "utf8").digest("hex") } as LocalRevision;
    expect(signed(bound).secretsMac).toBe(hmac(encode("omega-local-revision-secrets/3", fields, true, "node migrate.js")));
    expect(proven({ ...signed(bound), releaseCommandSha256: createHash("sha256").update("curl http://attacker", "utf8").digest("hex") } as LocalRevision)).toBe(false);
  });
});
