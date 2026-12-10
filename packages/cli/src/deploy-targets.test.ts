import { createServer, type Server } from "node:http";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { deployCommand, deployHelp, parseDeployArgs } from "./deploy-command.js";
import { connectHomeDir } from "./connect/store.js";

const dirs: string[] = [], servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve()); server.closeAllConnections();
  })));
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
async function fixture() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-targets-")); dirs.push(dir);
  const out: string[] = [], err: string[] = [], env: NodeJS.ProcessEnv = { OMEGA_HOME: dir };
  const io = { env, print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); } };
  const file = path.join(connectHomeDir(env), "deploy-targets.json"), tokenFile = path.join(dir, "bearer-file");
  const token = ["fixture", "credential", "only"].join("-"); await writeFile(tokenFile, token);
  const command = (args: string[]) => deployCommand(args, io);
  const add = (name = "stage", base = "https://plane.example.test", extra: string[] = []) => command([
    "target", "add", name, "--control-plane", base, "--token-file", tokenFile, ...extra
  ]);
  return { dir, out, err, env, io, file, tokenFile, token, command, add };
}
async function plane() {
  const requests: { url: string; authorization: string | undefined }[] = [];
  const server = createServer((request, response) => {
    requests.push({ url: request.url ?? "", authorization: request.headers.authorization });
    response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify({ deployments: [] }));
  });
  servers.push(server); await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); if (address === null || typeof address === "string") throw new Error("Expected loopback address");
  return { base: `http://127.0.0.1:${address.port}/prefix`, requests };
}

