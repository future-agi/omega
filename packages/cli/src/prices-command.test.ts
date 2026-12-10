import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { captureProfileRequester, createProfile, profileHome, setActiveProfile, setProfileConnection } from "./chat/profiles.js";
import { ownField } from "./own-fields.js";
import { request } from "./runs-remote.js";

// Loaded per test, so a missing command fails each test by its own name.
async function pricesCommand(args: readonly string[], io: { stdout: (text: string) => void; stderr: (text: string) => void }): Promise<number> {
  const module = await import("./prices-command.js");
  return module.pricesCommand(args, io);
}

const directories: string[] = [], servers: Server[] = [];
let suiteRoot: string;
beforeAll(async () => {
  const root = fileURLToPath(new URL("../../../.omega/", import.meta.url));
  await mkdir(root, { recursive: true });
  suiteRoot = await mkdtemp(join(root, "prices-suite-"));
});
afterAll(async () => { await rm(suiteRoot, { recursive: true, force: true }); });
afterEach(async () => {
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  for (const server of servers.splice(0)) await new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); });
  for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true });
});

const profileToken = "profile-fixture-token-0123456789", envToken = "env-fixture-token-01234567890123", flagToken = "flag-fixture-token-0123456789012";
const builtIn = (model: string, input: number, output: number) => ({
  model, inputPerMillionUsd: input, outputPerMillionUsd: output, source: "built-in", asOf: "2026-10-01", url: "https://vendor.example/pricing"
});
const yours = (model: string, input: number, output: number) => ({
  model, inputPerMillionUsd: input, outputPerMillionUsd: output, source: "you", asOf: "2026-11-18T10:00:00.000Z", url: null
});
const TABLE = {
  prices: [builtIn("vertex:gemini-3.5-flash", 0.3, 2.5), yours("openai:gpt-test", 1.25, 10)],
  file: ".omega/studio/prices.json",
  problem: null
};
interface Reply { status?: number; body?: unknown; raw?: string; location?: string }
interface Seen { method: string; url: string; authorization: string | undefined; contentType: string | undefined; prefer: string | undefined; body: string }

async function fixture(replies: Partial<Record<"GET" | "PUT" | "DELETE" | "POST", Reply>> = {}) {
  const dir = await mkdtemp(join(suiteRoot, "case-")); directories.push(dir);
  vi.stubEnv("HOME", dir); vi.stubEnv("USERPROFILE", dir);
  vi.stubEnv("OMEGA_HOME", join(dir, "home")); vi.stubEnv("OMEGA_PROFILE", undefined);
  vi.stubEnv("OMEGA_PRICES_SERVER", undefined); vi.stubEnv("OMEGA_PRICES_TOKEN_FILE", undefined);
  createProfile({ name: "active" }); setActiveProfile(process.env, "active");
  const tokenFile = join(profileHome(), "token"), envFile = join(dir, "env-token"), flagFile = join(dir, "flag-token");
  await writeFile(tokenFile, profileToken, { mode: 0o600 });
  await writeFile(envFile, envToken, { mode: 0o644 }); await writeFile(flagFile, flagToken, { mode: 0o644 });
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const method = ownField(req, "method") ?? "", url = ownField(req, "url") ?? "";
      const header = (name: string) => Object.hasOwn(req.headers, name) ? String(ownField(req.headers, name)) : undefined;
      seen.push({ method, url, authorization: header("authorization"), contentType: header("content-type"), prefer: header("prefer"),
        body: Buffer.concat(chunks).toString("utf8") });
      const reply: Reply = (Object.hasOwn(replies, method) ? replies[method as keyof typeof replies] : undefined) ?? {};
      const location = Object.hasOwn(reply, "location") ? reply.location : undefined;
      res.writeHead(reply.status ?? 200, { "content-type": "application/json", ...(location ? { location } : {}) });
      res.end(reply.raw ?? JSON.stringify(Object.hasOwn(reply, "body") ? reply.body : TABLE));
    });
  });
  servers.push(server); await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requester = captureProfileRequester();
  const profile = (connection: { studioServer?: string; tokenFile?: string } = { studioServer: url, tokenFile }) =>
    setProfileConnection(process.env, "active", connection, requester);
  profile();
  const fetcher = vi.spyOn(globalThis, "fetch");
  const run = async (...args: string[]) => {
    let stdout = "", stderr = "";
    const code = await pricesCommand(args, { stdout: (chunk) => { stdout += chunk; }, stderr: (chunk) => { stderr += chunk; } });
    if (code !== 0) expect(stdout, "a failure leaves stdout empty").toBe("");
    return { code, stdout, stderr };
  };
  return { dir, url, tokenFile, envFile, flagFile, seen, run, profile, fetcher };
}

