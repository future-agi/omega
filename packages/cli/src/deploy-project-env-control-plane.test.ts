// omega deploy --control-plane with a langgraph.json env file, end to end through the CLI with a stub fetch: the file's
// values reach the create request only as its top-level `secrets`, over https or loopback, with keys (never values)
// printed first. Every name and value is synthetic.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@omega/agent-server", async (original) => ({
  ...await original<typeof import("@omega/agent-server")>(),
  checkDeployProject: vi.fn(),
  bundleProject: vi.fn()
}));
const server = await import("@omega/agent-server");
const { deployCommand } = await import("./deploy-command.js");

const ALPHA = "synthetic-cp-alpha-1";
const BETA = "synthetic-cp-beta-2";
const TOKEN = "synthetic-cp-management-token-3";
const BASE = "https://deploy.example:8443/omega";
const dirs: string[] = [];
let root = "";
let credential = "";

interface Captured { readonly event: "fetch"; readonly method: string; readonly url: string; readonly headers: Record<string, string>; readonly redirect: unknown; readonly body: string | undefined }
let events: (Captured | string)[] = [];
let answer: (call: Captured) => Response = () => live();

function live(): Response {
  return new Response(JSON.stringify({ id: "dep_1", name: "demo", revision: 1, status: "live", url: null, studioUrl: null, message: null }), { status: 201, headers: { "content-type": "application/json" } });
}

beforeEach(() => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-cp-dotenv-")));
  dirs.push(dir);
  root = path.join(dir, "project");
  mkdirSync(path.join(root, "config"), { recursive: true });
  writeLanggraph("config/prod.vars");
  writeFileSync(path.join(root, "config/prod.vars"), `SYNTHETIC_ALPHA=${ALPHA}\nSYNTHETIC_BETA=${BETA}\n`);
  credential = path.join(dir, "cp.token");
  writeFileSync(credential, TOKEN, { mode: 0o600 });
  vi.mocked(server.checkDeployProject).mockReset().mockReturnValue({
    root, name: "demo", manifestPath: path.join(root, "omega.agent.json"), source: "init",
    entries: [{ id: "agent", kind: "agent", module: "agent.ts" }], thirdPartyDependencies: [],
    build: { systemPackages: [], dockerfileLines: [] }, buildKey: false, stages: []
  } as unknown as ReturnType<typeof server.checkDeployProject>);
  vi.mocked(server.bundleProject).mockReset().mockReturnValue({
    files: [{ path: "agent.ts" }], sha256: "a".repeat(64), contentSha256: "b".repeat(64), archive: Buffer.from("synthetic-archive"), excluded: []
  } as unknown as ReturnType<typeof server.bundleProject>);
  events = [];
  answer = () => live();
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const call: Captured = {
      event: "fetch", method: init.method ?? "GET", url: String(url), headers: headerRecord(new Headers(init.headers)),
      redirect: init.redirect, body: typeof init.body === "string" ? init.body : undefined
    };
    events.push(call);
    return answer(call);
  });
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function writeLanggraph(env: unknown): void {
  writeFileSync(path.join(root, "langgraph.json"), JSON.stringify({ graphs: { agent: "./agent.ts:graph" }, env }));
}

async function run(extra: readonly string[] = [], base = BASE): Promise<{ code: number; out: string[]; err: string[]; args: string[] }> {
  const out: string[] = [], err: string[] = [];
  const args = ["--control-plane", base, "--token-file", credential, "--project", root, ...extra];
  const code = await deployCommand(args, {
    print: (line: string) => { out.push(line); events.push(`out: ${line}`); },
    printError: (line: string) => { err.push(line); events.push(`err: ${line}`); },
    env: {}
  });
  return { code, out, err, args };
}