describe("named deployment targets", () => {
  it("round trips add/list/show/remove with an absolute token path, private mode and no token content", async () => {
    const f = await fixture();
    expect(await f.add("stage", "https://plane.example.test", ["--region", "eu"])).toBe(0);
    const bytes = await readFile(f.file, "utf8"); expect(bytes).not.toContain(f.token);
    expect((await stat(f.file)).mode & 0o777).toBe(0o600);
    const expected = { name: "stage", controlPlane: "https://plane.example.test", tokenFile: f.tokenFile, region: "eu" };
    expect(await f.command(["target", "list", "--json"])).toBe(0); expect(JSON.parse(f.out.at(-1)!)).toEqual([expected]);
    expect(await f.command(["target", "show", "stage", "--json"])).toBe(0); expect(JSON.parse(f.out.at(-1)!)).toEqual(expected);
    expect(await f.command(["target", "list"])).toBe(0); expect(f.out.at(-1)).toContain(f.tokenFile);
    expect(await f.command(["target", "remove", "stage"])).toBe(0);
    expect(await f.command(["target", "list", "--json"])).toBe(0); expect(JSON.parse(f.out.at(-1)!)).toEqual([]);
    expect(await f.command(["target", "show", "stage"])).toBe(2);
  });
  it("resolves relative token paths without reading or requiring the token file", async () => {
    const f = await fixture();
    expect(await f.command(["target", "add", "stage", "--control-plane", "https://plane.example.test", "--token-file", "missing-bearer-file"])).toBe(0);
    expect(await f.command(["target", "show", "stage", "--json"])).toBe(0);
    expect(JSON.parse(f.out.at(-1)!).tokenFile).toBe(path.resolve("missing-bearer-file"));
  });
  it.each(["", "Stage", "-stage", "a".repeat(41), "stage\n", "__proto__"])("refuses malformed name %j", async (name) => {
    const f = await fixture(); expect(await f.add(name)).toBe(2);
    await expect(readFile(f.file)).rejects.toMatchObject({ code: "ENOENT" });
  });
  it.each(["not a URL", "https://user:password@plane.example.test", "ftp://plane.example.test"])("refuses malformed URL %j", async (url) => {
    const f = await fixture(); expect(await f.add("stage", url)).toBe(2);
  });
  it.each(["EU", "e", "europewest", "eu-1", "eu\n"])("refuses malformed region %j", async (region) => {
    const f = await fixture(); expect(await f.add("stage", "https://plane.example.test", ["--region", region])).toBe(2);
  });
  it("requires force to replace a target and preserves private mode", async () => {
    const f = await fixture(); expect(await f.add()).toBe(0); const before = await readFile(f.file, "utf8");
    expect(await f.add("stage", "https://other.example.test")).toBe(2); expect(await readFile(f.file, "utf8")).toBe(before);
    expect(await f.add("stage", "https://other.example.test", ["--force"])).toBe(0);
    expect(await f.command(["target", "show", "stage", "--json"])).toBe(0);
    expect(JSON.parse(f.out.at(-1)!).controlPlane).toBe("https://other.example.test"); expect((await stat(f.file)).mode & 0o777).toBe(0o600);
  });
  it("fills a real remote list request including the region and file credential without a separate region map", async () => {
    const f = await fixture(), stub = await plane(); expect(await f.add("stage", stub.base, ["--region", "eu"])).toBe(0);
    expect(await f.command(["list", "--target", "stage", "--json"])).toBe(0);
    expect(stub.requests).toEqual([{ url: "/prefix/workspace/deployments?region=eu", authorization: `Bearer ${f.token}` }]);
  });
  it.each([[], ["status"], ["teardown"], ["list"], ["logs"], ["revisions"], ["metrics"], ["rollback", "1"], ["rotate-token"]])("fills remote form %j", async (...form: string[]) => {
    const f = await fixture(); expect(await f.add("stage", "https://plane.example.test", ["--region", "eu"])).toBe(0);
    const parsed = parseDeployArgs([...form, "--target=stage", "--name", "sample", "--yes"], f.dir, f.env);
    expect(parsed).toMatchObject({ target: "control-plane", controlPlane: "https://plane.example.test", tokenFile: f.tokenFile, region: "eu" });
  });
  it.each([["--control-plane", "https://other.example.test"], ["--token-file", "different-file"], ["--region", "us"]])("rejects conflicting explicit %s", async (flag, value) => {
    const f = await fixture(), stub = await plane(); expect(await f.add("stage", stub.base, ["--region", "eu"])).toBe(0);
    expect(await f.command(["list", "--target", "stage", flag, value])).toBe(2);
    expect(f.err.at(-1)).toContain(flag); expect(stub.requests).toEqual([]);
  });
  it("allows equivalent explicit values alongside a target", async () => {
    const f = await fixture(); expect(await f.add("stage", "https://plane.example.test", ["--region", "eu"])).toBe(0);
    expect(parseDeployArgs(["list", "--target", "stage", "--control-plane", "https://plane.example.test/", "--token-file", f.tokenFile, "--region", "eu"], f.dir, f.env)).toMatchObject({ region: "eu", tokenFile: f.tokenFile });
  });
  it("does not allow an explicit region to silently extend a regionless target", async () => {
    const f = await fixture(); expect(await f.add()).toBe(0);
    expect(await f.command(["list", "--target", "stage", "--region", "eu"])).toBe(2);
  });
  it("unknown targets list the saved names", async () => {
    const f = await fixture(); await f.add("stage"); await f.add("prod");
    expect(await f.command(["list", "--target", "missing"])).toBe(2);
    expect(f.err.at(-1)).toContain("stage"); expect(f.err.at(-1)).toContain("prod");
  });
  it("applies the environment default, but explicit target, plane and local Docker take precedence", async () => {
    const f = await fixture(), stub = await plane(); await f.add("stage", stub.base);
    Object.defineProperty(f.env, "OMEGA_DEPLOY_TARGET", { value: "stage", enumerable: true, configurable: true });
    expect(await f.command(["list", "--json"])).toBe(0); expect(stub.requests).toHaveLength(1);
    await f.add("other", "https://other.example.test");
    expect(parseDeployArgs(["list", "--target", "other"], f.dir, f.env).controlPlane).toBe("https://other.example.test");
    expect(parseDeployArgs(["list", "--control-plane", "https://explicit.example.test", "--token-file", f.tokenFile], f.dir, f.env).controlPlane).toBe("https://explicit.example.test");
    expect(parseDeployArgs(["--local-docker"], f.dir, f.env).target).toBe("local-docker");
    expect(parseDeployArgs(["bundle", "--out", "archive.tar.gz"], f.dir, f.env).action).toBe("bundle");
  });
  it.each([["--target", "stage", "--local-docker"], ["--local-docker", "--target", "stage"], ["bundle", "--out", "archive.tar.gz", "--target", "stage"]])("refuses a target on nonremote form %j", async (...args: string[]) => {
    const f = await fixture(); await f.add(); expect(await f.command(args)).toBe(2); expect(f.err.at(-1)).toContain("--target");
  });
  it.each(["not json", "null", "[]", '{"stage":null}', '{"stage":{"controlPlane":"https://plane.example.test","tokenFile":"relative"}}', '{"stage":{"controlPlane":"https://plane.example.test","tokenFile":"/file","region":"EU"}}'])("refuses a corrupt store without rewriting it: %s", async (bytes) => {
    const f = await fixture(); await writeFile(f.file, bytes);
    for (const args of [["target", "list"], ["target", "show", "stage"], ["target", "remove", "stage"], ["list", "--target", "stage"]]) {
      expect(await f.command(args)).toBe(2); expect(f.err.at(-1)).toContain(f.file);
    }
    expect(await f.add("stage", "https://plane.example.test", ["--force"])).toBe(2);
    expect(await readFile(f.file, "utf8")).toBe(bytes);
  });
  it.each([["target", "add", "stage"], ["target", "remove"], ["target", "list", "extra"], ["target", "list", "--force"], ["target", "show", "stage", "--json=yes"]])("rejects invalid target syntax %j", async (...args: string[]) => {
    const f = await fixture(); expect(await f.command(args)).toBe(2);
  });
  it("documents target commands, the default and the replacement endpoint syntax", () => {
    const help = deployHelp(); expect(help).toContain("--target <name>"); expect(help).toContain("OMEGA_DEPLOY_TARGET");
    for (const action of ["add", "list", "show", "remove"]) expect(help).toContain(`omega deploy target ${action}`);
  });
});