describe("omega prices: the connection is a matched pair, flags then environment then the active profile", () => {
  type Half = "none" | "pair" | "server" | "file";
  const halves: Half[] = ["none", "pair", "server", "file"];
  const cases = halves.flatMap((flags) => halves.map((environment) => [flags, environment] as const));
  it.each(cases)("flags %s, environment %s", async (flags, environment) => {
    const f = await fixture();
    const args = ["list", "--json"];
    if (flags === "pair" || flags === "server") args.push("--server", f.url);
    if (flags === "pair" || flags === "file") args.push("--token-file", f.flagFile);
    if (environment === "pair" || environment === "server") vi.stubEnv("OMEGA_PRICES_SERVER", f.url);
    if (environment === "pair" || environment === "file") vi.stubEnv("OMEGA_PRICES_TOKEN_FILE", f.envFile);
    const result = await f.run(...args);
    const tier = flags !== "none" ? flags : environment !== "none" ? environment : "profile";
    if (tier === "server" || tier === "file") {
      expect(result.code).toBe(2);
      expect(result.stderr).toMatch(/matched pairs/);
      expect(f.fetcher).not.toHaveBeenCalled();
      expect(f.seen).toEqual([]);
      return;
    }
    expect(result.code, result.stderr).toBe(0);
    const token = flags === "pair" ? flagToken : environment === "pair" ? envToken : profileToken;
    expect(f.seen.map((seen) => [seen.method, seen.url, seen.authorization])).toEqual([["GET", "/studio/v1/prices", `Bearer ${token}`]]);
  });

  it("names OMEGA_PRICES_SERVER and OMEGA_PRICES_TOKEN_FILE when no connection is set, before any request", async () => {
    const f = await fixture();
    f.profile({});
    const none = await f.run("list");
    expect(none.code).toBe(2);
    expect(none.stderr).toMatch(/OMEGA_PRICES_SERVER and OMEGA_PRICES_TOKEN_FILE/);
    expect(f.seen).toEqual([]);
  });

  it("help lists the three actions and the connection precedence, and sends nothing", async () => {
    const f = await fixture();
    const help = await f.run("--help");
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("omega prices list [--json]");
    expect(help.stdout).toContain("omega prices set <model> --input <usd> --output <usd>");
    expect(help.stdout).toContain("omega prices rm <model> --yes");
    expect(help.stdout).toContain("OMEGA_PRICES_SERVER and OMEGA_PRICES_TOKEN_FILE");
    expect(f.seen).toEqual([]);
  });
});

describe("omega prices list", () => {
  it("prints every row with its units, source, date and page, from one GET", async () => {
    const f = await fixture();
    const result = await f.run("list");
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toBe([
      "MODEL  INPUT USD/1M TOKENS  OUTPUT USD/1M TOKENS  SOURCE  AS OF  URL",
      "vertex:gemini-3.5-flash  0.3  2.5  built-in  2026-10-01  https://vendor.example/pricing",
      "openai:gpt-test  1.25  10  you  2026-11-18T10:00:00.000Z  -",
      "your prices: .omega/studio/prices.json",
      ""
    ].join("\n"));
    expect(f.seen.map((seen) => [seen.method, seen.url])).toEqual([["GET", "/studio/v1/prices"]]);
  });

  it("--json prints the table as the server sent it, as one line", async () => {
    const f = await fixture();
    const result = await f.run("list", "--json");
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(TABLE);
    expect(result.stdout.endsWith("\n") && result.stdout.split("\n").length).toBe(2);
  });

  it("says why your rows could not be read when the server reports a problem, and shows an empty table plainly", async () => {
    const f = await fixture({ GET: { body: { prices: [], file: null, problem: "prices.json is not valid JSON" } } });
    const result = await f.run("list");
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toBe("(no prices)\nyour prices could not be read: prices.json is not valid JSON\n");
  });

  it("refuses arguments and unknown options before any request", async () => {
    const f = await fixture();
    expect((await f.run("list", "extra")).code).toBe(2);
    expect((await f.run("list", "--input", "1")).code).toBe(2);
    expect((await f.run("show")).code).toBe(2);
    expect(f.seen).toEqual([]);
  });
});

