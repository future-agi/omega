import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deployCommand, deployHelp, parseDeployArgs } from "./deploy-command.js";
import { deployOpenCommand } from "./deploy-open.js";

const BASE = "http://127.0.0.1:43123/omega";
const DEPLOYMENT = "https://deployment.example/project";
const STUDIO = `${DEPLOYMENT}/studio`;
const directories: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
function capture(env: NodeJS.ProcessEnv = { BROWSER: "fixture-browser" }) {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env } };
}
async function remote(extra: readonly string[] = []) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-deploy-open-"));
  directories.push(dir);
  const file = path.join(dir, "token"), token = randomUUID();
  await writeFile(file, `${token}\n`, { mode: 0o600 });
  return { file, token, args: ["open", "--control-plane", BASE, "--token-file", file, "--name", "sample", ...extra] };
}
function stub(deploymentUrl: string | null = DEPLOYMENT, base = BASE) {
  const requests: { url: URL; init: RequestInit | undefined }[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input)); requests.push({ url, init });
    if (url.origin !== new URL(base).origin || url.pathname !== `${new URL(base).pathname}/workspace/deployments`) {
      throw new Error("Unexpected fixture endpoint");
    }
    return new Response(JSON.stringify({ deployments: [
      { id: "dep-0123456789abcdef", name: "sample", revision: 1, status: "live", url: deploymentUrl,
        studioUrl: "https://ignored.example/studio", message: null, liveRevision: 1 }
    ] }), { status: 200, headers: { "content-type": "application/json" } });
  });
  return requests;
}
function opener(event: "exit" | "error" = "exit", code = 0) {
  return vi.fn((_command: string, _args: readonly string[]) => {
    const child = new EventEmitter();
    Object.assign(child, { unref: vi.fn() });
    queueMicrotask(() => { child.emit(event, event === "error" ? new Error("opener unavailable") : code); });
    return child as unknown as Pick<ChildProcess, "once" | "unref">;
  });
}

