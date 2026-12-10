// Destination: packages/cli/src/deploy-region.test.ts
import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deployCommand, deployHelp, parseDeployArgs } from "./deploy-command.js";
import { deployControlPlaneCommand } from "./deploy-control-plane.js";
import { OPTION_SOURCES } from "./help-option-sources-data.js";

// Only packaging is stubbed; CLI parsing, endpoint selection, HTTP, request hashing and response handling are real.
vi.mock("@omega/agent-server", async (importOriginal) => {
  const original = await importOriginal<typeof import("@omega/agent-server")>();
  return { ...original, bundleProject: () => ({
    archive: Buffer.from("fake project archive"), sha256: "a".repeat(64), contentSha256: "b".repeat(64), files: [], excluded: []
  }) };
});
const TOKEN = "test-token";
const COLLECTION = "/prefix/workspace/deployments";
const VIEW = { id: "dep-sample", name: "sample", revision: 1, status: "live", url: null, studioUrl: null, message: null,
  liveRevision: 1, urlReach: null, urlNote: null };
const HEALTH = { health: { status: "ok", httpStatus: 200, revision: 1, checkedAt: "2026-11-01T00:00:00Z" }, liveRevision: 1 };
interface Recorded { method: string; url: string; body: string; key: string | undefined; }
const servers: Server[] = [], directories: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve()); server.closeAllConnections();
  })));
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
async function plane(reply?: (request: Recorded) => { status: number; body: unknown }) {
  const requests: Recorded[] = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += String(chunk);
    const recorded = { method: request.method ?? "GET", url: request.url ?? "", body,
      key: typeof request.headers["idempotency-key"] === "string" ? request.headers["idempotency-key"] : undefined };
    requests.push(recorded);
    const pathname = new URL(recorded.url, "http://localhost").pathname;
    const result = reply?.(recorded) ?? { status: 200, body: recorded.method === "POST" ? VIEW
      : pathname.endsWith("/health") ? HEALTH : pathname === COLLECTION ? { deployments: [VIEW] } : VIEW };
    response.writeHead(result.status, { "content-type": "application/json" }); response.end(JSON.stringify(result.body));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Expected loopback fixture address");
  return { base: `http://127.0.0.1:${address.port}/prefix`, requests };
}
function capture(map?: string) {
  const out: string[] = [], err: string[] = [];
  const env: NodeJS.ProcessEnv = { OMEGA_CONTROL_PLANE_TOKEN: TOKEN,
    ...(map === undefined ? {} : { OMEGA_DEPLOY_REGION_ENDPOINTS: map }) };
  return { out, err, io: { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env } };
}
async function root() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-region-")); directories.push(dir); return dir;
}
async function create(base: string, region?: string, map = JSON.stringify({ eu: base })) {
  const run = capture(map), dir = await root();
  const flags = ["--project", dir, "--name", "sample", "--json", ...(region === undefined ? ["--control-plane", base] : ["--region", region])];
  const parsed = parseDeployArgs(flags, dir, run.io.env);
  await deployControlPlaneCommand(parsed, dir, "sample", 5, run.io);
  return run;
}

