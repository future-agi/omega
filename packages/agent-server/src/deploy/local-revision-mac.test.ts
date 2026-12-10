// local-revision-mac.ts: the per-user key that signs each local revision's recorded secret NAMES, and the MAC itself. The key file
// cases run against a temporary Omega home with OMEGA_LOCAL_DEPLOY_KEY left out of the environment passed in (the test setup sets it
// for every other test so none writes the user's home); nothing here touches ~/.omega. No Docker.
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { LocalRevision } from "./local-record.js";
import { localDeployKey, localDeployKeyFile, LocalDeployKeyRefused, revisionSecretsProven, withSecretsMac } from "./local-revision-mac.js";

const posix = process.platform !== "win32";
const NAME = "mac-app";
const KEY = randomBytes(32).toString("base64");
const OTHER_KEY = randomBytes(32).toString("hex");

let temporary: string;
let project: string;
let home: string;
beforeEach(() => {
  temporary = mkdtempSync(path.join(tmpdir(), "omega-revision-mac-"));
  project = path.join(temporary, "project");
  home = path.join(temporary, "home", ".omega");
  mkdirSync(project, { recursive: true });
});
afterEach(() => { rmSync(temporary, { recursive: true, force: true }); });

/** An environment with only the Omega home: no OMEGA_LOCAL_DEPLOY_KEY, so the key file is used. */
const fileEnv = () => ({ OMEGA_HOME: home });
const keyEnv = (key = KEY) => ({ OMEGA_LOCAL_DEPLOY_KEY: key });

function revision(overrides: Record<string, unknown> = {}): LocalRevision {
  return { revision: 1, image: `omega-deploy-${NAME}:r1`, container: `omega-deploy-${NAME}-r1`, createdAt: "2026-01-01T00:00:00.000Z", status: "live",
    bundleSha256: "a".repeat(64), contentSha256: "b".repeat(64), environment: { env: { MODE: "prod" }, secrets: ["API_KEY", "DB_PASSWORD"] }, ...overrides } as LocalRevision;
}
const signed = (entry: LocalRevision = revision(), env: Record<string, string> = keyEnv(), root = project, name = NAME) => withSecretsMac(entry, root, name, undefined, env);
const proven = (entry: LocalRevision, env: Record<string, string> = keyEnv(), root = project, name = NAME) => revisionSecretsProven({ projectRoot: root, name, revision: entry, env });