describe("omega prices set", () => {
  it("sends ONE PUT with both rates as numbers to the encoded model path, and prints the stored price", async () => {
    const stored = { ...TABLE, prices: [...TABLE.prices, yours("vertex:gemini 3/pro", 1.5, 12)] };
    const f = await fixture({ PUT: { body: stored } });
    const result = await f.run("set", "--input", "1.5", "--output", "12", "--", "vertex:gemini 3/pro");
    expect(result.code, result.stderr).toBe(2);
    expect(f.seen).toEqual([]); // a model id with a space is refused, as the server would
    const good = await f.run("set", "vertex:gemini-3/pro", "--input", "1.5", "--output", "12");
    expect(good.code, good.stderr).toBe(1); // the server's answer has no row for that model
    const g = await fixture({ PUT: { body: { ...TABLE, prices: [...TABLE.prices, yours("vertex:gemini-3/pro", 1.5, 12)] } } });
    const ok = await g.run("set", "vertex:gemini-3/pro", "--input", "1.5", "--output", "12");
    expect(ok.code, ok.stderr).toBe(0);
    expect(g.seen.length).toBe(1);
    expect(g.seen[0]).toMatchObject({ method: "PUT", url: "/studio/v1/prices/vertex%3Agemini-3%2Fpro", contentType: "application/json", prefer: undefined });
    expect(JSON.parse(g.seen[0]!.body)).toEqual({ inputPerMillionUsd: 1.5, outputPerMillionUsd: 12 });
    expect(ok.stdout).toBe("vertex:gemini-3/pro  input 1.5  output 12 USD per 1M tokens  (you, 2026-11-18T10:00:00.000Z)\n");
  });

  it("--json prints the stored row", async () => {
    const f = await fixture({ PUT: { body: { ...TABLE, prices: [yours("m1", 0, 0)] } } });
    const result = await f.run("set", "m1", "--input", "0", "--output", "0", "--json");
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ price: yours("m1", 0, 0) });
  });

  it.each([
    ["no --input", ["set", "m1", "--output", "1"]],
    ["no --output", ["set", "m1", "--input", "1"]],
    ["no model", ["set", "--input", "1", "--output", "1"]],
    ["a negative rate", ["set", "m1", "--input", "-1", "--output", "1"]],
    ["a rate that is not a number", ["set", "m1", "--input", "abc", "--output", "1"]],
    ["an infinite rate", ["set", "m1", "--input", "Infinity", "--output", "1"]],
    ["NaN", ["set", "m1", "--input", "NaN", "--output", "1"]],
    ["hex", ["set", "m1", "--input", "0x10", "--output", "1"]],
    ["an exponent", ["set", "m1", "--input", "1e3", "--output", "1"]],
    ["a rate above 10000", ["set", "m1", "--input", "10000.01", "--output", "1"]],
    ["a trailing dot", ["set", "m1", "--input", "1.", "--output", "1"]],
    ["the model .", ["set", "--input", "1", "--output", "1", "--", "."]],
    ["the model ..", ["set", "--input", "1", "--output", "1", "--", ".."]],
    ["an empty model", ["set", "", "--input", "1", "--output", "1"]],
    ["a model of 201 characters", ["set", "m".repeat(201), "--input", "1", "--output", "1"]],
    ["a model with a control character", ["set", "m\u0001x", "--input", "1", "--output", "1"]],
    ["a model with a space", ["set", "a b", "--input", "1", "--output", "1"]],
    ["a repeated option", ["set", "m1", "--input", "1", "--input", "2", "--output", "1"]],
    ["--yes", ["set", "m1", "--input", "1", "--output", "1", "--yes"]]
  ])("refuses %s before any request", async (_name, args) => {
    const f = await fixture();
    const result = await f.run(...args);
    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(/^error: invalid_request: /);
    expect(f.fetcher).not.toHaveBeenCalled();
    expect(f.seen).toEqual([]);
  });

  it("accepts the bounds 0 and 10000 and a model of 200 characters", async () => {
    const model = "m".repeat(200);
    const f = await fixture({ PUT: { body: { ...TABLE, prices: [yours(model, 0, 10000)] } } });
    const result = await f.run("set", model, "--input", "0", "--output", "10000");
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(f.seen[0]!.body)).toEqual({ inputPerMillionUsd: 0, outputPerMillionUsd: 10000 });
  });

  it("names the unreadable prices file on a 409, and does not retry", async () => {
    const f = await fixture({ PUT: { status: 409, body: { error: { code: "prices_file_invalid" } } } });
    const result = await f.run("set", "m1", "--input", "1", "--output", "1");
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/prices file could not be read/);
    expect(f.seen.map((seen) => seen.method)).toEqual(["PUT"]);
  });
});

