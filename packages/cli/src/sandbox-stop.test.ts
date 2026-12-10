import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { sandboxCommand, type SandboxCommandIo } from "./sandbox-command.js";
import { ownField } from "./own-fields.js";

// Deterministic loopback control-plane fixtures only; never use ambient credentials.
type Provider = "e2b" | "daytona";
interface ProviderCase {
  provider: Provider;
  id: string;
  identityKey: "sandboxID" | "id";
  ownerKey: "metadata" | "labels";
  keyVariable: "E2B_API_KEY" | "DAYTONA_API_KEY";
  route: string;
}
const providers: readonly ProviderCase[] = [
  { provider: "e2b", id: "box-1", identityKey: "sandboxID", ownerKey: "metadata", keyVariable: "E2B_API_KEY", route: "/e2b/sandboxes" },
  { provider: "daytona", id: "box-2", identityKey: "id", ownerKey: "labels", keyVariable: "DAYTONA_API_KEY", route: "/daytona/sandbox" }
];
const env = { E2B_API_KEY: "fixture-e2b-key", DAYTONA_API_KEY: "fixture-daytona-key" };
const owner = { "omega.owner": "omega-sandbox-hosted" };
const servers: Server[] = [];
interface Reply {
  status?: number;
  body?: unknown;
  raw?: string;
  headers?: Record<string, string>;
  stall?: boolean;
  stallBody?: boolean;
  disconnect?: boolean;
}
interface Seen {
  path: string;
  method: string;
  key: string | string[] | undefined;
  authorization: string | undefined;
}
interface Result { code: number; text: string }
function detail(p: ProviderCase, id = p.id): Record<string, unknown> {
  return { [p.identityKey]: id, [p.ownerKey]: owner, state: "running" };
}
function args(p: ProviderCase, extra: readonly string[] = []): string[] {
  return ["stop", p.id, "--provider", p.provider, "--yes", ...extra];
}
function expectFailure(result: Result, code = 1): void {
  expect(result.code).toBe(code);
  expect(result.text).not.toContain("Stopped ");
  expect(result.text).not.toContain('"stopped":true');
  expect(result.text).not.toContain(env.E2B_API_KEY);
  expect(result.text).not.toContain(env.DAYTONA_API_KEY);
  expect(result.text).not.toContain("\u001b");
}
function sequence(seen: readonly Seen[]): { method: string; path: string }[] {
  return seen.map(({ method, path }) => ({ method, path }));
}
function expectedSequence(p: ProviderCase, id = p.id): { method: string; path: string }[] {
  return ["GET", "DELETE"].map((method) => ({ method, path: `${p.route}/${id}` }));
}
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  })));
});
async function fixture(p: ProviderCase, reply: (request: Seen, count: number) => Reply = (request) => (
  request.method === "GET" ? { body: detail(p) } : { status: 204 }
)) {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    const request: Seen = {
      path: ownField(req, "url") ?? "/",
      method: ownField(req, "method") ?? "",
      key: ownField(req.headers, "x-api-key"),
      authorization: ownField(req.headers, "authorization")
    };
    seen.push(request);
    const response = reply(request, seen.length);
    if (ownField(response, "disconnect")) { req.socket.destroy(); return; }
    if (ownField(response, "stall")) return;
    res.writeHead(ownField(response, "status") ?? 200, {
      "content-type": "application/json", ...ownField(response, "headers")
    });
    if (ownField(response, "stallBody")) { res.write("{"); return; }
    res.end(ownField(response, "raw") ?? JSON.stringify(ownField(response, "body")));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const run = async (argv: readonly string[], overrides: SandboxCommandIo = {}): Promise<Result> => {
    let text = "";
    const code = await sandboxCommand(argv, {
      env, apiUrls: { e2b: `${base}/e2b`, daytona: `${base}/daytona` }, ...overrides,
      stdout: (chunk) => { text += chunk; }
    });
    return { code, text };
  };
  return { run, seen, base };
}

