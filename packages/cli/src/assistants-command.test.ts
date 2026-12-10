import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { captureProfileRequester, createProfile, profileHome, setActiveProfile, setProfileConnection } from "./chat/profiles.js";
import { ownField } from "./own-fields.js";

// Loaded per test, so a missing command fails each test by its own name.
async function assistantsCommand(args: readonly string[], io: { stdout: (text: string) => void; stderr: (text: string) => void }): Promise<number> {
  const module = await import("./assistants-command.js");
  return module.assistantsCommand(args, io);
}

const directories: string[] = [], servers: Server[] = [];
let suiteRoot: string;
beforeAll(async () => {
  const root = fileURLToPath(new URL("../../../.omega/", import.meta.url));
  await mkdir(root, { recursive: true });
  suiteRoot = await mkdtemp(join(root, "assistants-suite-"));
});
afterAll(async () => { await rm(suiteRoot, { recursive: true, force: true }); });
afterEach(async () => {
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  for (const server of servers.splice(0)) await new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); });
  for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true });
});

const profileToken = "profile-fixture-token-0123456789", envToken = "env-fixture-token-01234567890123", flagToken = "flag-fixture-token-0123456789012";
/** An assistant whose active version (2 when `older` is given, else 1) holds `metadata`. */
function assistant(id: string, entryId: string, name: string, metadata: Record<string, unknown>, extra: Record<string, unknown> = {}, older?: Record<string, unknown>) {
  const versions = older === undefined
    ? [{ version: 1, config: { metadata }, createdAt: "2026-11-01T00:00:00.000Z" }]
    : [{ version: 1, config: { metadata: older }, createdAt: "2026-11-01T00:00:00.000Z" }, { version: 2, config: { metadata }, createdAt: "2026-11-02T00:00:00.000Z" }];
  return {
    id, entryId, name, description: null, activeVersion: versions.length, latestVersion: versions.length, default: false,
    createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-01T00:00:00.000Z", versions, ...extra
  };
}
const SUPPORT = [
  assistant("a-3", "support", "Support triage", { tier: "gold", region: { country: "IN", city: "Pune" } }, { default: true, createdAt: "2026-11-03T00:00:00.000Z", updatedAt: "2026-11-05T00:00:00.000Z" }),
  assistant("a-1", "support", "Support escalations", { tier: "silver", tags: ["a", "b"] }, { createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-06T00:00:00.000Z" }),
  assistant("a-5", "support", "support night shift", { tier: "gold" }, { createdAt: "2026-11-03T00:00:00.000Z", updatedAt: "2026-11-04T00:00:00.000Z" }, { tier: "bronze" })
];
const BILLING = [
  assistant("a-2", "billing", "Billing refunds", { tier: "gold", region: { city: "Pune", country: "IN" } }, { createdAt: "2026-11-02T00:00:00.000Z", updatedAt: "2026-11-02T00:00:00.000Z" }),
  assistant("a-4", "billing", "Billing disputes", { tier: "bronze" }, { createdAt: "2026-11-04T00:00:00.000Z", updatedAt: "2026-11-01T00:00:00.000Z" }, { tier: "gold" })
];
const catalog = (entryId: string, presets: unknown[]) => ({ protocol: "omega-studio-presets/v1", entryId, defaultPresetId: null, presets, options: {} });
type Routes = Record<string, { status?: number; body?: unknown; raw?: string; location?: string }>;
const ROUTES: Routes = {
  "/studio/v1/entries": { body: { entries: [{ id: "support", name: "Support" }, { id: "billing", name: "Billing" }] } },
  "/studio/v1/entries/support/presets": { body: catalog("support", SUPPORT) },
  "/studio/v1/entries/billing/presets": { body: catalog("billing", BILLING) }
};

async function fixture(overrides: Routes = {}) {
  const routes: Routes = { ...ROUTES, ...overrides };
  const dir = await mkdtemp(join(suiteRoot, "case-")); directories.push(dir);
  vi.stubEnv("HOME", dir); vi.stubEnv("USERPROFILE", dir);
  vi.stubEnv("OMEGA_HOME", join(dir, "home")); vi.stubEnv("OMEGA_PROFILE", undefined);
  vi.stubEnv("OMEGA_ASSISTANTS_SERVER", undefined); vi.stubEnv("OMEGA_ASSISTANTS_TOKEN_FILE", undefined);
  createProfile({ name: "active" }); setActiveProfile(process.env, "active");
  const tokenFile = join(profileHome(), "token"), envFile = join(dir, "env-token"), flagFile = join(dir, "flag-token");
  await writeFile(tokenFile, profileToken, { mode: 0o600 });
  await writeFile(envFile, envToken, { mode: 0o644 }); await writeFile(flagFile, flagToken, { mode: 0o644 });
  const seen: { method: string; url: string; authorization: string | undefined }[] = [];
  const server = createServer((req, res) => {
    const method = ownField(req, "method") ?? "", url = ownField(req, "url") ?? "";
    const authorization = Object.hasOwn(req.headers, "authorization") ? ownField(req.headers, "authorization") : undefined;
    seen.push({ method, url, authorization });
    const reply = Object.hasOwn(routes, url) ? routes[url]! : { status: 404, body: { error: { code: "not_found" } } };
    res.writeHead(reply.status ?? 200, { "content-type": "application/json", ...(reply.location ? { location: reply.location } : {}) });
    res.end(reply.raw ?? JSON.stringify(Object.hasOwn(reply, "body") ? reply.body : null));
  });
  servers.push(server); await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requester = captureProfileRequester();
  const profile = (connection: { studioServer?: string; tokenFile?: string } = { studioServer: url, tokenFile }) =>
    setProfileConnection(process.env, "active", connection, requester);
  profile();
  const fetcher = vi.spyOn(globalThis, "fetch");
  const run = async (...args: string[]) => {
    let stdout = "", stderr = "";
    const code = await assistantsCommand(args, { stdout: (chunk) => { stdout += chunk; }, stderr: (chunk) => { stderr += chunk; } });
    if (code !== 0) expect(stdout, "a failure leaves stdout empty").toBe("");
    return { code, stdout, stderr };
  };
  const ids = async (...args: string[]) => {
    const result = await run(...args, "--json");
    expect(result.code, result.stderr).toBe(0);
    return (JSON.parse(result.stdout) as { assistants: { id: string }[] }).assistants.map((item) => item.id);
  };
  return { dir, url, tokenFile, envFile, flagFile, seen, run, ids, profile, fetcher };
}
const ALL_READS = ["/studio/v1/entries", "/studio/v1/entries/support/presets", "/studio/v1/entries/billing/presets"];

describe("omega assistants: the connection is a matched pair, flags then environment then the active profile", () => {
  type Half = "none" | "pair" | "server" | "file";
  const halves: Half[] = ["none", "pair", "server", "file"];
  const cases = halves.flatMap((flags) => halves.map((environment) => [flags, environment] as const));
  it.each(cases)("flags %s, environment %s", async (flags, environment) => {
    const f = await fixture();
    const args = ["count", "--entry", "billing"];
    if (flags === "pair" || flags === "server") args.push("--server", f.url);
    if (flags === "pair" || flags === "file") args.push("--token-file", f.flagFile);
    if (environment === "pair" || environment === "server") vi.stubEnv("OMEGA_ASSISTANTS_SERVER", f.url);
    if (environment === "pair" || environment === "file") vi.stubEnv("OMEGA_ASSISTANTS_TOKEN_FILE", f.envFile);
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
    expect(result.stdout).toBe("2\n");
    const token = flags === "pair" ? flagToken : environment === "pair" ? envToken : profileToken;
    expect(f.seen.map((request) => request.authorization)).toEqual([`Bearer ${token}`]);
  });

  it("refuses a profile with only one half, and no connection at all, before any request", async () => {
    const f = await fixture();
    f.profile({ studioServer: f.url });
    expect((await f.run("list")).code).toBe(2);
    f.profile({ tokenFile: f.tokenFile });
    expect((await f.run("list")).code).toBe(2);
    f.profile({});
    const none = await f.run("list");
    expect(none.code).toBe(2); expect(none.stderr).toMatch(/OMEGA_ASSISTANTS_SERVER and OMEGA_ASSISTANTS_TOKEN_FILE/);
    expect(f.seen).toEqual([]);
  });

  it("refuses a server URL the parser would repair, plain HTTP off loopback, and a short token, before any request", async () => {
    const f = await fixture();
    for (const server of ["http://127.0.0.1\\@evil.invalid", "http://0x7f.0.0.1", "http://127.0.0.1:", "http://example.invalid", "https://exa%6Dple.invalid"]) {
      const result = await f.run("list", "--server", server, "--token-file", f.flagFile);
      expect(result.code, server).toBe(2); expect(result.stderr, server).toMatch(/server/i);
    }
    const short = join(f.dir, "short"); await writeFile(short, "too-short");
    expect((await f.run("list", "--server", f.url, "--token-file", short)).code).toBe(2);
    expect(f.fetcher).not.toHaveBeenCalled();
  });

  it("refuses a redirect on any read", async () => {
    const f = await fixture({ "/studio/v1/entries/billing/presets": { status: 307, location: "http://127.0.0.1:9/x" } });
    const result = await f.run("list");
    expect(result.code).toBe(1); expect(result.stderr).toMatch(/redirects are refused/);
    expect(f.seen.map((request) => request.url)).toEqual(ALL_READS);
  });
});

describe("omega assistants: an unreadable flag or environment token file is a usage error", () => {
  const kinds = ["missing", "directory", "not a directory"] as const;
  const cases = (["flag", "environment"] as const).flatMap((source) => kinds.map((kind) => [source, kind] as const));
  it.each(cases)("%s token file that is %s exits 2 naming its source, never the path, with no request", async (source, kind) => {
    const f = await fixture();
    const file = kind === "missing" ? join(f.dir, "absent-token") : kind === "directory" ? f.dir : join(f.flagFile, "child");
    const args = ["list"];
    if (source === "flag") args.push("--server", f.url, "--token-file", file);
    else { vi.stubEnv("OMEGA_ASSISTANTS_SERVER", f.url); vi.stubEnv("OMEGA_ASSISTANTS_TOKEN_FILE", file); }
    const result = await f.run(...args);
    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(`error: invalid_request: Cannot read the token file named by ${source === "flag" ? "--token-file" : "OMEGA_ASSISTANTS_TOKEN_FILE"}.\n`);
    expect(result.stderr.includes(f.dir)).toBe(false);
    expect(f.fetcher).not.toHaveBeenCalled();
    expect(f.seen).toEqual([]);
  });
});

describe("omega assistants list", () => {
  it("reads the entry list, then each entry's catalog in order, and prints a table", async () => {
    const f = await fixture();
    const result = await f.run("list");
    expect(result.code, result.stderr).toBe(0);
    expect(f.seen.map((request) => `${request.method} ${request.url}`)).toEqual(ALL_READS.map((path) => `GET ${path}`));
    expect(result.stdout).toBe([
      "ID  ENTRY  NAME  VERSION  DEFAULT",
      "a-3  support  Support triage  1  default",
      "a-1  support  Support escalations  1  -",
      "a-5  support  support night shift  2  -",
      "a-2  billing  Billing refunds  1  -",
      "a-4  billing  Billing disputes  2  -",
      ""
    ].join("\n"));
  });

  it("reads one entry's catalog with --entry, encoding the id as one path segment", async () => {
    const f = await fixture({ "/studio/v1/entries/a%2Fb%20c/presets": { body: catalog("a/b c", []) } });
    expect(await f.ids("list", "--entry", "billing")).toEqual(["a-2", "a-4"]);
    expect((await f.run("list", "--entry", "a/b c")).stdout).toBe("(no assistants)\n");
    expect(f.seen.map((request) => request.url)).toEqual(["/studio/v1/entries/billing/presets", "/studio/v1/entries/a%2Fb%20c/presets"]);
    for (const entry of [".", ".."]) expect((await f.run("list", "--entry", entry)).code).toBe(2);
    expect(f.seen.length).toBe(2);
  });

  it("prints the assistants as one JSON line with --json, without their versions", async () => {
    const f = await fixture();
    const result = await f.run("list", "--entry", "support", "--json");
    const answer = JSON.parse(result.stdout) as { assistants: Record<string, unknown>[] };
    expect(answer.assistants[0]).toEqual({
      id: "a-3", entryId: "support", name: "Support triage", description: null, activeVersion: 1, latestVersion: 1, default: true,
      createdAt: "2026-11-03T00:00:00.000Z", updatedAt: "2026-11-05T00:00:00.000Z"
    });
  });

  it("refuses options list does not take", async () => {
    const f = await fixture();
    for (const args of [["list", "--name", "x"], ["list", "--limit", "1"], ["list", "--sort-by", "id"], ["list", "x"], ["show", "a-1"]]) {
      const result = await f.run(...args);
      expect(result.code, args.join(" ")).toBe(2); expect(result.stderr).toMatch(/^error: invalid_request: /);
    }
    expect(f.seen).toEqual([]);
  });
});

describe("omega assistants search and count: the server has no search, so the CLI reads every catalog", () => {
  it("filters by a case-sensitive part of the name", async () => {
    const f = await fixture();
    expect(await f.ids("search", "--name", "Support")).toEqual(["a-3", "a-1"]);
    expect(await f.ids("search", "--name", "support")).toEqual(["a-5"]);
    expect(await f.ids("search", "--name", "ing ")).toEqual(["a-2", "a-4"]);
    expect((await f.run("count", "--name", "Billing")).stdout).toBe("2\n");
  });

  it("filters by metadata: each key equals, as JSON, the active version's config.metadata key", async () => {
    const f = await fixture();
    expect(await f.ids("search", "--metadata", "{\"tier\":\"gold\"}")).toEqual(["a-3", "a-5", "a-2"]);
    expect(await f.ids("search", "--metadata", "{\"region\":{\"country\":\"IN\",\"city\":\"Pune\"}}")).toEqual(["a-3", "a-2"]);
    expect(await f.ids("search", "--metadata", "{\"region\":{\"country\":\"IN\"}}")).toEqual([]);
    expect(await f.ids("search", "--metadata", "{\"tags\":[\"a\",\"b\"]}")).toEqual(["a-1"]);
    expect(await f.ids("search", "--metadata", "{\"tags\":[\"b\",\"a\"]}")).toEqual([]);
    expect(await f.ids("search", "--metadata", "{\"tier\":\"bronze\"}")).toEqual(["a-4"]);
    expect(await f.ids("search", "--metadata", "{\"missing\":null}")).toEqual([]);
    expect(await f.ids("search", "--metadata", "{}")).toEqual(["a-3", "a-1", "a-5", "a-2", "a-4"]);
    expect((await f.run("count", "--metadata", "{\"tier\":\"gold\"}", "--entry", "billing", "--json")).stdout).toBe("{\"count\":1}\n");
    expect(await f.ids("search", "--metadata", "{\"tier\":\"gold\"}", "--name", "Support")).toEqual(["a-3"]);
  });

  it("refuses --metadata that is not a JSON object, before any request", async () => {
    const f = await fixture();
    for (const value of ["tier=gold", "[]", "\"gold\"", "null", "1", "{\"tier\":"]) {
      const result = await f.run("search", "--metadata", value);
      expect(result.code, value).toBe(2); expect(result.stderr).toMatch(/metadata/);
      expect((await f.run("count", "--metadata", value)).code, value).toBe(2);
    }
    expect(f.seen).toEqual([]);
  });

  it("sorts stably by id, entry, name, created or updated, ascending by default", async () => {
    const f = await fixture();
    expect(await f.ids("search", "--sort-by", "id")).toEqual(["a-1", "a-2", "a-3", "a-4", "a-5"]);
    expect(await f.ids("search", "--sort-by", "id", "--sort-order", "desc")).toEqual(["a-5", "a-4", "a-3", "a-2", "a-1"]);
    expect(await f.ids("search", "--sort-by", "entry")).toEqual(["a-2", "a-4", "a-3", "a-1", "a-5"]);
    expect(await f.ids("search", "--sort-by", "entry", "--sort-order", "desc")).toEqual(["a-3", "a-1", "a-5", "a-2", "a-4"]);
    expect(await f.ids("search", "--sort-by", "name")).toEqual(["a-4", "a-2", "a-1", "a-3", "a-5"]);
    // a-3 and a-5 were created at the same time: the tie keeps catalog order, both ways.
    expect(await f.ids("search", "--sort-by", "created")).toEqual(["a-1", "a-2", "a-3", "a-5", "a-4"]);
    expect(await f.ids("search", "--sort-by", "created", "--sort-order", "desc")).toEqual(["a-4", "a-3", "a-5", "a-2", "a-1"]);
    expect(await f.ids("search", "--sort-by", "updated", "--sort-order", "asc")).toEqual(["a-4", "a-2", "a-5", "a-3", "a-1"]);
    // Without --sort-by the order is the server's.
    expect(await f.ids("search", "--sort-order", "desc")).toEqual(["a-3", "a-1", "a-5", "a-2", "a-4"]);
  });

  it("sorts before paging: limit 1 to 1000 (default 10), offset 0 or more (default 0)", async () => {
    const many = Array.from({ length: 14 }, (_, index) => assistant(`m-${String(13 - index).padStart(2, "0")}`, "support", `Many ${index}`, {}));
    const f = await fixture({ "/studio/v1/entries/support/presets": { body: catalog("support", many) } });
    expect(await f.ids("search", "--entry", "support")).toEqual(many.slice(0, 10).map((item) => item.id));
    expect(await f.ids("search", "--entry", "support", "--sort-by", "id", "--limit", "3", "--offset", "2")).toEqual(["m-02", "m-03", "m-04"]);
    expect(await f.ids("search", "--entry", "support", "--limit", "1000")).toHaveLength(14);
    expect(await f.ids("search", "--entry", "support", "--offset", "14")).toEqual([]);
    expect((await f.run("count", "--entry", "support")).stdout).toBe("14\n");
  });

  it("refuses invalid filters, sorts and paging before any request", async () => {
    const f = await fixture();
    const invalid = [
      ["search", "--limit", "0"], ["search", "--limit", "1001"], ["search", "--limit", "2.0"], ["search", "--offset", "-1"],
      ["search", "--offset", "x"], ["search", "--sort-by", "created_at"], ["search", "--sort-by", "ID"], ["search", "--sort-order", "up"],
      ["search", "--entry", ""], ["search", "--entry", ".."], ["search", "--name", ""], ["count", "--sort-by", "id"],
      ["count", "--limit", "1"], ["count", "--offset", "0"], ["search", "--name"], ["search", "--name", "a", "--name", "b"], ["count", "extra"]
    ];
    for (const args of invalid) {
      const result = await f.run(...args);
      expect(result.code, args.join(" ")).toBe(2); expect(result.stderr, args.join(" ")).toMatch(/^error: invalid_request: /);
    }
    expect(f.fetcher).not.toHaveBeenCalled();
    expect(f.seen).toEqual([]);
  });

  it("fails the whole command when any read fails, with no retries", async () => {
    const f = await fixture({ "/studio/v1/entries/support/presets": { status: 503, body: { error: { code: "unavailable" } } } });
    const result = await f.run("count");
    expect(result.code).toBe(1); expect(result.stderr).toMatch(/^error: request_failed: /);
    expect(f.seen.map((request) => request.url)).toEqual(ALL_READS.slice(0, 2));
    const late = await fixture({ "/studio/v1/entries/billing/presets": { raw: "{" } });
    expect((await late.run("search", "--json")).code).toBe(1);
    expect(late.seen.map((request) => request.url)).toEqual(ALL_READS);
  });

  it("reads exactly one catalog with --entry, and every catalog without it", async () => {
    const f = await fixture();
    await f.run("count", "--entry", "support");
    expect(f.seen.map((request) => request.url)).toEqual(["/studio/v1/entries/support/presets"]);
    await f.run("search", "--name", "x");
    expect(f.seen.map((request) => request.url).slice(1)).toEqual(ALL_READS);
  });
});

describe("omega assistants: at most 1000 entries are read without --entry", () => {
  const entries = (count: number) => Array.from({ length: count }, (_, i) => ({ id: `e-${i}`, name: `Entry ${i}` }));
  const presetRoutes = (count: number): Routes => Object.fromEntries(entries(count).map(({ id }) => [`/studio/v1/entries/${id}/presets`, { body: catalog(id, []) }]));

  it("reads every catalog of a 1000-entry list", async () => {
    const f = await fixture({ "/studio/v1/entries": { body: { entries: entries(1000) } }, ...presetRoutes(1000) });
    const result = await f.run("count");
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toBe("0\n");
    expect(f.seen.length).toBe(1001);
    expect(f.seen.at(-1)?.url).toBe("/studio/v1/entries/e-999/presets");
  }, 60_000);

  it("refuses a 1001-entry list as an invalid response before any catalog read", async () => {
    const f = await fixture({ "/studio/v1/entries": { body: { entries: entries(1001) } }, ...presetRoutes(1001) });
    for (const action of ["list", "search", "count"]) {
      f.seen.length = 0;
      const result = await f.run(action);
      expect(result.code, action).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe("error: invalid_response: GET /studio/v1/entries answered more than 1000 entries; pass --entry to read one.\n");
      expect(f.seen.map((request) => request.url)).toEqual(["/studio/v1/entries"]);
    }
  });

  it("does not apply the cap with --entry: one catalog request, however long the server's list", async () => {
    const f = await fixture({ "/studio/v1/entries": { body: { entries: entries(5000) } } });
    const result = await f.run("count", "--entry", "billing");
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toBe("2\n");
    expect(f.seen.map((request) => request.url)).toEqual(["/studio/v1/entries/billing/presets"]);
  });
});

describe("omega assistants: responses are checked and output is masked", () => {
  it.each([
    ["an entry list that is not an array", { "/studio/v1/entries": { body: { entries: {} } } }, /GET \/studio\/v1\/entries answered without a list of entries/],
    ["an entry with no id", { "/studio/v1/entries": { body: { entries: [{ name: "x" }] } } }, /GET \/studio\/v1\/entries answered without a list of entries/],
    ["an entry id of '..'", { "/studio/v1/entries": { body: { entries: [{ id: ".." }] } } }, /GET \/studio\/v1\/entries answered without a list of entries/],
    ["a catalog with no presets", { "/studio/v1/entries/billing/presets": { body: { entryId: "billing" } } }, /GET \/studio\/v1\/entries\/billing\/presets answered without a list of assistants/],
    ["an assistant with no id", { "/studio/v1/entries/billing/presets": { body: catalog("billing", [{ ...BILLING[0], id: "" }]) } }, /without a list of assistants/],
    ["an assistant with a numeric name", { "/studio/v1/entries/billing/presets": { body: catalog("billing", [{ ...BILLING[0], name: 3 }]) } }, /without a list of assistants/],
    ["an assistant with no versions", { "/studio/v1/entries/billing/presets": { body: catalog("billing", [{ ...BILLING[0], versions: null }]) } }, /without a list of assistants/],
    ["an assistant with a text activeVersion", { "/studio/v1/entries/billing/presets": { body: catalog("billing", [{ ...BILLING[0], activeVersion: "1" }]) } }, /without a list of assistants/]
  ] as const)("exits 1 with an invalid response line for %s", async (_kind, routes, message) => {
    const f = await fixture(routes as unknown as Routes);
    for (const args of [["list"], ["search", "--json"], ["count"]]) {
      const result = await f.run(...args);
      expect(result.code, args.join(" ")).toBe(1);
      expect(result.stderr).toMatch(/^error: invalid_response: /); expect(result.stderr).toMatch(message);
    }
  });

  it("exits 1 on a body over 1 MiB", async () => {
    const f = await fixture({ "/studio/v1/entries": { raw: JSON.stringify({ entries: [], pad: "x".repeat(1048577) }) } });
    const result = await f.run("list");
    expect(result.code).toBe(1); expect(result.stderr).toMatch(/1 MiB/);
  });

  it("masks the bearer in the final output, human and JSON", async () => {
    const leaky = assistant("a-9", "billing", `Leaky ${profileToken}`, { tier: "gold" }, { description: profileToken });
    const f = await fixture({ "/studio/v1/entries/billing/presets": { body: catalog("billing", [leaky]) } });
    for (const args of [["list", "--entry", "billing"], ["list", "--entry", "billing", "--json"], ["search", "--name", "Leaky", "--json"]]) {
      const result = await f.run(...args);
      expect(result.code, args.join(" ")).toBe(0);
      expect(result.stdout.includes(profileToken)).toBe(false); expect(result.stdout).toMatch(/\[redacted\]/);
    }
  });

  it("writes --json failures to stderr as a diagnostic, with empty stdout", async () => {
    const f = await fixture({ "/studio/v1/entries": { body: { entries: "nope" } } });
    const result = await f.run("list", "--json");
    expect(result.code).toBe(1); expect(result.stdout).toBe(""); expect(result.stderr).toMatch(/^error: invalid_response: /);
    const usage = await f.run("search", "--sort-by", "nope", "--json");
    expect(usage.code).toBe(2); expect(usage.stdout).toBe(""); expect(usage.stderr).toMatch(/sort-by/);
  });

  it("prints its usage for --help, help and no action, without a request", async () => {
    const f = await fixture();
    for (const args of [["--help"], ["help"], [], ["count", "-h"]]) {
      const result = await f.run(...args);
      expect(result.code).toBe(0);
      expect(result.stdout).toMatch(/omega assistants list/); expect(result.stdout).toMatch(/omega assistants search/); expect(result.stdout).toMatch(/omega assistants count/);
    }
    expect(f.seen).toEqual([]);
  });
});
