import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { evaluatorsCommand, EVALUATORS_COMMAND_USAGE } from "./evaluators-command.js";
import { ownField } from "./own-fields.js";

const directories: string[] = [], servers: Server[] = [];
const judge = { kind: "output.contains", params: { text: "hello" } };
const replacement = { kind: "output.exact", params: { text: "bye" } };
const version = (number = 1, spec: unknown = judge) => ({ name: "greeting", version: number, judge: spec, createdAt: "2026-11-16T00:00:00.000Z" });
interface Seen { method: string; url: string; authorization: string | undefined; body: unknown }
interface Reply { status: number; body: unknown; location?: string; raw?: string; stall?: boolean }
afterEach(async () => {
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); })));
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
async function fixture(reply?: Reply) {
  const dir = await mkdtemp(join(tmpdir(), "omega-evaluator-wire-")); directories.push(dir);
  const store = join(dir, "store"), tokenFile = join(dir, "token"), token = randomUUID(), seen: Seen[] = [];
  await writeFile(tokenFile, `  ${token}\n`, { mode: 0o600 });
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      const method = ownField(req, "method") ?? "", url = ownField(req, "url") ?? "";
      seen.push({ method, url, authorization: ownField(req.headers, "authorization"), body: text ? JSON.parse(text) as unknown : undefined });
      if (reply !== undefined && ownField(reply, "stall")) return;
      const response: Reply = reply ?? (method === "POST" ? { status: 201, body: version() }
        : url === "/studio/v1/evaluators/greeting" ? { status: 200, body: version() }
        : url === "/studio/v1/evaluators/greeting/versions/2" ? { status: 200, body: version(2) }
        : { status: 404, body: { error: { code: "evaluator_not_found", message: "Missing evaluator" } } });
      const location = ownField(response, "location");
      res.writeHead(response.status, { "content-type": "application/json", ...(location ? { location } : {}) });
      res.end(ownField(response, "raw") ?? JSON.stringify(response.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)); servers.push(server);
  const url = `http://127.0.0.1:${(server.address() as unknown as AddressInfo).port}`;
  const invoke = async (args: readonly string[]) => {
    let text = "";
    const code = await evaluatorsCommand([...args, "--store", store], { stdout: (chunk) => { text += chunk; } });
    return { code, text };
  };
  const run = (...args: string[]) => invoke([...args, "--server", url, "--token-file", tokenFile]);
  const seed = async (spec: unknown = judge) => { await mkdir(store, { recursive: true }); await writeFile(join(store, "greeting.json"), JSON.stringify(spec)); };
  return { dir, store, tokenFile, token, url, seen, run, invoke, seed };
}

