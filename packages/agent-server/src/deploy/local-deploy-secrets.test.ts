import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearLocalDeploySecrets, localDeploySecretsPath, readLocalDeploySecrets, writeLocalDeploySecrets } from "./local-deploy-secrets.js";

let base: string, projectRoot: string, home: string;
const scope = () => ({ projectRoot, prefix: "private", name: "demo" });

beforeEach(() => {
  base = mkdtempSync(path.join(tmpdir(), "omega-deploy-secrets-"));
  home = path.join(base, "user home");
  projectRoot = path.join(base, "project");
  mkdirSync(projectRoot);
  vi.stubEnv("HOME", home);
  vi.stubEnv("OMEGA_HOME", path.join(home, ".omega"));
});

afterEach(() => { vi.unstubAllEnvs(); rmSync(base, { recursive: true, force: true }); });

describe("local deployment secret store", () => {
  it("keys the absolute path by canonical project, prefix and deployment name", () => {
    const id = createHash("sha256").update([realpathSync(projectRoot), "private", "demo"].join("\0")).digest("hex").slice(0, 32);
    const expected = path.join(home, ".omega", "local-deploy-secrets", `${id}.json`);
    expect(localDeploySecretsPath(scope())).toBe(expected);
    const alias = path.join(base, "alias");
    symlinkSync(projectRoot, alias, "dir");
    expect(localDeploySecretsPath({ ...scope(), projectRoot: alias })).toBe(expected);
    expect(localDeploySecretsPath({ ...scope(), prefix: "other" })).not.toBe(expected);
    expect(localDeploySecretsPath({ ...scope(), name: "other" })).not.toBe(expected);
    expect(localDeploySecretsPath({ ...scope(), env: { OMEGA_HOME: path.join(base, "override") } })).toContain(path.join(base, "override"));
  });

  it("round trips only this deployment's values through private files", () => {
    const secrets = { API_KEY: "fixture-private-a", DB_PASSWORD: "", EXTRA: "one\ntwo" };
    const target = localDeploySecretsPath(scope());
    expect(readLocalDeploySecrets(scope())).toEqual({});
    writeLocalDeploySecrets(scope(), secrets);
    expect(readLocalDeploySecrets(scope())).toEqual(secrets);
    expect(readLocalDeploySecrets({ ...scope(), name: "another" })).toEqual({});
    expect(JSON.parse(readFileSync(target, "utf8"))).toEqual({ version: 1, project: realpathSync(projectRoot), prefix: "private", name: "demo", secrets });
    if (process.platform !== "win32") {
      expect(statSync(target).mode & 0o777).toBe(0o600);
      expect(statSync(path.dirname(target)).mode & 0o777).toBe(0o700);
    }
    writeLocalDeploySecrets(scope(), { API_KEY: "fixture-rotated" });
    expect(readLocalDeploySecrets(scope())).toEqual({ API_KEY: "fixture-rotated" });
    expect(readdirSync(path.dirname(target))).toEqual([path.basename(target)]);
  });

  it("deletes the store for an empty map or an explicit clear", () => {
    const target = localDeploySecretsPath(scope());
    for (const clear of [() => writeLocalDeploySecrets(scope(), {}), () => clearLocalDeploySecrets(scope())]) {
      writeLocalDeploySecrets(scope(), { API_KEY: "fixture-private-a" });
      clear();
      expect(existsSync(target)).toBe(false);
      expect(readLocalDeploySecrets(scope())).toEqual({});
      clear();
    }
  });

  it.skipIf(process.platform === "win32")("refuses readable files, symlinks and non-regular files", () => {
    writeLocalDeploySecrets(scope(), { API_KEY: "fixture-private-a" });
    const target = localDeploySecretsPath(scope()), neighbor = `${target}.neighbor`;
    chmodSync(target, 0o640);
    expect(() => readLocalDeploySecrets(scope())).toThrow(`chmod 600 '${target}'`);
    expect(() => writeLocalDeploySecrets(scope(), { API_KEY: "fixture-rotated" })).toThrow(target);
    unlinkSync(target);
    symlinkSync(neighbor, target);
    expect(() => readLocalDeploySecrets(scope())).toThrow(/symbolic link/);
    expect(() => clearLocalDeploySecrets(scope())).toThrow(/symbolic link/);
    unlinkSync(target);
    mkdirSync(target);
    expect(() => readLocalDeploySecrets(scope())).toThrow(/not a regular file/);
  });

  it("refuses a home within the project even through an alias", () => {
    const alias = path.join(base, "aliased-home");
    symlinkSync(projectRoot, alias, "dir");
    expect(() => writeLocalDeploySecrets({ ...scope(), env: { OMEGA_HOME: path.join(alias, "..private") } }, { API_KEY: "fixture-private-a" })).toThrow(/inside the project/);
  });
});