describe("omega prices rm", () => {
  it("without --yes exits 2 and sends nothing", async () => {
    const f = await fixture();
    const result = await f.run("rm", "m1");
    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(/--yes/);
    expect(f.fetcher).not.toHaveBeenCalled();
    expect(f.seen).toEqual([]);
  });

  it("with --yes sends ONE DELETE with no body to the encoded model path", async () => {
    const f = await fixture({ DELETE: { body: { ...TABLE, prices: [builtIn("vertex:gemini-3.5-flash", 0.3, 2.5)] } } });
    const result = await f.run("rm", "openai:gpt-test", "--yes");
    expect(result.code, result.stderr).toBe(0);
    expect(f.seen.length).toBe(1);
    expect(f.seen[0]).toMatchObject({ method: "DELETE", url: "/studio/v1/prices/openai%3Agpt-test", contentType: undefined, prefer: undefined, body: "" });
    expect(result.stdout).toBe("removed your price for openai:gpt-test\n");
  });

  it("says when a built-in price applies again, and --json prints it", async () => {
    const f = await fixture({ DELETE: { body: TABLE } });
    const human = await f.run("rm", "vertex:gemini-3.5-flash", "--yes");
    expect(human.code, human.stderr).toBe(0);
    expect(human.stdout).toBe("removed your price for vertex:gemini-3.5-flash; the built-in price applies again: input 0.3  output 2.5 USD per 1M tokens\n");
    const json = await f.run("rm", "vertex:gemini-3.5-flash", "--yes", "--json");
    expect(JSON.parse(json.stdout)).toEqual({ removed: "vertex:gemini-3.5-flash", price: builtIn("vertex:gemini-3.5-flash", 0.3, 2.5) });
  });

  it("a 404 exits 1 with \"no price for that model\"", async () => {
    const f = await fixture({ DELETE: { status: 404, body: { error: { code: "not_found" } } } });
    const result = await f.run("rm", "m1", "--yes");
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/no price for that model/);
    expect(f.seen.map((seen) => seen.method)).toEqual(["DELETE"]);
  });

  it("refuses the model ids . and .., and a missing model, before any request", async () => {
    const f = await fixture();
    for (const args of [["rm", "--yes", "--", "."], ["rm", "--yes", "--", ".."], ["rm", "--yes"], ["rm", "a", "b", "--yes"]]) {
      expect((await f.run(...args)).code).toBe(2);
    }
    expect(f.seen).toEqual([]);
  });
});