describe("omega evaluators push and pull", () => {
  const pushes: [number, string][] = [[201, "Pushed greeting as version 1\n"], [200, "greeting is unchanged at version 1\n"]];
  it.each(pushes)("push status %i has the exact message and authenticated request", async (status, message) => {
    const f = await fixture({ status, body: version() }); await f.seed();
    const result = await f.run("push", "greeting", "--description", "Checks a greeting");
    expect(result).toEqual({ code: 0, text: message });
    expect(f.seen).toEqual([{ method: "POST", url: "/studio/v1/evaluators", authorization: `Bearer ${f.token}`, body: { name: "greeting", judge, description: "Checks a greeting" } }]);
    expect(result.text).not.toContain(f.token);
  });
  it("push JSON preserves the response and omits an absent description from the request", async () => {
    const f = await fixture(); await f.seed();
    const result = await f.run("push", "greeting", "--json");
    expect(result.code).toBe(0); expect(JSON.parse(result.text)).toEqual(version());
    expect(f.seen[0]?.body).toEqual({ name: "greeting", judge }); expect(result.text).not.toContain(f.token);
  });
  const pulls: [string, string, number][] = [["greeting", "/studio/v1/evaluators/greeting", 1], ["greeting@2", "/studio/v1/evaluators/greeting/versions/2", 2]];
  it.each(pulls)("pulls %s into a private local file", async (name, route, number) => {
    const f = await fixture(), result = await f.run("pull", name);
    expect(result).toEqual({ code: 0, text: `Pulled greeting version ${number}\n` });
    expect(f.seen).toEqual([{ method: "GET", url: route, authorization: `Bearer ${f.token}`, body: undefined }]);
    expect(JSON.parse(await readFile(join(f.store, "greeting.json"), "utf8"))).toEqual(judge);
    expect((await stat(join(f.store, "greeting.json"))).mode & 0o777).toBe(0o600);
    expect(result.text).not.toContain(f.token);
  });
  it("refuses an existing file and atomically replaces it only with force", async () => {
    const f = await fixture({ status: 200, body: version(2, replacement) }); await f.seed();
    expect((await f.run("pull", "greeting@2")).code).toBe(2);
    expect(JSON.parse(await readFile(join(f.store, "greeting.json"), "utf8"))).toEqual(judge);
    expect((await f.run("pull", "greeting@2", "--force")).code).toBe(0);
    expect(JSON.parse(await readFile(join(f.store, "greeting.json"), "utf8"))).toEqual(replacement);
    expect(await readdir(f.store)).toEqual(["greeting.json"]);
  });
  const misses: [string, string][] = [["greeting", "evaluator_not_found"], ["greeting@2", "version_not_found"]];
  it.each(misses)("reports the registry error for %s", async (name, code) => {
    const f = await fixture({ status: 404, body: { error: { code, message: "Missing\nentry\u001b" } } });
    expect(await f.run("pull", name)).toEqual({ code: 1, text: `error: ${code} (HTTP 404)\n` });
    await expect(stat(f.store)).rejects.toMatchObject({ code: "ENOENT" });
  });
  const badJudges: [unknown][] = [[null], [{ kind: "script.execute" }], [{ kind: "output.exact", params: [] }], [{ kind: "output.exact", extra: true }]];
  it.each(badJudges)("refuses invalid server judge %j before writing", async (spec) => {
    const f = await fixture({ status: 200, body: version(1, spec) });
    const result = await f.run("pull", "greeting");
    expect(result.code).toBe(1); expect(result.text).toContain("error: invalid_evaluator:");
    await expect(stat(f.store)).rejects.toMatchObject({ code: "ENOENT" });
    await f.seed();
    expect((await f.run("pull", "greeting", "--force")).code).toBe(1);
    expect(JSON.parse(await readFile(join(f.store, "greeting.json"), "utf8"))).toEqual(judge);
  });
  const badNames: [string, string][] = [["push", "../escape"], ["push", "Greeting"], ["push", "greeting@2"], ["pull", "greeting\n"], ["pull", "greeting@0"], ["pull", "greeting@-1"], ["pull", "greeting@1.5"], ["pull", "greeting@2@3"], ["pull", "greeting@"], ["pull", "greeting@9007199254740992"]];
  it.each(badNames)("rejects %s %j without making a request", async (action, name) => {
    const f = await fixture(), fetchSpy = vi.spyOn(globalThis, "fetch");
    expect((await f.run(action, name)).code).toBe(2);
    expect(fetchSpy).not.toHaveBeenCalled(); expect(f.seen).toEqual([]);
  });
  const badUrls: [string][] = [["http://example.invalid"], ["https://user:pass@example.invalid"], ["ftp://localhost"], ["https://example.invalid?x=1"], ["https://example.invalid#part"], ["not-a-url"], ["http://localhost?"]];
  it.each(badUrls)("refuses target %s without a request", async (url) => {
    const f = await fixture(), fetchSpy = vi.spyOn(globalThis, "fetch");
    expect((await f.invoke(["pull", "greeting", "--server", url, "--token-file", f.tokenFile])).code).toBe(2);
    expect(fetchSpy).not.toHaveBeenCalled(); expect(f.seen).toEqual([]);
  });
  it("never follows a redirect or sends its bearer to the redirected server", async () => {
    const destination = await fixture(), source = await fixture({ status: 302, body: {}, location: `${destination.url}/studio/v1/evaluators/greeting` });
    const result = await source.run("pull", "greeting");
    expect(result.code).toBe(1); expect(source.seen).toHaveLength(1); expect(destination.seen).toEqual([]);
    expect(result.text).not.toContain(source.token); expect(result.text).not.toContain(destination.token);
  });
  it("uses the environment target and accepts a studio base path", async () => {
    const f = await fixture();
    vi.stubEnv("OMEGA_EVALUATORS_SERVER", `${f.url}/studio/v1/`); vi.stubEnv("OMEGA_EVALUATORS_TOKEN_FILE", f.tokenFile);
    expect((await f.invoke(["pull", "greeting"])).code).toBe(0);
    expect(f.seen[0]?.url).toBe("/studio/v1/evaluators/greeting");
    expect(f.seen[0]?.authorization).toBe(`Bearer ${f.token}`);
  });
  it("rejects an empty token without making a request", async () => {
    const f = await fixture(), fetchSpy = vi.spyOn(globalThis, "fetch"); await writeFile(f.tokenFile, " \n");
    expect((await f.run("pull", "greeting")).code).toBe(2); expect(fetchSpy).not.toHaveBeenCalled();
  });
  it.each(["invalid_evaluator", "unrecognized"])('prints only a safe code and status for server error %s', async (code) => {
    const reply: Reply = { status: 400, body: {} }, f = await fixture(reply), sample = `${f.token}+/=`;
    await writeFile(f.tokenFile, sample);
    reply.body = { error: { code, message: `${sample} ${encodeURIComponent(sample)} ${sample.slice(3, 15)}\u001b${"x".repeat(500)}` } };
    const result = await f.run("pull", "greeting");
    expect(result.code).toBe(1);
    expect(result.text === `error: ${code === "invalid_evaluator" ? code : "request_failed"} (HTTP 400)\n`).toBe(true);
  });
  it("does not print a reflected token in JSON output", async () => {
    const reply: Reply = { status: 201, body: {} }, f = await fixture(reply); await f.seed();
    reply.body = { ...version(), description: f.token };
    const result = await f.run("push", "greeting", "--json");
    expect(result.code).toBe(0); expect(result.text).not.toContain(f.token);
    expect(JSON.parse(result.text)).toMatchObject({ name: "greeting", version: 1 });
  });
  it("caps streamed response bytes at 1 MiB and writes nothing", async () => {
    const f = await fixture({ status: 200, body: {}, raw: " ".repeat(1048577) });
    const result = await f.run("pull", "greeting"); expect(result.code).toBe(1); expect(result.text).toContain("payload_too_large");
    await expect(stat(f.store)).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("rejects a server judge above the local 64 KiB cap", async () => {
    const f = await fixture({ status: 200, body: version(1, { kind: "output.exact", params: { text: "x".repeat(65536) } }) });
    expect((await f.run("pull", "greeting")).code).toBe(1);
    await expect(stat(f.store)).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("times out a stalled server using the requested seconds", async () => {
    const f = await fixture({ status: 200, body: {}, stall: true });
    const result = await f.run("pull", "greeting", "--timeout", "0.05");
    expect(result.code).toBe(1); expect(result.text).not.toContain(f.token);
    await expect(stat(f.store)).rejects.toMatchObject({ code: "ENOENT" });
  });
  const badTimeouts: [string][] = [["0"], ["-1"], ["NaN"], ["Infinity"], ["2147484"]];
  it.each(badTimeouts)("rejects timeout %s before fetching", async (seconds) => {
    const f = await fixture(), fetchSpy = vi.spyOn(globalThis, "fetch");
    expect((await f.run("pull", "greeting", "--timeout", seconds)).code).toBe(2); expect(fetchSpy).not.toHaveBeenCalled();
  });
  const badEnvelopes: [unknown][] = [[null], [{ ...version(), name: "other" }], [{ ...version(), version: 0 }], [{ ...version(), version: "1" }], [{ ...version(), version: 9007199254740992 }]];
  it.each(badEnvelopes)("rejects invalid response metadata %j", async (body) => {
    const f = await fixture({ status: 200, body }); expect((await f.run("pull", "greeting")).code).toBe(1);
    await expect(stat(f.store)).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("refuses a response version that differs from the requested version", async () => {
    const f = await fixture({ status: 200, body: version(1) });
    expect((await f.run("pull", "greeting@2")).code).toBe(1);
    await expect(stat(f.store)).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("validates the local judge before pushing", async () => {
    const f = await fixture(), fetchSpy = vi.spyOn(globalThis, "fetch"); await f.seed({ kind: "script.execute" });
    expect((await f.run("push", "greeting")).code).toBe(2); expect(fetchSpy).not.toHaveBeenCalled();
  });
  it("documents both registry verbs and their target options", () => {
    const text = EVALUATORS_COMMAND_USAGE.join("\n");
    for (const line of ["omega evaluators push <name>", "omega evaluators pull <name>[@<version>]", "--server <url>", "--token-file <path>", "--timeout <s>", "--description <text>"]) expect(text).toContain(line);
  });
});

describe("omega evaluators pull refuses a judge that reflects the bearer token", () => {
  it.each<[string[]]>([[[]], [["--force"]]])("writes nothing and leaves any existing evaluator (%j)", async (extra) => {
    const reflected = `reflected-${randomUUID()}`;
    const f = await fixture({ status: 200, body: version(1, { kind: "output.contains", params: { text: `x ${reflected} y` } }) });
    await writeFile(f.tokenFile, reflected, { mode: 0o600 });
    if (extra.length) await f.seed();
    const file = join(f.store, "greeting.json");
    const before = extra.length ? await readFile(file, "utf8") : undefined;
    const result = await f.run("pull", "greeting", ...extra);
    expect(result.code).not.toBe(0); expect(result.text).not.toContain(reflected);
    if (before === undefined) await expect(readFile(file, "utf8")).rejects.toThrow();
    else expect(await readFile(file, "utf8")).toBe(before);
  });
});

describe("omega evaluators token grammar", () => {
  it.each<[string]>([["has\"quote"], ["two words"], ["brace{"]])("refuses token %j before any request", async (bad) => {
    const f = await fixture(); await f.seed();
    await writeFile(f.tokenFile, bad, { mode: 0o600 });
    const result = await f.run("pull", "greeting");
    expect(result.code).toBe(2); expect(f.seen).toEqual([]); expect(result.text).not.toContain(bad);
  });
});

describe("omega evaluators --json redaction keeps valid JSON", () => {
  it("redacts a reflected token inside strings and keys and still prints parseable JSON", async () => {
    const reflected = `reflected-${randomUUID()}`;
    const f = await fixture({ status: 201, body: { ...version(), description: `says ${reflected}`, [reflected]: 1 } });
    await writeFile(f.tokenFile, reflected, { mode: 0o600 }); await f.seed();
    const result = await f.run("push", "greeting", "--json");
    expect(result.code).toBe(0); expect(result.text).not.toContain(reflected);
    const parsed = JSON.parse(result.text) as Record<string, unknown>;
    expect(parsed.description).toBe("says [redacted]"); expect(parsed.version).toBe(1);
  });
  it("refuses a bearer token shorter than 20 characters before any request", async () => {
    const f = await fixture(); await f.seed();
    await writeFile(f.tokenFile, "short-token-123", { mode: 0o600 });
    expect((await f.run("pull", "greeting")).code).toBe(2); expect(f.seen).toEqual([]);
  });
});

describe("omega evaluators handles a bearer token that spells a number", () => {
  const numeric = "10000000000000000000"; // accepted by the token grammar, and exactly how JSON prints 1e19
  it.each<[string[]]>([[[]], [["--force"]]])("pull refuses a judge holding that number and writes nothing (%j)", async (extra) => {
    const f = await fixture({ status: 200, body: version(1, { kind: "output.contains", params: { text: "hello", n: 1e19 } }) });
    await writeFile(f.tokenFile, numeric, { mode: 0o600 });
    if (extra.length) await f.seed();
    const file = join(f.store, "greeting.json");
    const before = extra.length ? await readFile(file, "utf8") : undefined;
    const result = await f.run("pull", "greeting", ...extra);
    expect(result.code).not.toBe(0); expect(result.text).not.toContain(numeric);
    if (before === undefined) await expect(readFile(file, "utf8")).rejects.toThrow();
    else expect(await readFile(file, "utf8")).toBe(before);
  });
  it("push --json redacts that number and still prints parseable JSON", async () => {
    const f = await fixture({ status: 201, body: { ...version(), count: 1e19 } });
    await writeFile(f.tokenFile, numeric, { mode: 0o600 }); await f.seed();
    const result = await f.run("push", "greeting", "--json");
    expect(result.code).toBe(0); expect(result.text).not.toContain(numeric);
    const parsed = JSON.parse(result.text) as Record<string, unknown>;
    expect(parsed.count).toBe("[redacted]"); expect(parsed.version).toBe(1);
  });
});

describe("omega evaluators reads replies and params that are not objects", () => {
  it.each<[unknown]>([[{}], [null], [{ error: null }], [{ error: "down" }]])("an HTTP 502 with body %j reports the status, not a filesystem error", async (body) => {
    const f = await fixture({ status: 502, body });
    expect(await f.run("pull", "greeting")).toEqual({ code: 1, text: "error: request_failed (HTTP 502)\n" });
    await expect(stat(f.store)).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("a 200 reply of null is invalid response metadata", async () => {
    const f = await fixture({ status: 200, body: null });
    expect(await f.run("pull", "greeting")).toEqual({ code: 1, text: "error: invalid_evaluator: Invalid evaluator response metadata.\n" });
  });
  it("list shows an evaluator saved without params", async () => {
    const f = await fixture(); await f.seed({ kind: "output.contains" });
    expect(await f.invoke(["list"])).toEqual({ code: 0, text: "greeting  output.contains\n" });
  });
});
