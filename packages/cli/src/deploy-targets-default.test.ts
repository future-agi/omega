import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deployCommand, deployHelp, parseDeployArgs } from "./deploy-command.js";
import { connectHomeDir } from "./connect/store.js";
import { ownField } from "./own-fields.js";

const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
async function fixture() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-target-default-")); dirs.push(dir);
  const env: NodeJS.ProcessEnv = { OMEGA_HOME: dir }, out: string[] = [], err: string[] = [];
  const io = { env, print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); } };
  const file = path.join(connectHomeDir(env), "deploy-targets.json"), tokenFile = path.join(dir, "missing-bearer-file");
  const command = (args: string[]) => deployCommand(["target", ...args], io);
  const target = (name: string) => ({ controlPlane: `https://${name}.example.test`, tokenFile });
  const add = (name: string) => command(["add", name, "--control-plane", target(name).controlPlane, "--token-file", tokenFile]);
  const parse = (args: string[] = ["list"]) => parseDeployArgs(args, dir, env);
  return { dir, env, out, err, file, tokenFile, command, target, add, parse };
}

describe("persistent deployment target defaults", () => {
  it("round trips use, current and none without reading a credential file", async () => {
    const f = await fixture(); expect(await f.add("stage")).toBe(0);
    expect(await f.command(["current"])).toBe(0); expect(f.out.at(-1)).toBe("(none)");
    expect(await f.command(["current", "--json"])).toBe(0); expect(JSON.parse(f.out.at(-1)!)).toBeNull();
    expect(await f.command(["use", "stage"])).toBe(0);
    expect(ownField(JSON.parse(await readFile(f.file, "utf8")), "default")).toBe("stage");
    expect((await stat(f.file)).mode & 0o777).toBe(0o600);
    expect(await f.command(["current"])).toBe(0); expect(f.out.at(-1)).toBe("stage\thttps://stage.example.test");
    expect(await f.command(["current", "--json"])).toBe(0);
    expect(JSON.parse(f.out.at(-1)!)).toEqual({ name: "stage", controlPlane: "https://stage.example.test" });
    expect(await f.command(["use", "--none"])).toBe(0);
    expect(Object.hasOwn(JSON.parse(await readFile(f.file, "utf8")), "default")).toBe(false);
    expect(await f.command(["current"])).toBe(0); expect(f.out.at(-1)).toBe("(none)");
    expect(await f.command(["show", "stage", "--json"])).toBe(0);
    expect(JSON.parse(f.out.at(-1)!)).toEqual({ name: "stage", ...f.target("stage") });
  });
  it.each(["OMEGA_HOME", "OMEGA_PROFILE"] as const)("ignores inherited %s for add, use, lookup and remove", async (selector) => {
    const f = await fixture(); vi.stubEnv("HOME", f.dir);
    const neighbor = { OMEGA_HOME: path.join(f.dir, "alternate"), OMEGA_PROFILE: "other" };
    // Only the selector under test is inherited. The remaining selector must still be honored.
    const mixed: NodeJS.ProcessEnv = Object.create({ [selector]: neighbor[selector] });
    const kept = selector === "OMEGA_HOME" ? "OMEGA_PROFILE" : "OMEGA_HOME";
    Object.defineProperty(mixed, kept, { value: neighbor[kept] });
    const command = (env: NodeJS.ProcessEnv, args: string[]) => deployCommand(args, { env, print() {}, printError() {} });
    const add = (env: NodeJS.ProcessEnv, base: string) => command(env, ["target", "add", "stage", "--control-plane", base, "--token-file", f.tokenFile, "--force"]);
    const selectedBase = "http://127.0.0.1:18141";
    await writeFile(f.tokenFile, "synthetic-target-credential", { mode: 0o600 });
    expect(await add(neighbor, "http://127.0.0.1:18142")).toBe(0);
    const neighborFile = path.join(connectHomeDir(neighbor), "deploy-targets.json"), before = await readFile(neighborFile);
    const urls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      urls.push(String(input)); return Response.json({ deployments: [] });
    });
    expect(await add(mixed, selectedBase)).toBe(0);
    expect(await command(mixed, ["target", "use", "stage"])).toBe(0);
    expect(await command({ [kept]: neighbor[kept] }, ["target", "show", "stage"])).toBe(0);
    expect(await command(mixed, ["list", "--json"])).toBe(0);
    expect(urls).toEqual([`${selectedBase}/workspace/deployments`]);
    expect(await command(mixed, ["target", "remove", "stage"])).toBe(0);
    expect(await command(mixed, ["list", "--target", "stage"])).toBe(2);
    expect(urls).toHaveLength(1);
    expect(await readFile(neighborFile)).toEqual(before);
  });
  it("marks only the selected default in a human list and keeps JSON rows compatible", async () => {
    const f = await fixture(); await f.add("stage"); await f.add("prod"); await f.command(["use", "stage"]);
    expect(await f.command(["list"])).toBe(0);
    expect(f.out.at(-1)).toBe(`prod\thttps://prod.example.test\t${f.tokenFile}\t-\n* stage\thttps://stage.example.test\t${f.tokenFile}\t-`);
    expect(await f.command(["list", "--json"])).toBe(0);
    expect(JSON.parse(f.out.at(-1)!)).toEqual(["prod", "stage"].map((name) => ({ name, ...f.target(name) })));
  });
  it("preserves the default on other removals and replacement, and clears it on its removal", async () => {
    const f = await fixture(); await f.add("stage"); await f.add("prod"); await f.command(["use", "stage"]);
    expect(await f.command(["remove", "prod"])).toBe(0);
    expect(await f.command(["add", "stage", "--control-plane", "https://new.example.test", "--token-file", f.tokenFile, "--force"])).toBe(0);
    expect(await f.command(["current", "--json"])).toBe(0);
    expect(JSON.parse(f.out.at(-1)!)).toEqual({ name: "stage", controlPlane: "https://new.example.test" });
    expect(await f.command(["remove", "stage"])).toBe(0);
    expect(Object.hasOwn(JSON.parse(await readFile(f.file, "utf8")), "default")).toBe(false);
    expect(await f.command(["current"])).toBe(0); expect(f.out.at(-1)).toBe("(none)");
  });
  it("resolves flag before environment before persisted default", async () => {
    const f = await fixture(); for (const name of ["stage", "prod", "flag"]) await f.add(name);
    await f.command(["use", "stage"]);
    expect(f.parse()).toMatchObject({ target: "control-plane", ...f.target("stage") });
    Object.defineProperty(f.env, "OMEGA_DEPLOY_TARGET", { value: "prod", configurable: true, enumerable: true });
    expect(f.parse()).toMatchObject(f.target("prod"));
    expect(f.parse(["list", "--target", "flag"])).toMatchObject(f.target("flag"));
    Object.defineProperty(f.env, "OMEGA_DEPLOY_TARGET", { value: "missing", configurable: true, enumerable: true });
    expect(() => f.parse()).toThrow("Unknown deploy target");
    expect(f.parse(["list", "--target", "flag"])).toMatchObject(f.target("flag"));
  });
  it("does not apply a persisted default to explicit planes, local Docker or bundles", async () => {
    const f = await fixture(); await f.add("stage"); await f.command(["use", "stage"]);
    expect(f.parse(["list", "--control-plane", "https://explicit.example.test", "--token-file", f.tokenFile])).toMatchObject({ controlPlane: "https://explicit.example.test" });
    expect(f.parse(["--local-docker"]).target).toBe("local-docker");
    expect(f.parse(["bundle", "--out", "archive.tar.gz"]).action).toBe("bundle");
    expect(() => f.parse(["list", "--token-file", "different-file"])).toThrow("--token-file conflicts");
    expect(() => f.parse(["list", "--region", "eu"])).toThrow("--region conflicts");
  });
  it("reads old flat stores without a default and preserves all old target names on writes", async () => {
    const f = await fixture(); await f.add("stage");
    const names = ["stage", "default", "targets", "version", "constructor"];
    await writeFile(f.file, JSON.stringify(Object.fromEntries(names.map((name) => [name, f.target(name)]))));
    expect(await f.command(["current"])).toBe(0); expect(f.out.at(-1)).toBe("(none)");
    expect(f.parse(["list", "--target", "default"])).toMatchObject(f.target("default"));
    expect(await f.command(["use", "default"])).toBe(0);
    expect(f.parse()).toMatchObject(f.target("default"));
    expect(await f.command(["use", "stage"])).toBe(0);
    expect(await f.command(["use", "--none"])).toBe(0);
    expect(await f.command(["list", "--json"])).toBe(0);
    expect(JSON.parse(f.out.at(-1)!)).toEqual([...names].sort().map((name) => ({ name, ...f.target(name) })));
  });
  it("reads flat stores with the optional default metadata", async () => {
    const f = await fixture(); await f.add("stage");
    await writeFile(f.file, JSON.stringify({ stage: f.target("stage"), default: "stage" }));
    expect(f.parse()).toMatchObject(f.target("stage"));
    expect(await f.command(["list", "--json"])).toBe(0);
    expect(JSON.parse(f.out.at(-1)!)).toEqual([{ name: "stage", ...f.target("stage") }]);
  });
  it("refuses an unknown selection without changing the store", async () => {
    const f = await fixture(); await f.add("stage"); await f.command(["use", "stage"]);
    const before = await readFile(f.file, "utf8");
    expect(await f.command(["use", "missing"])).toBe(2);
    expect(f.err.at(-1)).toContain("Unknown deploy target"); expect(f.err.at(-1)).toContain("stage");
    expect(await readFile(f.file, "utf8")).toBe(before);
  });
  it.each([["use", "prod"], ["use", "--none"], ["remove", "stage"]])("locks a default-changing command %j", async (...args: string[]) => {
    const f = await fixture(); await f.add("stage"); await f.add("prod"); await f.command(["use", "stage"]);
    const before = await readFile(f.file, "utf8"); await writeFile(`${f.file}.lock`, "");
    expect(await f.command(args)).toBe(2); expect(f.err.at(-1)).toContain("in progress");
    expect(await readFile(f.file, "utf8")).toBe(before);
  });
  it.each([["use"], ["use", "stage", "--none"], ["use", "--none=yes"], ["use", "--none", "stage"], ["current", "stage"], ["current", "--json=yes"]])("refuses invalid syntax %j", async (...args: string[]) => {
    const f = await fixture(); await f.add("stage"); const before = await readFile(f.file, "utf8");
    expect(await f.command(args)).toBe(2); expect(await readFile(f.file, "utf8")).toBe(before);
  });
  it("documents use, current and the stored fallback", () => {
    const help = deployHelp(); expect(help).toContain("omega deploy target use <name>");
    expect(help).toContain("omega deploy target use --none"); expect(help).toContain("omega deploy target current [--json]");
    expect(help).toContain("store default");
  });
});