describe.each(providers)("omega sandbox stop ($provider)", (p) => {
  it.each([204, 200])("verifies detail then deletes exactly once on HTTP %i, in text and JSON modes", async (status) => {
    for (const json of [false, true]) {
      const f = await fixture(p, (request) => request.method === "GET"
        ? { body: detail(p) }
        : { status, ...(status === 200 ? { body: { message: "deleted" } } : {}) });
      const result = await f.run(args(p, json ? ["--json"] : []));
      expect(result.code).toBe(0);
      if (json) {
        expect(JSON.parse(result.text)).toEqual({ id: p.id, provider: p.provider, stopped: true });
        expect(result.text.endsWith("\n")).toBe(true);
        expect(result.text.trim().split("\n")).toHaveLength(1);
      } else expect(result.text).toBe(`Stopped ${p.id}\n`);
      expect(sequence(f.seen)).toEqual(expectedSequence(p));
      for (const request of f.seen) {
        expect(request.key).toBe(p.provider === "e2b" ? env.E2B_API_KEY : undefined);
        expect(request.authorization).toBe(p.provider === "daytona" ? `Bearer ${env.DAYTONA_API_KEY}` : undefined);
      }
    }
  });

  it.each(["", "deleted"])("accepts successful DELETE without a JSON body: %j", async (raw) => {
    const f = await fixture(p, (request) => request.method === "GET" ? { body: detail(p) } : { status: 200, raw });
    expect(await f.run(args(p))).toEqual({ code: 0, text: `Stopped ${p.id}\n` });
    expect(sequence(f.seen)).toEqual(expectedSequence(p));
  });

  it("resolves the sole configured provider without --provider", async () => {
    const f = await fixture(p);
    expect(await f.run(["stop", p.id, "--yes"], {
      env: { [p.keyVariable]: env[p.keyVariable] }
    })).toEqual({ code: 0, text: `Stopped ${p.id}\n` });
    expect(sequence(f.seen)).toEqual(expectedSequence(p));
  });

  it("requires --yes before even the ownership lookup, including with --json", async () => {
    const f = await fixture(p);
    for (const extra of [[], ["--json"]]) {
      const result = await f.run(["stop", p.id, "--provider", p.provider, ...extra]);
      expectFailure(result, 2);
      expect(result.text).toContain("--yes");
    }
    expect(f.seen).toEqual([]);
  });

  it("refuses foreign, absent, and malformed owner fields without DELETE", async () => {
    const bodies: unknown[] = [
      null, [], {}, { [p.identityKey]: p.id },
      ...[{}, null, [], "omega-sandbox-hosted", { "omega.owner": "foreign" },
        { "omega.owner": null }, { "omega.owner": true }, { "omega.owner": ["omega-sandbox-hosted"] },
        { "omega.owner": "omega-sandbox-hosted\n" }].map((value) => ({ ...detail(p), [p.ownerKey]: value })),
      // A valid ownership marker for the other provider is not sufficient.
      { [p.identityKey]: p.id, [p.ownerKey === "metadata" ? "labels" : "metadata"]: owner }
    ];
    for (const body of bodies) {
      const f = await fixture(p, () => ({ body }));
      const result = await f.run(args(p));
      expectFailure(result);
      expect(result.text).toMatch(/not owned|ownership/i);
      expect(sequence(f.seen)).toEqual([{ method: "GET", path: `${p.route}/${p.id}` }]);
    }
  });

  it("requires matching provider-specific identity as well as ownership", async () => {
    for (const identity of [undefined, null, 123, "other-box", `${p.id}\n`, [p.id]]) {
      const f = await fixture(p, () => ({ body: { ...detail(p), [p.identityKey]: identity } }));
      expectFailure(await f.run(args(p, ["--json"])));
      expect(sequence(f.seen)).toEqual([{ method: "GET", path: `${p.route}/${p.id}` }]);
    }
    const wrongField = await fixture(p, () => ({ body: {
      [p.identityKey === "sandboxID" ? "id" : "sandboxID"]: p.id, [p.ownerKey]: owner
    } }));
    expectFailure(await wrongField.run(args(p)));
    expect(wrongField.seen).toHaveLength(1);
  });

  it("reports a lookup 404 as not found, never as a successful stop", async () => {
    const f = await fixture(p, () => ({ status: 404, body: { message: `${env.E2B_API_KEY}\n\u001b${env.DAYTONA_API_KEY}` } }));
    const result = await f.run(args(p));
    expectFailure(result);
    expect(result.text).toMatch(/not[ -]found/i);
    expect(sequence(f.seen)).toEqual([{ method: "GET", path: `${p.route}/${p.id}` }]);
  });

  it.each([301, 302, 303, 307, 308])("never follows HTTP %i redirects during lookup or deletion", async (status) => {
    for (const stage of ["GET", "DELETE"]) {
      const target = await fixture(p);
      const f = await fixture(p, (request) => request.method === stage
        ? { status, headers: { location: `${target.base}/redirected` }, body: { message: env[p.keyVariable] } }
        : { body: detail(p) });
      expectFailure(await f.run(args(p)));
      expect(sequence(f.seen)).toEqual(stage === "GET" ? expectedSequence(p).slice(0, 1) : expectedSequence(p));
      expect(target.seen).toEqual([]);
    }
  });

  it.each([400, 401, 403, 404, 409, 429, 500, 503])("reports DELETE HTTP %i without retrying or false success", async (status) => {
    const f = await fixture(p, (request) => request.method === "GET" ? { body: detail(p) } : {
      status, body: { message: `${env.E2B_API_KEY}\n\u001b${env.DAYTONA_API_KEY}`, stopped: true }
    });
    const result = await f.run(args(p, ["--json"]));
    expectFailure(result);
    expect(sequence(f.seen)).toEqual(expectedSequence(p));
  });

  it.each([401, 403, 429, 500])("does not delete after lookup HTTP %i", async (status) => {
    const f = await fixture(p, () => ({ status, body: detail(p) }));
    expectFailure(await f.run(args(p)));
    expect(sequence(f.seen)).toEqual(expectedSequence(p).slice(0, 1));
  });

  it.each(["not json", "", "null", "[]"])("does not delete after invalid lookup body %j", async (raw) => {
    const f = await fixture(p, () => ({ raw }));
    expectFailure(await f.run(args(p)));
    expect(sequence(f.seen)).toEqual(expectedSequence(p).slice(0, 1));
  });

  it("does not print response bodies or secrets even on successful deletion", async () => {
    const f = await fixture(p, (request) => request.method === "GET"
      ? { body: { ...detail(p), state: `${env.E2B_API_KEY}\n\u001b${env.DAYTONA_API_KEY}` } }
      : { status: 200, body: { message: `${env.E2B_API_KEY}\n\u001b${env.DAYTONA_API_KEY}` } });
    expect(await f.run(args(p))).toEqual({ code: 0, text: `Stopped ${p.id}\n` });
    expect(sequence(f.seen)).toEqual(expectedSequence(p));
  });

  it("redacts either configured credential when the sandbox ID equals that key", async () => {
    for (const id of [env.E2B_API_KEY, env.DAYTONA_API_KEY]) {
      for (const json of [false, true]) {
        const f = await fixture(p, (request) => request.method === "GET" ? { body: detail(p, id) } : { status: 204 });
        const result = await f.run(["stop", id, "--provider", p.provider, "--yes", ...(json ? ["--json"] : [])]);
        expect(result.code).toBe(0);
        expect(result.text).not.toContain(env.E2B_API_KEY);
        expect(result.text).not.toContain(env.DAYTONA_API_KEY);
        if (json) expect(JSON.parse(result.text)).toEqual({ id: "[redacted]", provider: p.provider, stopped: true });
        else expect(result.text).toBe("Stopped [redacted]\n");
        // Redaction is display-only: the actual operation must still address the original ID.
        expect(sequence(f.seen)).toEqual(expectedSequence(p, id));
      }
    }
  });

  it("does not reflect a credential-shaped ID in not-found errors", async () => {
    const id = env[p.keyVariable];
    const f = await fixture(p, () => ({ status: 404, body: { message: id } }));
    expectFailure(await f.run(["stop", id, "--provider", p.provider, "--yes"]));
    expect(sequence(f.seen)).toEqual(expectedSequence(p, id).slice(0, 1));
  });

  it.each(["GET", "DELETE"])("caps %s response bytes at 1 MiB", async (stage) => {
    // Valid JSON avoids mistaking a parse failure for the response-size guard.
    const raw = JSON.stringify({ ...detail(p), padding: "x".repeat(1048576) });
    const f = await fixture(p, (request) => request.method === stage ? { raw } : { body: detail(p) });
    const result = await f.run(args(p));
    expectFailure(result);
    expect(result.text).toMatch(/1 MiB|exceeds|too large/i);
    expect(sequence(f.seen)).toEqual(stage === "GET" ? expectedSequence(p).slice(0, 1) : expectedSequence(p));
  });

  it.each(["GET", "DELETE"])("times out stalled %s headers and bodies without success or retries", async (stage) => {
    for (const response of [{ stall: true }, { stallBody: true }]) {
      const f = await fixture(p, (request) => request.method === stage ? response : { body: detail(p) });
      expectFailure(await f.run(args(p), { timeoutMs: 100 }));
      expect(sequence(f.seen)).toEqual(stage === "GET" ? expectedSequence(p).slice(0, 1) : expectedSequence(p));
    }
  });

  it.each(["GET", "DELETE"])("contains %s connection failures without false success", async (stage) => {
    const f = await fixture(p, (request) => request.method === stage ? { disconnect: true } : { body: detail(p) });
    expectFailure(await f.run(args(p)));
    expect(sequence(f.seen)).toEqual(stage === "GET" ? expectedSequence(p).slice(0, 1) : expectedSequence(p));
  });
});