describe("omega deploy open", () => {
  it("documents the action and requires a remote target and deployment name", () => {
    expect(deployHelp()).toContain("omega deploy open --control-plane <url> --token-file <path> --name <name>");
    expect(deployHelp()).toContain("--print");
    expect(() => parseDeployArgs(["open", "--control-plane", BASE, "--token-file", "/fixed/token"])).toThrow("--name <name>");
    // Replaced by deploy-local-open.test.ts: the old assertion pinned the refusal of `open --local-docker`.
    expect(parseDeployArgs(["open", "--local-docker"]).target).toBe("local-docker");
    expect(() => parseDeployArgs(["list", "--print"])).toThrow("omega deploy open");
  });

  it("--print prints the derived Studio URL with no token and only a management GET", async () => {
    const requests = stub(), input = await remote(["--print"]), run = capture();
    expect(await deployCommand(input.args, run.io)).toBe(0);
    expect(run.out).toEqual([STUDIO]); expect(run.err).toEqual([]);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.init?.method).toBe("GET");
    expect(new Headers(requests[0]!.init?.headers).get("authorization")).toBe(`Bearer ${input.token}`);
    expect(run.out.join("\n")).not.toContain(input.token);
  });

  it("--json prints exactly deployment, url and studioUrl", async () => {
    stub(); const input = await remote(["--json"]), run = capture();
    expect(await deployCommand(input.args, run.io)).toBe(0);
    expect(run.out).toHaveLength(1);
    expect(JSON.parse(run.out[0]!)).toEqual({ deployment: { id: "dep-0123456789abcdef", name: "sample" }, url: DEPLOYMENT, studioUrl: STUDIO });
    expect(run.err).toEqual([]);
  });

  const printModes: [string[]][] = [[["--print"]], [["--json"]], [["--print", "--json"]]];
  it.each(printModes)("never spawns a browser for %j", async (flags) => {
    stub(); const input = await remote(flags), run = capture(), spawn = opener();
    const parsed = parseDeployArgs(input.args, process.cwd(), run.io.env);
    expect(await deployOpenCommand(parsed, run.io, undefined, undefined, spawn)).toBe(0);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("passes the derived Studio URL to the injected opener, not the server studioUrl or token", async () => {
    stub(); const input = await remote(), run = capture(), spawn = opener();
    const parsed = parseDeployArgs(input.args, process.cwd(), run.io.env);
    expect(await deployOpenCommand(parsed, run.io, undefined, undefined, spawn)).toBe(0);
    expect(spawn).toHaveBeenCalledExactlyOnceWith("fixture-browser", [STUDIO]);
    expect(JSON.stringify(spawn.mock.calls)).not.toContain(input.token);
    expect(run.err).toEqual([]);
  });

  it("prints the link without spawning when BROWSER is none", async () => {
    stub(); const input = await remote(), run = capture({ BROWSER: "none" }), spawn = opener();
    expect(await deployOpenCommand(parseDeployArgs(input.args, process.cwd(), run.io.env), run.io, undefined, undefined, spawn)).toBe(0);
    expect(spawn).not.toHaveBeenCalled(); expect(run.out).toEqual([STUDIO]);
  });

  const failures: ["exit" | "error", number][] = [["exit", 1], ["error", 0]];
  it.each(failures)("prints the link after opener %s with code %s", async (event, code) => {
    stub(); const input = await remote(), run = capture(), spawn = opener(event, code);
    expect(await deployOpenCommand(parseDeployArgs(input.args, process.cwd(), run.io.env), run.io, undefined, undefined, spawn)).toBe(0);
    expect(run.out).toEqual([STUDIO]); expect(run.err).toEqual([]);
  });

  it("prints the link when the injected spawner throws", async () => {
    stub(); const input = await remote(), run = capture();
    const spawn = vi.fn((): never => { throw new Error("no opener"); });
    expect(await deployOpenCommand(parseDeployArgs(input.args, process.cwd(), run.io.env), run.io, undefined, undefined, spawn)).toBe(0);
    expect(run.out).toEqual([STUDIO]);
  });

  it("reports a deployment without a URL clearly", async () => {
    stub(null); const input = await remote(["--print"]), run = capture();
    expect(await deployCommand(input.args, run.io)).toBe(1);
    expect(run.out).toEqual([]); expect(run.err.join("\n")).toMatch(/no.*URL/i);
  });

  const unsafe: [string][] = [
    ["http://remote.example/project"], ["https://user:password@deployment.example/project"],
    [`${DEPLOYMENT}?mode=test`], [`${DEPLOYMENT}#fragment`], ["file:///tmp/studio"],
    [`${DEPLOYMENT}?`], [`${DEPLOYMENT}#`]
  ];
  it.each(unsafe)("refuses unsafe deployment URL %s without opening or echoing it", async (url) => {
    stub(url); const input = await remote(), run = capture(), spawn = opener();
    await expect(deployOpenCommand(parseDeployArgs(input.args, process.cwd(), run.io.env), run.io, undefined, undefined, spawn)).rejects.toThrow(/URL/i);
    expect(spawn).not.toHaveBeenCalled(); expect(run.out).toEqual([]); expect(run.err).toEqual([]);
  });

  const valid: [string, string][] = [
    [`${DEPLOYMENT}/`, STUDIO], ["http://127.0.0.1:43125/project", "http://127.0.0.1:43125/project/studio"],
    ["http://localhost:43125/", "http://localhost:43125/studio"], ["http://[::1]:43125/", "http://[::1]:43125/studio"]
  ];
  it.each(valid)("preserves the deployment path and accepts loopback HTTP: %s", async (url, expected) => {
    stub(url); const input = await remote(["--print"]), run = capture();
    expect(await deployCommand(input.args, run.io)).toBe(0); expect(run.out).toEqual([expected]);
  });

  it("--region selects the mapped endpoint and keeps the region assertion on the lookup", async () => {
    const base = "http://127.0.0.1:43124/regional", requests = stub(DEPLOYMENT, base), input = await remote();
    const run = capture({ OMEGA_DEPLOY_REGION_ENDPOINTS: JSON.stringify({ eu: base }) });
    expect(await deployCommand(["open", "--region", "eu", "--token-file", input.file, "--name", "sample", "--print"], run.io)).toBe(0);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url.href).toBe(`${base}/workspace/deployments?region=eu`);
    expect(run.out).toEqual([STUDIO]); expect(run.err).toEqual([]);
  });
});