const calls = (): Captured[] => events.filter((item): item is Captured => typeof item !== "string");
const creates = (): Captured[] => calls().filter((call) => call.method === "POST");
const bodyOf = (call: Captured): Record<string, unknown> => JSON.parse(call.body ?? "{}") as Record<string, unknown>;
function expectValueFree(result: { out: string[]; err: string[]; args: string[] }): void {
  const everything = [...result.out, ...result.err, ...result.args, ...calls().map((call) => `${call.url} ${JSON.stringify(call.headers)}`)].join("\n");
  for (const value of [ALPHA, BETA]) expect(everything).not.toContain(value);
}

describe("omega deploy --control-plane names what is not in the bundle", () => {
  it("prints a Left out line with the reasons before the first request, and none when nothing is left out", async () => {
    const none = await run();
    expect(none.out.some((line) => line.includes("Left out"))).toBe(false);
    events = [];
    vi.mocked(server.bundleProject).mockReturnValue({
      files: [{ path: "agent.ts" }], sha256: "a".repeat(64), contentSha256: "b".repeat(64), archive: Buffer.from("synthetic-archive"),
      excluded: [{ path: ".npmrc", reason: "secret" }, { path: "node_modules/", reason: "dependencies" }]
    } as unknown as ReturnType<typeof server.bundleProject>);
    expect((await run()).code).toBe(0);
    const line = events.indexOf("out:   Left out        .npmrc (may hold registry tokens), node_modules/ (dependencies)");
    expect(line).toBeGreaterThan(-1);
    expect(events.findIndex((item) => typeof item !== "string" && item.method === "POST")).toBeGreaterThan(line);
    expect((await run(["--json"])).out.join("")).not.toContain("Left out");
  });
});