describe("omega sandbox stop argument validation", () => {
  const p = providers[0]!;
  it("documents stop and confirmation without requests or credentials", async () => {
    const f = await fixture(p);
    const result = await f.run(["stop", "--help"], { env: {} });
    expect(result.code).toBe(0);
    expect(result.text).toContain("omega sandbox stop");
    expect(result.text).toContain("--yes");
    expect(f.seen).toEqual([]);
  });

  it.each([
    ["stop", "--yes"], ["stop", "box-1", "extra", "--yes"],
    ["stop", "box-1", "--yes", "true"], ["stop", "box-1", "--yes", "--yes"],
    ["stop", "box-1", "--yes=true"], ["stop", "box-1", "-y"],
    ["stop", "box-1", "--yes", "--json", "--json"],
    ["stop", "box-1", "--yes", "--provider"], ["stop", "box-1", "--provider", "--yes"],
    ["stop", "box-1", "--yes", "--provider", "other"],
    ["stop", "box-1", "--yes", "--provider", "e2b", "--provider", "daytona"],
    ["stop", "box-1", "--yes", "--port", "80"], ["stop", "box-1", "--yes", "--unknown"],
    ...["", "../box", "box/id", "box%2Fid", "box?x=1", "box#x", "-box", "box_id", "box id", " box", "box\n", "box\r", "box\u0000", "box\u001b[31m", "box" + String.fromCharCode(0x2028), "x".repeat(129)]
      .map((id) => ["stop", id, "--yes"])
  ])("rejects malformed arguments before requests: %j", async (...argv) => {
    const f = await fixture(p);
    expectFailure(await f.run(argv, { env: { E2B_API_KEY: env.E2B_API_KEY } }), 2);
    expect(f.seen).toEqual([]);
  });

  it("requires an explicit provider when both are configured", async () => {
    const f = await fixture(p);
    const result = await f.run(["stop", p.id, "--yes"]);
    expectFailure(result, 2);
    expect(result.text).toContain("--provider");
    expect(f.seen).toEqual([]);
  });

  it("requires credentials for the selected provider and never falls back to another", async () => {
    const f = await fixture(p);
    expectFailure(await f.run(["stop", p.id, "--yes"], { env: {} }), 2);
    for (const candidate of providers) {
      expectFailure(await f.run(args(candidate), { env: { ...env, [candidate.keyVariable]: " " } }), 2);
    }
    expect(f.seen).toEqual([]);
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2147483648])("rejects invalid timeout %s before lookup", async (timeoutMs) => {
    const f = await fixture(p);
    expectFailure(await f.run(args(p), { timeoutMs }), 2);
    expect(f.seen).toEqual([]);
  });

  it.each(["http://example.com", "https://user:pass@example.com", "https://example.com?key=secret", "https://example.com#fragment", "not a URL"])("rejects unsafe API URL %s before lookup", async (url) => {
    const f = await fixture(p);
    expectFailure(await f.run(args(p), { apiUrls: { e2b: url } }), 2);
    expect(f.seen).toEqual([]);
  });
});
