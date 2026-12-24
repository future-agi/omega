import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type InstallMethod, runUpdateCommand, type UpdateCommandSeams } from "./update-command.js";

let root: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-update-json-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const NPM: InstallMethod = {
  kind: "npm-registry",
  packageName: "@future-agi/omega",
  version: "1.0.0",
};
const BUNDLE: InstallMethod = { kind: "npm-bundle", version: "1.0.0" };
const SERVER = { OMEGA_RELEASE_BASE_URL: "https://releases.example.com" };
const latest = (version: string | undefined): UpdateCommandSeams => ({
  fetchLatestVersion: async () => version,
});
const serving = (manifest: object | undefined): UpdateCommandSeams => {
  const fetchImpl: typeof fetch = async () => {
    if (manifest === undefined) throw new TypeError("fetch failed");
    return new Response(JSON.stringify(manifest), { status: 200 });
  };
  return { bundleSeams: { fetchImpl } };
};
const manifest = (version: string, minNode = 22) => ({
  version,
  url: "https://releases.example.com/omega.tgz",
  sha256: "a".repeat(64),
  minNode,
});

async function update(
  args: readonly string[],
  method: InstallMethod,
  seams: UpdateCommandSeams = {},
  env: NodeJS.ProcessEnv = {},
) {
  let out = "";
  let err = "";
  const io = {
    env: { OMEGA_HOME: path.join(root, "home"), ...env },
    stdout: { write: (text: string) => ((out += text), true) },
    stderr: { write: (text: string) => ((err += text), true) },
  };
  return { code: await runUpdateCommand(args, io, method, seams), out, err };
}
/** The JSON form: one line, one object, nothing on stderr, and the exit code of the text form. */
async function checked(
  method: InstallMethod,
  seams?: UpdateCommandSeams,
  env?: NodeJS.ProcessEnv,
  more: readonly string[] = [],
) {
  const json = await update(["--check", "--json", ...more], method, seams, env);
  const text = await update(["--check", ...more], method, seams, env);
  expect(json.code).toBe(text.code);
  expect(json.out).toMatch(/^\{.*\}\n$/u);
  expect(json.err).toBe("");
  const { protocol, ...found } = JSON.parse(json.out) as Record<string, unknown>;
  expect(protocol).toBe("omega-update-check/v1");
  return { code: json.code, ...found };
}

describe("omega update --check --json", () => {
  it("npm: up to date, a newer version, and a registry that does not answer", async () => {
    const versions = { code: 0, currentVersion: "1.0.0" };
    expect(await checked(NPM, latest("1.0.0"))).toEqual({
      ...versions,
      status: "up-to-date",
      latestVersion: "1.0.0",
    });
    expect(await checked(NPM, latest("1.1.0"))).toEqual({
      ...versions,
      status: "update-available",
      latestVersion: "1.1.0",
    });
    expect(await checked(NPM, latest(undefined))).toEqual({
      code: 1,
      status: "not-checked",
      reason: "couldn't check for the latest version (offline or registry unreachable).",
    });
  });

  it("a bundle: a newer version, one that needs a newer Node, no server, and one that does not answer", async () => {
    const newer = { status: "update-available", currentVersion: "1.0.0", latestVersion: "1.1.0" };
    expect(await checked(BUNDLE, serving(manifest("1.1.0")), SERVER)).toEqual({
      code: 0,
      ...newer,
    });
    expect(await checked(BUNDLE, serving(manifest("1.1.0", 99)), SERVER)).toEqual({
      code: 1,
      ...newer,
      reason: expect.stringContaining("needs Node >= 99"),
    });
    expect(await checked(BUNDLE, serving(undefined), SERVER)).toEqual({
      code: 1,
      status: "not-checked",
      reason: expect.stringContaining("releases.example.com"),
    });
    expect(await checked(BUNDLE)).toEqual({
      code: 1,
      status: "not-checked",
      reason: expect.stringMatching(/^no release server is configured/u),
    });
  });

  it("a source checkout: up to date, behind, no upstream, no branch, and a remote that is gone", async () => {
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
        cwd,
        stdio: "ignore",
      });
    const origin = path.join(root, "origin");
    const clone = path.join(root, "clone");
    execFileSync("git", ["init", "-q", "-b", "main", origin]);
    git(origin, "commit", "--allow-empty", "-m", "one");
    git(root, "clone", "-q", origin, clone);
    const checkout: InstallMethod = { kind: "git-checkout", root: clone };
    expect(await checked(checkout)).toEqual({ code: 0, status: "up-to-date", commitsBehind: 0 });
    git(origin, "commit", "--allow-empty", "-m", "two");
    expect(await checked(checkout)).toEqual({
      code: 0,
      status: "update-available",
      commitsBehind: 1,
    });
    rmSync(origin, { recursive: true });
    expect(await checked(checkout)).toEqual({
      code: 1,
      status: "not-checked",
      reason: expect.stringMatching(/^couldn't check for updates/u),
    });
    git(clone, "switch", "-c", "mine");
    expect(await checked(checkout)).toMatchObject({
      code: 1,
      reason: expect.stringMatching(/^no upstream branch is set/u),
    });
    git(clone, "checkout", "--detach");
    expect(await checked(checkout)).toMatchObject({
      code: 1,
      reason: expect.stringContaining("is not on a branch"),
    });
  });

  it("offline mode and an unknown option are answered in JSON too", async () => {
    expect(await checked(NPM, {}, { OMEGA_OFFLINE: "1" })).toMatchObject({
      code: 1,
      status: "not-checked",
      reason: expect.stringMatching(/^offline mode is on/u),
    });
    expect(await checked(NPM, {}, {}, ["--bogus"])).toEqual({
      code: 2,
      status: "not-checked",
      reason: "unknown option: --bogus (supported: --check, --yes, rollback)",
    });
  });

  it("without --check it stays the unknown option it was", async () => {
    expect(await update(["--json"], NPM)).toMatchObject({
      code: 2,
      out: "omega update — unknown option: --json (supported: --check, --yes, rollback)\n",
      err: "omega update — for JSON, run: omega update --check --json\n",
    });
    expect((await update(["--bogus"], NPM)).err).toBe("");
  });
});