describe("omega deploy --control-plane sends the langgraph.json env file as secrets on create", () => {
  it("a langgraph.json env file reaches only body.secrets, and the keys line names the host and comes before the first request", async () => {
    const result = await run(["--env", "MODE=fast"]);
    expect(result.code).toBe(0);
    expect(creates()).toHaveLength(1);
    const body = bodyOf(creates()[0]!);
    expect(body.secrets).toEqual({ SYNTHETIC_ALPHA: ALPHA, SYNTHETIC_BETA: BETA });
    expect(body.env).toEqual({ MODE: "fast" });
    expect(body.secretRefs).toEqual([]);
    const line = "sending keys: SYNTHETIC_ALPHA, SYNTHETIC_BETA (from config/prod.vars) as secrets to deploy.example:8443";
    expect(result.err).toContain(line);
    expect(events.indexOf(`err: ${line}`)).toBeGreaterThanOrEqual(0);
    expect(events.indexOf(`err: ${line}`)).toBeLessThan(events.findIndex((item) => typeof item !== "string"));
    // The values appear nowhere in the request but the body's secrets.
    expect(JSON.stringify({ ...body, secrets: undefined })).not.toContain(ALPHA);
    expect(creates()[0]!.url).toBe("https://deploy.example:8443/omega/workspace/deployments");
    expectValueFree(result);
  });

  it("an inline env map in langgraph.json reaches body.env as plain settings and sends no secrets field", async () => {
    writeLanggraph({ SYNTHETIC_MODE: "inline-setting" });
    const result = await run();
    expect(result.code).toBe(0);
    const body = bodyOf(creates()[0]!);
    expect(body.env).toEqual({ SYNTHETIC_MODE: "inline-setting" });
    expect(Object.hasOwn(body, "secrets")).toBe(false);
    expect(result.err.some((line) => line.startsWith("sending keys:"))).toBe(false);
  });

  it("a project without an env setting sends no secrets field", async () => {
    writeFileSync(path.join(root, "langgraph.json"), JSON.stringify({ graphs: { agent: "./agent.ts:graph" } }));
    const result = await run();
    expect(result.code).toBe(0);
    expect(Object.hasOwn(bodyOf(creates()[0]!), "secrets")).toBe(false);
  });

  it("names the secrets the control plane stored, from its create answer, names only", async () => {
    const stored = (names: unknown) => () => new Response(JSON.stringify({ id: "dep_1", name: "demo", revision: 1, status: "live", url: null, studioUrl: null, message: null, secretsStored: names }),
      { status: 201, headers: { "content-type": "application/json" } });
    answer = stored(["SYNTHETIC_ALPHA", "SYNTHETIC_BETA"]);
    expect((await run()).out).toContain("  Secrets stored  SYNTHETIC_ALPHA, SYNTHETIC_BETA");
    answer = stored([]);
    expect((await run()).out).toContain("  Secrets stored  none (earlier secrets removed)");
    answer = stored(["OK_NAME", "\u001b[31mBAD"]); // a name that is not NAME is never printed
    const printed = (await run()).out.join("\n");
    expect(printed).toContain("  Secrets stored  OK_NAME");
    expect(printed).not.toContain("\u001b[31m");
    answer = () => live(); // a replay or an older control plane: no field, no line
    expect((await run()).out.join("\n")).not.toContain("Secrets stored");
  });

  it("refuses plain http to a non-loopback host before reading the file, naming the host and https", async () => {
    // A FIFO cannot be read without a writer: any read of it would hang or be refused as a non-regular file.
    // The control-plane target refuses plain http to another host for every deploy, before anything is read.
    execFileSync("mkfifo", [path.join(root, "config/pipe.vars")]);
    writeLanggraph("config/pipe.vars");
    const result = await run([], "http://deploy.example:8080/omega");
    expect(result.code).toBe(1);
    const text = result.err.join("\n");
    expect(text).toContain("deploy.example:8080");
    expect(text).toContain("https");
    expect(text).not.toContain("regular file");
    expect(calls()).toHaveLength(0);
    expectValueFree(result);
  });

  it("refuses plain http to a non-loopback host when the file holds values, and sends nothing", async () => {
    const result = await run([], "http://203.0.113.9/omega");
    expect(result.code).toBe(1);
    expect(result.err.join("\n")).toContain("203.0.113.9");
    expect(calls()).toHaveLength(0);
    expectValueFree(result);
  });

  it.each(["http://127.0.0.1:9/omega", "http://localhost:9/omega", "http://[::1]:9/omega"])("allows plain http to the loopback %s", async (base) => {
    const result = await run([], base);
    expect(result.code).toBe(0);
    expect(bodyOf(creates()[0]!).secrets).toEqual({ SYNTHETIC_ALPHA: ALPHA, SYNTHETIC_BETA: BETA });
    expectValueFree(result);
  });

  it("still refuses plain http to a non-loopback host with --no-project-env: the https rule is the target's, not the file's", async () => {
    const result = await run(["--no-project-env"], "http://deploy.example:8080/omega");
    expect(result.code).toBe(1);
    expect(result.err.join("\n")).toContain("https");
    expect(calls()).toHaveLength(0);
  });

  it("a request carrying values uses redirect: error, and a 3xx answer is refused with no value in the error", async () => {
    answer = () => new Response(null, { status: 307, headers: { location: `${BASE}/workspace/deployments` } });
    const result = await run();
    expect(result.code).toBe(1);
    expect(creates()).toHaveLength(1);
    expect(creates()[0]!.redirect).toBe("error");
    expect(calls()).toHaveLength(1);
    expectValueFree(result);
  });

  it("--env wins over a file key as a setting, and --secret wins as a name, each removed from secrets", async () => {
    const result = await run(["--env", "SYNTHETIC_ALPHA=flag-setting-1", "--secret", "SYNTHETIC_BETA"]);
    expect(result.code).toBe(0);
    const body = bodyOf(creates()[0]!);
    expect(Object.hasOwn(body, "secrets")).toBe(false);
    expect(body.env).toEqual({ SYNTHETIC_ALPHA: "flag-setting-1" });
    expect(body.secretRefs).toEqual(["SYNTHETIC_BETA"]);
    expect(result.err).toContain("overridden by flags: SYNTHETIC_ALPHA, SYNTHETIC_BETA (the flags' values are sent)");
    expectValueFree(result);
  });

  it("--secret for one file key leaves the other as a secret value", async () => {
    const result = await run(["--secret", "SYNTHETIC_BETA"]);
    const body = bodyOf(creates()[0]!);
    expect(body.secrets).toEqual({ SYNTHETIC_ALPHA: ALPHA });
    expect(body.secretRefs).toEqual(["SYNTHETIC_BETA"]);
    expect(result.err).toContain("overridden by flags: SYNTHETIC_BETA (the flags' values are sent)");
    expectValueFree(result);
  });

  it("--no-project-env reads and sends nothing from langgraph.json env", async () => {
    execFileSync("mkfifo", [path.join(root, "config/pipe.vars")]);
    writeLanggraph("config/pipe.vars");
    const result = await run(["--no-project-env"]);
    expect(result.code).toBe(0);
    const body = bodyOf(creates()[0]!);
    expect(Object.hasOwn(body, "secrets")).toBe(false);
    expect(body.env).toEqual({});
    expect(result.err.some((line) => line.startsWith("sending keys:"))).toBe(false);
  });

  it.each([
    ["an absolute path", () => { const file = path.join(path.dirname(root), "outside.vars"); writeFileSync(file, `SYNTHETIC_ALPHA=${ALPHA}\n`); return file; }],
    ["a path that climbs out with ..", () => { writeFileSync(path.join(path.dirname(root), "outside.vars"), `SYNTHETIC_ALPHA=${ALPHA}\n`); return "../outside.vars"; }],
    ["a symbolic link", () => { symlinkSync(path.join(root, "config/prod.vars"), path.join(root, "config/link.vars")); return "config/link.vars"; }],
    ["a directory", () => { mkdirSync(path.join(root, "config/dir.vars")); return "config/dir.vars"; }]
  ])("refuses %s as the env file, sends nothing and names no value", async (_label, make) => {
    writeLanggraph(make());
    const result = await run();
    expect(result.code).toBe(1);
    expect(calls()).toHaveLength(0);
    expectValueFree(result);
  });

  it("a variable name that is not a name is refused by count, naming neither it nor its value", async () => {
    writeFileSync(path.join(root, "config/prod.vars"), `bad-name=${ALPHA}\n`);
    const result = await run();
    expect(result.code).toBe(1);
    expect(calls()).toHaveLength(0);
    expect(result.err.join("\n")).not.toContain("bad-name");
    expectValueFree(result);
  });

  it("a failed create prints the keys that were sent with it, never values", async () => {
    answer = () => new Response("{}", { status: 500 });
    const result = await run();
    expect(result.code).toBe(1);
    const text = result.err.join("\n");
    expect(text).toContain("SYNTHETIC_ALPHA");
    expect(text).toContain("SYNTHETIC_BETA");
    expect(result.err.filter((line) => line.includes("secrets sent with the request")).length).toBe(1);
    expect(result.err.some((line) => line === "secrets sent with the request: SYNTHETIC_ALPHA, SYNTHETIC_BETA")).toBe(true);
    expectValueFree(result);
  });

  it("a failed create without secrets adds no keys line", async () => {
    answer = () => new Response("{}", { status: 500 });
    const result = await run(["--no-project-env"]);
    expect(result.code).toBe(1);
    expect(result.err.some((line) => line.includes("secrets sent with the request"))).toBe(false);
  });

  it("the create's Idempotency-Key is not derived from the values: it differs per run and no value reaches a header", async () => {
    await run();
    writeFileSync(path.join(root, "config/prod.vars"), `SYNTHETIC_ALPHA=${ALPHA}\nSYNTHETIC_BETA=${BETA}\n`);
    await run();
    const keys = creates().map((call) => call.headers["idempotency-key"]);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toMatch(/^omega-deploy-[0-9a-f]{40}$/);
    expect(keys[0]).not.toBe(keys[1]);
  });
});

/** The request's headers as a plain record (Headers.forEach, which the CLI's TypeScript lib types without dom.iterable). */
function headerRecord(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => { out[key] = value; });
  return out;
}