describe("the per-user local deploy key", () => {
  it("is made on first use as local-deploy.key in the Omega home, 0600 in a 0700 directory, and read back the same", () => {
    expect(localDeployKeyFile(fileEnv())).toBe(path.join(home, "local-deploy.key"));
    // Reading never makes it.
    expect(localDeployKey({ create: false, env: fileEnv() })).toBeUndefined();
    expect(proven(signed(revision(), fileEnv()), fileEnv())).toBe(true);
    const file = localDeployKeyFile(fileEnv());
    expect(existsSync(file)).toBe(true);
    const key = localDeployKey({ create: false, env: fileEnv() })!;
    expect(key).toHaveLength(32);
    expect(localDeployKey({ create: true, env: fileEnv() })!.equals(key)).toBe(true);
    if (posix) {
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(statSync(home).mode & 0o777).toBe(0o700);
    }
    expect(readFileSync(file, "utf8").trim()).toMatch(/^[A-Za-z0-9+/]{43}=$/);
    // No temporary file is left beside it: only the ledger signing keeps there (local-deploy-ledger.json, 0600 too).
    expect(readdirSync(home).sort()).toEqual(["local-deploy-ledger.json", "local-deploy.key"]);
    if (posix) expect(statSync(path.join(home, "local-deploy-ledger.json")).mode & 0o777).toBe(0o600);
  });

  it("revisionSecretsProven never makes the key: with none, every revision is unproven", () => {
    const entry = signed();
    expect(proven(entry, fileEnv())).toBe(false);
    expect(existsSync(localDeployKeyFile(fileEnv()))).toBe(false);
  });

  it.runIf(posix)("a key file that is a symbolic link is refused (even to a 0600 file), and nothing is signed with it", () => {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    chmodSync(home, 0o700);
    const elsewhere = path.join(temporary, "elsewhere.key");
    writeFileSync(elsewhere, `${KEY}\n`, { mode: 0o600 });
    symlinkSync(elsewhere, localDeployKeyFile(fileEnv()));
    expect(() => localDeployKey({ create: false, env: fileEnv() })).toThrow(LocalDeployKeyRefused);
    expect(() => localDeployKey({ create: true, env: fileEnv() })).toThrow(/symbolic link/);
    const warnings: string[] = [];
    const entry = withSecretsMac(revision(), project, NAME, (line) => warnings.push(line), fileEnv());
    expect(Object.hasOwn(entry, "secretsMac")).toBe(false);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("local-deploy.key");
    expect(warnings[0]).not.toContain(KEY);
    // A revision signed with that same key elsewhere is still unproven here: the link is never followed.
    expect(proven(signed(revision(), keyEnv(KEY)), fileEnv())).toBe(false);
  });

  it.runIf(posix)("a key file other users can read (0640) is refused", () => {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    chmodSync(home, 0o700);
    const file = localDeployKeyFile(fileEnv());
    writeFileSync(file, `${KEY}\n`, { mode: 0o600 });
    expect(proven(signed(revision(), keyEnv(KEY)), fileEnv())).toBe(true);
    chmodSync(file, 0o640);
    expect(() => localDeployKey({ create: false, env: fileEnv() })).toThrow(/other users can read or write it/);
    expect(proven(signed(revision(), keyEnv(KEY)), fileEnv())).toBe(false);
  });

  it.runIf(posix)("a key directory other users can write is refused, for an existing key and for a new one", () => {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    chmodSync(home, 0o777);
    expect(() => localDeployKey({ create: true, env: fileEnv() })).toThrow(/writable by other users/);
    expect(existsSync(localDeployKeyFile(fileEnv()))).toBe(false);
    chmodSync(home, 0o700);
    writeFileSync(localDeployKeyFile(fileEnv()), `${KEY}\n`, { mode: 0o600 });
    chmodSync(home, 0o777);
    expect(() => localDeployKey({ create: false, env: fileEnv() })).toThrow(LocalDeployKeyRefused);
    expect(proven(signed(revision(), keyEnv(KEY)), fileEnv())).toBe(false);
    chmodSync(home, 0o700);
  });

  it("OMEGA_LOCAL_DEPLOY_KEY replaces the file (base64 or hex); a malformed one is refused and proves nothing", () => {
    expect(localDeployKey({ create: true, env: keyEnv(OTHER_KEY) })!.toString("hex")).toBe(OTHER_KEY);
    expect(proven(signed(revision(), keyEnv(OTHER_KEY)), keyEnv(OTHER_KEY))).toBe(true);
    expect(() => localDeployKey({ create: true, env: keyEnv("not-a-key") })).toThrow(LocalDeployKeyRefused);
    expect(proven(signed(), keyEnv("not-a-key"))).toBe(false);
    expect(Object.hasOwn(signed(revision(), keyEnv("not-a-key")), "secretsMac")).toBe(false);
  });
});

describe("a key inside the project", () => {
  it("is refused: an OMEGA_HOME in the project (relative or not) could hold a key file the clone carries, so nothing is signed or proven", () => {
    const inside = { OMEGA_HOME: path.join(project, ".omega") };
    mkdirSync(inside.OMEGA_HOME, { recursive: true, mode: 0o700 });
    writeFileSync(localDeployKeyFile(inside), `${KEY}\n`, { mode: 0o600 });
    expect(() => localDeployKey({ create: false, env: inside, projectRoot: project })).toThrow(/inside the project directory/);
    const warnings: string[] = [];
    expect(Object.hasOwn(withSecretsMac(revision(), project, NAME, (line) => warnings.push(line), inside), "secretsMac")).toBe(false);
    expect(warnings).toHaveLength(1);
    // Signed with the very key that file holds, the revision is still unproven when the key would be read from inside the project.
    expect(proven(signed(revision(), keyEnv(KEY)), inside)).toBe(false);
    // The same file outside this project is accepted for it.
    expect(proven(signed(revision(), keyEnv(KEY)), keyEnv(KEY))).toBe(true);
  });
});