describe("omega prices: responses and masking", () => {
  it.each([
    ["no prices list", { file: null, problem: null }],
    ["a row without a model", { ...TABLE, prices: [{ ...builtIn("x", 1, 1), model: "" }] }],
    ["a negative rate", { ...TABLE, prices: [builtIn("x", -1, 1)] }],
    ["a rate that is a string", { ...TABLE, prices: [{ ...builtIn("x", 1, 1), outputPerMillionUsd: "1" }] }],
    ["an unknown source", { ...TABLE, prices: [{ ...builtIn("x", 1, 1), source: "vendor" }] }],
    ["a file that is a number", { ...TABLE, file: 3 }],
    ["a list", []]
  ])("refuses a table with %s (exit 1, invalid_response)", async (_name, body) => {
    const f = await fixture({ GET: { body } });
    const result = await f.run("list");
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/^error: invalid_response: /);
  });

  it("refuses a redirect, and a body that is not JSON, without printing anything", async () => {
    const f = await fixture({ GET: { status: 302, location: "https://elsewhere.invalid/" } });
    const redirect = await f.run("list");
    expect(redirect.code).toBe(1); expect(redirect.stderr).toMatch(/redirects are refused/);
    const g = await fixture({ GET: { raw: "not json" } });
    expect((await g.run("list")).code).toBe(1);
  });

  it("masks the bearer token wherever the server echoes it", async () => {
    const f = await fixture({ GET: { body: { ...TABLE, prices: [{ ...builtIn("m1", 1, 1), url: `https://x.example/?t=${profileToken}` }], problem: `bad ${profileToken}` } } });
    for (const args of [["list"], ["list", "--json"]]) {
      const result = await f.run(...args);
      expect(result.code, result.stderr).toBe(0);
      expect(result.stdout).not.toContain(profileToken);
      expect(result.stdout).toContain("[redacted]");
    }
  });
});

describe("request(): a PUT or DELETE method, with every existing caller unchanged", () => {
  async function capture(call: (url: URL) => Promise<unknown>): Promise<{ method: string | undefined; headers: Record<string, string>; body: unknown }> {
    let init: RequestInit | undefined;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, given) => {
      init = given;
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    });
    await call(new URL("http://127.0.0.1:9/studio/v1/x"));
    return { method: init?.method, headers: { ...(init?.headers as Record<string, string>) }, body: init?.body };
  }
  const token = "fixture-token-0123456789abcdef";

  it("a GET is sent exactly as before", async () => {
    expect(await capture((url) => request(url, token))).toEqual({
      method: "GET", headers: { authorization: `Bearer ${token}`, accept: "application/json" }, body: undefined
    });
  });

  it("a background POST is sent exactly as before", async () => {
    expect(await capture((url) => request(url, token, { body: "{}", idempotencyKey: "k1" }))).toEqual({
      method: "POST", body: "{}",
      headers: { authorization: `Bearer ${token}`, accept: "application/json", "content-type": "application/json", prefer: "respond-async", "idempotency-key": "k1" }
    });
  });

  it("a read POST is sent exactly as before", async () => {
    expect(await capture((url) => request(url, token, { body: "{}", respondAsync: false }))).toEqual({
      method: "POST", body: "{}", headers: { authorization: `Bearer ${token}`, accept: "application/json", "content-type": "application/json" }
    });
  });

  it("a PUT carries its JSON body without asking for a background answer", async () => {
    expect(await capture((url) => request(url, token, { method: "PUT", body: "{\"a\":1}" }))).toEqual({
      method: "PUT", body: "{\"a\":1}", headers: { authorization: `Bearer ${token}`, accept: "application/json", "content-type": "application/json" }
    });
  });

  it("a DELETE has no body and no content type", async () => {
    expect(await capture((url) => request(url, token, { method: "DELETE" }))).toEqual({
      method: "DELETE", body: undefined, headers: { authorization: `Bearer ${token}`, accept: "application/json" }
    });
  });

  it("a PUT or DELETE accepts only 200: a 202 is refused with its status", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("{}", { status: 202 }));
    for (const method of ["PUT", "DELETE"] as const) {
      const failure = await request(new URL("http://127.0.0.1:9/x"), token, { method, noun: "Price", ...(method === "PUT" ? { body: "{}" } : {}) })
        .then(() => undefined, (error: unknown) => error);
      expect(failure).toMatchObject({ status: 202, message: "Price request failed: the server answered HTTP 202." });
    }
  });
});
