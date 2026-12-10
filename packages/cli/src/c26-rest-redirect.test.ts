import { randomUUID } from "node:crypto";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseDeployArgs } from "./deploy-command.js";
import { deployControlPlaneCommand } from "./deploy-control-plane.js";

const roots: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function listen(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const server = createServer(handler); servers.push(server);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("fixture address unavailable");
  return `http://127.0.0.1:${address.port}`;
}
function live(res: ServerResponse) {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ id: "dep_1", name: "serve-fixture", revision: 1, status: "live", url: null, studioUrl: null, message: null }));
}
function fixture(base: string) {
  const root = mkdtempSync(path.join(tmpdir(), "c26-rest-redirect-")); roots.push(root);
  const project = path.join(root, "project");
  cpSync(fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url)), project, { recursive: true });
  const token = randomUUID(), file = path.join(root, "management"); writeFileSync(file, token, { mode: 0o600 });
  const parsed = parseDeployArgs(["--project", project, "--control-plane", base, "--token-file", file, "--json"], root);
  const output: string[] = [];
  return { token, output, run: () => deployControlPlaneCommand(parsed, project, "serve-fixture", 5,
    { env: {}, print: line => output.push(line), printError: line => output.push(line) }) };
}

type Seen = { url: string; method: string; authorization: string | undefined; key: string | undefined; contentType: string | undefined; body: string };
function capture(req: IncomingMessage, done: (seen: Seen) => void) {
  const chunks: Buffer[] = [];
  req.on("data", chunk => chunks.push(Buffer.from(chunk)));
  req.on("end", () => done({ url: req.url!, method: req.method!, authorization: req.headers.authorization,
    key: req.headers["idempotency-key"] as string | undefined, contentType: req.headers["content-type"], body: Buffer.concat(chunks).toString() }));
}
function observeFetch() {
  const native = globalThis.fetch;
  return vi.spyOn(globalThis, "fetch").mockImplementation((url, init) => native(url, init));
}
async function outcome(run: () => Promise<void>) {
  try { await run(); return null; } catch (error) { return error; }
}
function typedRefusal(error: unknown) {
  expect(error).toMatchObject({ name: "ControlPlaneRedirectError", code: "EDEPLOYREDIRECT" });
}

describe("C26-CLI-REST cli-a-20 bounded redirect transport", () => {
  it("permits same-origin 307 deployment-prefix relocation without changing POST bytes", async () => {
    const seen: Seen[] = [];
    const base = await listen((req, res) => capture(req, row => {
      seen.push(row);
      if (req.url === "/workspace/deployments") { res.writeHead(307, { location: "/v2/workspace/deployments" }); res.end(); }
      else live(res);
    }));
    const f = fixture(base), transport = observeFetch();
    expect(await outcome(f.run), "a supported same-origin relocation must complete").toBeNull();
    expect(seen.map(row => [row.url, row.method])).toEqual([["/workspace/deployments", "POST"], ["/v2/workspace/deployments", "POST"]]);
    expect(seen.every(row => row.authorization === `Bearer ${f.token}`), "same-origin authentication is retained").toBe(true);
    expect(seen[0]!.body.length).toBeGreaterThan(0);
    expect(seen[1]!.body === seen[0]!.body && seen[1]!.contentType === seen[0]!.contentType).toBe(true);
    expect(typeof seen[0]!.key === "string" && seen[1]!.key === seen[0]!.key).toBe(true);
    expect(transport.mock.calls.map(([, init]) => init?.redirect), "every hop is authorized before transport, never native following").toEqual(["manual", "manual"]);
    expect(JSON.parse(f.output.at(-1)!).id).toBe("dep_1");
  });

  it("permits POST then 303 then resource GET with body headers removed", async () => {
    const seen: Seen[] = [];
    const base = await listen((req, res) => capture(req, row => {
      seen.push(row);
      if (req.url === "/workspace/deployments") { res.writeHead(303, { location: "/v2/workspace/deployments/dep_1" }); res.end(); }
      else live(res);
    }));
    const f = fixture(base), transport = observeFetch();
    expect(await outcome(f.run), "Post/Redirect/Get is a supported creation transition").toBeNull();
    expect(seen.map(row => [row.url, row.method])).toEqual([["/workspace/deployments", "POST"], ["/v2/workspace/deployments/dep_1", "GET"]]);
    expect(seen[1]!.body).toBe(""); expect(seen[1]!.contentType).toBeUndefined();
    expect(seen.every(row => row.authorization === `Bearer ${f.token}`)).toBe(true);
    expect(typeof seen[0]!.key === "string" && seen[1]!.key === seen[0]!.key).toBe(true);
    expect(transport.mock.calls.map(([, init]) => init?.redirect)).toEqual(["manual", "manual"]);
  });

  for (const boundary of ["cross-origin", "disallowed-route", "scheme-change", "operation-change", "encoded-separator", "dot-segment", "url-credentials"] as const) {
    it(`refuses ${boundary} with a typed value-free error before the destination receives credentials`, async () => {
      let targetHits = 0;
      const foreign = await listen((req, res) => { targetHits++; req.resume(); live(res); });
      let location = "";
      const base = await listen((req, res) => {
        req.resume();
        if (req.url === "/workspace/deployments") { res.writeHead(307, { location }); res.end(); }
        else { targetHits++; live(res); }
      });
      const locations = {
        "cross-origin": `${foreign}/workspace/deployments`,
        "disallowed-route": "/sink",
        "scheme-change": base.replace("http:", "https:") + "/workspace/deployments",
        "operation-change": "/workspace/deployments/dep_1",
        "encoded-separator": "/v2%2fhidden/workspace/deployments",
        "dot-segment": "/v2/../workspace/deployments",
        "url-credentials": base.replace("://", "://synthetic@") + "/workspace/deployments"
      };
      location = locations[boundary];
      const f = fixture(base), transport = observeFetch();
      const error = await outcome(f.run);
      expect.soft(targetHits, "the unauthorized target must receive no request at all").toBe(0);
      typedRefusal(error);
      expect(transport).toHaveBeenCalledTimes(1);
      expect(transport.mock.calls[0]![1]?.redirect).toBe("manual");
      expect(String(error).includes(f.token) || String(error).includes(location), "diagnostics contain neither credentials nor Location").toBe(false);
    });
  }

  it("binds later GET redirects to the resource selected by the first 303", async () => {
    let otherHits = 0;
    const base = await listen((req, res) => {
      req.resume();
      if (req.url === "/workspace/deployments") { res.writeHead(303, { location: "/workspace/deployments/dep_1" }); res.end(); }
      else if (req.url === "/workspace/deployments/dep_1") { res.writeHead(303, { location: "/workspace/deployments/dep_2" }); res.end(); }
      else { otherHits++; live(res); }
    });
    const f = fixture(base), transport = observeFetch();
    const error = await outcome(f.run);
    expect.soft(otherHits).toBe(0); typedRefusal(error);
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it("refuses a sixth redirect after exactly five authorized hops", async () => {
    let hits = 0;
    const base = await listen((req, res) => {
      hits++; req.resume(); res.writeHead(307, { location: `/hop${hits}/workspace/deployments` }); res.end();
    });
    const f = fixture(base);
    const error = await outcome(f.run);
    expect.soft(hits, "initial request plus five followed redirects only").toBe(6);
    typedRefusal(error);
  });
});