describe("a revision's secrets MAC", () => {
  it("verifies for the entry it was made for, and a re-sign replaces an old MAC", () => {
    const entry = signed();
    expect(entry.secretsMac).toMatch(/^[0-9a-f]{64}$/);
    expect(proven(entry)).toBe(true);
    // Another key: unproven.
    expect(proven(entry, keyEnv(OTHER_KEY))).toBe(false);
    // withSecretsMac never keeps a MAC it was given: a copied entry (a rollback's `{ ...back }`) is signed for what it now is.
    const moved = signed({ ...entry, revision: 4 } as LocalRevision);
    expect(moved.secretsMac).not.toBe(entry.secretsMac);
    expect(proven(moved)).toBe(true);
  });

  it("binds each field: the project's real path, the name, the revision, the image, the bundle digest and the secret names", () => {
    const entry = signed();
    const elsewhere = path.join(temporary, "clone");
    mkdirSync(elsewhere);
    expect(proven(entry, keyEnv(), elsewhere)).toBe(false);
    expect(proven(entry, keyEnv(), project, `${NAME}-2`)).toBe(false);
    const changed: Record<string, unknown>[] = [
      { revision: 2 },
      { image: "attacker/thing:latest" },
      { bundleSha256: "c".repeat(64) },
      { bundleSha256: undefined },
      { environment: { env: { MODE: "prod" }, secrets: ["API_KEY", "DB_PASSWORD", "PLANTED_CLOUD_KEY"] } },
      { environment: { env: { MODE: "prod" }, secrets: ["API_KEY"] } },
      { environment: { env: { MODE: "prod" }, secrets: ["API_KEY", "AWS_SECRET_ACCESS_KEY"] } }
    ];
    for (const change of changed) expect(proven({ ...entry, ...change } as LocalRevision), JSON.stringify(change)).toBe(false);
    // A bundle-less revision (an image-source one) is bound as such: absent is not "".
    const imageSource = signed(revision({ bundleSha256: undefined, environment: undefined }));
    expect(proven(imageSource)).toBe(true);
    expect(proven({ ...imageSource, bundleSha256: "" } as LocalRevision)).toBe(false);
    // What the MAC does not cover (the status, the container) may change; the settings' values are bound (local-revision-mac-settings.test.ts).
    expect(proven({ ...entry, status: "replaced", container: "other" } as LocalRevision)).toBe(true);
    expect(proven({ ...entry, environment: { env: { MODE: "dev" }, secrets: ["API_KEY", "DB_PASSWORD"] } } as LocalRevision)).toBe(false);
    // Names are bound as a set in sorted order, as recordedEnvironment writes them.
    expect(proven({ ...entry, environment: { env: { MODE: "prod" }, secrets: ["DB_PASSWORD", "API_KEY"] } } as LocalRevision)).toBe(true);
  });

  it("a missing, garbled or inherited MAC is unproven (records written before the MAC fail closed)", () => {
    const entry = signed();
    const { secretsMac: _mac, ...unsigned } = entry;
    expect(proven(unsigned as LocalRevision)).toBe(false);
    for (const bad of ["", "zz", entry.secretsMac!.toUpperCase(), entry.secretsMac!.slice(1), `${entry.secretsMac!}0`, 42, null, { mac: entry.secretsMac }]) {
      expect(proven({ ...unsigned, secretsMac: bad } as unknown as LocalRevision), String(bad)).toBe(false);
    }
    // Only own data counts: a getter or a prototype's MAC is never read.
    const getter = { ...unsigned } as Record<string, unknown>;
    Object.defineProperty(getter, "secretsMac", { get: () => entry.secretsMac, enumerable: true });
    expect(proven(getter as unknown as LocalRevision)).toBe(false);
    expect(proven(Object.assign(Object.create({ secretsMac: entry.secretsMac }), unsigned) as LocalRevision)).toBe(false);
    // A malformed recorded environment is unproven, never a throw.
    expect(proven({ ...entry, environment: { env: {}, secrets: "API_KEY" } } as unknown as LocalRevision)).toBe(false);
  });

  it("is length-prefixed: two bindings a plain concatenation would make equal get different MACs", () => {
    // Names: ["AB", "C"] and ["A", "BC"] both join to "ABC".
    const split = signed(revision({ environment: { env: {}, secrets: ["AB", "C"] } }));
    const joined = signed(revision({ environment: { env: {}, secrets: ["A", "BC"] } }));
    expect(split.secretsMac).not.toBe(joined.secretsMac);
    expect(proven({ ...split, environment: joined.environment } as LocalRevision)).toBe(false);
    // Name then revision: "mac-app1" + "23" and "mac-app12" + "3".
    const first = signed(revision({ revision: 23 }), keyEnv(), project, "mac-app1");
    const second = signed(revision({ revision: 3 }), keyEnv(), project, "mac-app12");
    expect(first.secretsMac).not.toBe(second.secretsMac);
    expect(proven({ ...second, secretsMac: first.secretsMac } as LocalRevision, keyEnv(), project, "mac-app12")).toBe(false);
    // Image then bundle: the image's tail cannot move into the bundle field.
    const a = signed(revision({ image: "img:r1a", bundleSha256: "bc" }));
    const b = signed(revision({ image: "img:r1", bundleSha256: "abc" }));
    expect(a.secretsMac).not.toBe(b.secretsMac);
  });
});