describe("deployment regional routing", () => {
  it.each(["EU", "e", "europewest", "eu-1", " eu", "eu ", "", "eu\n"])("R1 malformed region %j is exit 2 before any request", async (region) => {
    const stub = await plane(), run = capture(JSON.stringify({ eu: stub.base }));
    expect(await deployCommand(["list", "--control-plane", stub.base, `--region=${region}`], run.io)).toBe(2);
    expect(run.err).toEqual(["region must be a lowercase region name."]);
    expect(stub.requests).toEqual([]);
  });
  it("R2 unmapped region asks for OMEGA_DEPLOY_REGION_ENDPOINTS without a request", async () => {
    const stub = await plane(), run = capture(JSON.stringify({ us: stub.base }));
    expect(await deployCommand(["list", "--control-plane", stub.base, "--region", "eu"], run.io)).toBe(1);
    expect(run.err.join("\n")).toMatch(/add.*eu.*OMEGA_DEPLOY_REGION_ENDPOINTS/i);
    expect(stub.requests).toEqual([]);
  });
  it.each([
    "not json", "null", "[]", '{"EU":"https://cp.example.test"}', '{"eu":"http://cp.example.test"}',
    '{"eu":"https://user:pass@cp.example.test"}', '{"eu":"https://cp.example.test?x=1"}',
    '{"eu":"https://cp.example.test#fragment"}', '{"eu":"https://cp.example.test?"}', '{"eu":"https://cp.example.test#"}',
    '{"eu":" https://cp.example.test"}', '{"eu":"https://cp.example.test/a b"}', '{"eu":42}',
    '{"eu":"http://127.0.0.2"}', '{"eu":"/relative"}', '{"eu":"https://cp.example.test","bad-name":"https://cp.example.test"}'
  ])("R3 invalid regional map %s fails locally", async (map) => {
    const stub = await plane(), run = capture(map);
    expect(await deployCommand(["list", "--control-plane", stub.base, "--region", "eu"], run.io)).toBe(1);
    expect(run.err.join("\n")).toContain("OMEGA_DEPLOY_REGION_ENDPOINTS");
    expect(stub.requests).toEqual([]);
  });
  it("R3 validates a configured map even when no region was supplied", async () => {
    const stub = await plane(), run = capture("[]");
    expect(await deployCommand(["list", "--control-plane", stub.base], run.io)).toBe(1);
    expect(run.err.join("\n")).toContain("OMEGA_DEPLOY_REGION_ENDPOINTS"); expect(stub.requests).toEqual([]);
  });
  it.each(["http://localhost:8000", "http://127.0.0.1:8000", "http://[::1]:8000", "https://eu.example.test/prefix/"])("accepts the configured endpoint %s without normalizing its stored value", (base) => {
    const run = capture(JSON.stringify({ eu: base }));
    expect(parseDeployArgs(["list", "--region", "eu"], "/", run.io.env).controlPlane).toBe(base);
  });
  it("R4 mapped create asserts region; its key differs from omission and is stable on retry", async () => {
    const stub = await plane();
    await create(stub.base); await create(stub.base, "eu"); await create(stub.base, "eu");
    expect(stub.requests.map((request) => [request.method, request.url])).toEqual(Array(3).fill(["POST", COLLECTION]));
    const [omitted, selected, retried] = stub.requests;
    expect(JSON.parse(selected!.body).region).toBe("eu");
    expect(selected!.key).toBeTruthy(); expect(selected!.key).not.toBe(omitted!.key); expect(retried!.key).toBe(selected!.key);
  });
  it("R5 omitted region preserves create body and key whether map is absent or configured", async () => {
    const stub = await plane();
    await create(stub.base);
    const run = capture(), dir = await root();
    await deployControlPlaneCommand(parseDeployArgs(["--control-plane", stub.base, "--name", "sample", "--json"], dir, run.io.env), dir, "sample", 5, run.io);
    expect(JSON.parse(stub.requests[0]!.body)).not.toHaveProperty("region");
    expect(stub.requests[1]!.body).toBe(stub.requests[0]!.body); expect(stub.requests[1]!.key).toBe(stub.requests[0]!.key);
  });
  it.each([true, false])("R6 list/detail queries assert region only when selected=%s, never on health", async (selected) => {
    const stub = await plane(), run = capture(JSON.stringify({ eu: stub.base }));
    const flags = selected ? ["--region", "eu"] : ["--control-plane", stub.base];
    expect(await deployCommand(["list", ...flags], run.io)).toBe(0);
    expect(await deployCommand(["status", ...flags, "--name", "sample"], run.io)).toBe(0);
    const suffix = selected ? "?region=eu" : "";
    expect(stub.requests.map((request) => request.url)).toEqual([
      COLLECTION + suffix, COLLECTION + suffix, `${COLLECTION}/dep-sample${suffix}`, `${COLLECTION}/dep-sample/health`
    ]);
  });
  it("R6 creation polls detail with the explicit region", async () => {
    const stub = await plane((request) => ({ status: 200, body: { ...VIEW, status: request.method === "POST" ? "queued" : "live" } }));
    await create(stub.base, "eu");
    expect(stub.requests.map((request) => request.url)).toEqual([COLLECTION, `${COLLECTION}/dep-sample?region=eu`]);
  });
  for (const action of ["list", "status"] as const) {
    it.each([true, false])(`R7/R8 ${action} wrong_region is one refusal, endpoint referral=%s`, async (endpointKnown) => {
      const destination = await plane();
      const stub = await plane(() => ({ status: 400, body: { error: { code: "wrong_region", message: `Server region refusal ${TOKEN}\u001b[31m`,
        detail: { region: "us", requestedRegion: "eu", ...(endpointKnown ? { endpoint: destination.base } : {}) } } } }));
      const run = capture(JSON.stringify({ eu: stub.base }));
      expect(await deployCommand([action, "--region", "eu", ...(action === "status" ? ["--name", "sample"] : [])], run.io)).toBe(1);
      const text = run.err.join("\n");
      expect(text).toContain("Server region refusal"); expect(text).toContain("eu");
      if (endpointKnown) { expect(text).toContain(destination.base); expect(text).toContain("OMEGA_DEPLOY_REGION_ENDPOINTS"); }
      else expect(text).toContain("served elsewhere");
      expect(text).not.toContain(TOKEN); expect(text).not.toContain("\u001b");
      expect(stub.requests).toHaveLength(1); expect(destination.requests).toEqual([]);
    });
  }
  it("R7 create reports wrong_region without following the referral", async () => {
    const destination = await plane();
    const stub = await plane(() => ({ status: 400, body: { error: { code: "wrong_region", message: "Use the regional plane.",
      detail: { requestedRegion: "eu", endpoint: destination.base } } } }));
    await expect(create(stub.base, "eu")).rejects.toThrow(`OMEGA_DEPLOY_REGION_ENDPOINTS`);
    expect(stub.requests).toHaveLength(1); expect(destination.requests).toEqual([]);
  });
  it("R9 a different explicit control plane refuses before any request", async () => {
    const mapped = await plane(), other = await plane(), run = capture(JSON.stringify({ eu: mapped.base }));
    expect(await deployCommand(["list", "--region", "eu", "--control-plane", other.base], run.io)).toBe(1);
    expect(run.err.join("\n")).toMatch(/--control-plane.*--region|--region.*--control-plane/);
    expect(mapped.requests).toEqual([]); expect(other.requests).toEqual([]);
  });
  it("allows the same canonical control plane alongside region", async () => {
    const stub = await plane(), run = capture(JSON.stringify({ eu: stub.base }));
    expect(await deployCommand(["list", "--region", "eu", "--control-plane", `${stub.base}/`], run.io)).toBe(0);
    expect(stub.requests).toHaveLength(1);
  });
  it("rejects region with local Docker or bundle instead of silently ignoring it", () => {
    const run = capture(JSON.stringify({ eu: "https://eu.example.test" }));
    for (const flags of [["--local-docker"], ["bundle", "--out", "bundle.tar.gz"]]) {
      expect(() => parseDeployArgs([...flags, "--region", "eu"], "/", run.io.env)).toThrow("--region");
    }
  });
  it("documents the region flag, trusted map and authored input source", () => {
    expect(deployHelp()).toContain("--region <name>"); expect(deployHelp()).toContain("OMEGA_DEPLOY_REGION_ENDPOINTS");
    expect(OPTION_SOURCES).toContainEqual({ options: ["--region"], families: ["deploy"], authored: "the user-chosen region name" });
    for (const line of deployHelp().split("\n").filter((line) => /^\s*omega deploy (status|teardown|list|logs|revisions|rollback|rotate-token) .*--control-plane/.test(line))) {
      expect(line).toContain("--region <name>");
    }
  });
});