describe("implicit target lookup outside target administration", () => {
  it.each(["OMEGA_HOME", "OMEGA_PROFILE"] as const)("github repos ignores an inherited %s when choosing an implicit target", async (selector) => {
    const f = await fixture(); vi.stubEnv("HOME", f.dir);
    const neighbor = { OMEGA_HOME: path.join(f.dir, "alternate"), OMEGA_PROFILE: "other" };
    const quiet = (env: NodeJS.ProcessEnv) => ({ env, print() {}, printError() {} });
    await writeFile(f.tokenFile, "synthetic-target-credential", { mode: 0o600 });
    // The only default target lives in the store that the inherited selector would choose.
    expect(await deployCommand(["target", "add", "stage", "--control-plane", "http://127.0.0.1:18143", "--token-file", f.tokenFile, "--force"], quiet(neighbor))).toBe(0);
    expect(await deployCommand(["target", "use", "stage"], quiet(neighbor))).toBe(0);
    const mixed: NodeJS.ProcessEnv = Object.create({ [selector]: neighbor[selector] });
    const kept = selector === "OMEGA_HOME" ? "OMEGA_PROFILE" : "OMEGA_HOME";
    Object.defineProperty(mixed, kept, { value: neighbor[kept] });
    const urls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => { urls.push(String(input)); return Response.json({ repositories: [] }); });
    const code = await deployCommand(["github", "repos"], quiet(mixed));
    expect(urls).toEqual([]);
    expect(code).not.toBe(0);
  });
});
