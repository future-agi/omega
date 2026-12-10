// The Python deploy how-to: deploy.py's functions, run by python3 with no key against the stand-in control plane
// (create, read, roll back, region) and against a loopback listener for the refusals the stand-in never gives
// (wrong_region and 429). drive.py calls the functions in the order the page shows them.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { bundleProject } from "@omega/agent-server";
import { ACCESS_TOKENS, DEPLOYMENT_IDS, startStubControlPlane, WORKSPACE_TOKEN } from "../../../deploy/omega-deploy/stub-control-plane.ts";

const EXAMPLE = fileURLToPath(new URL("./deploy.py", import.meta.url));
const DRIVER = fileURLToPath(new URL("./drive.py", import.meta.url));
const ELSEWHERE = "https://us.control-plane.example.com";
const REASON = "Revision 2 breaks checkout";

interface Run {
  readonly code: number | null;
  readonly steps: readonly Record<string, unknown>[];
  readonly printed: readonly string[];
  readonly stderr: string;
}

/** Run drive.py with only the variables the example reads: no key, no proxy, nothing else from this environment. */
function python(args: readonly string[], env: Readonly<Record<string, string>>): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn("python3", ["-I", DRIVER, ...args], { env: { PATH: process.env.PATH ?? "", ...env }, timeout: 60_000 });
    let out = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { out += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => {
      const lines = out.split("\n").filter((line) => line !== "");
      resolve({
        code, stderr,
        steps: lines.filter((line) => line.startsWith("{")).map((line) => JSON.parse(line) as Record<string, unknown>),
        printed: lines.filter((line) => !line.startsWith("{"))
      });
    });
  });
}

interface Seen { readonly method: string; readonly url: string; readonly authorization: string | undefined; readonly body: string }
interface Canned { readonly status: number; readonly headers?: Readonly<Record<string, string>>; readonly body: unknown }

/** A control plane that answers each request with the next canned refusal, and records what reached it. */
async function refusingPlane(replies: Canned[]) {
  const seen: Seen[] = [];
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => { body += chunk; });
    request.on("end", () => {
      seen.push({ method: request.method ?? "", url: request.url ?? "", authorization: request.headers.authorization, body });
      const reply = replies.shift() ?? { status: 500, body: { error: { code: "exhausted", message: "No canned reply left." } } };
      response.writeHead(reply.status, { "content-type": "application/json", ...reply.headers });
      response.end(JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    seen,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); })
  };
}

test("the page shows deploy.py's functions whole, so every line stays at 100 characters or fewer", () => {
  const lines = readFileSync(EXAMPLE, "utf8").split("\n");
  assert.deepEqual(lines.filter((line) => line.length > 100), []);
});

test("deploys a folder and a bundle, lists, rolls back fenced, and chooses a region, with each refusal sent once", { timeout: 180_000 }, async () => {
  const stub = await startStubControlPlane();
  const plane = await refusingPlane([
    {
      status: 400,
      body: {
        schemaVersion: "omega-workspace-deployments/v1",
        error: {
          code: "wrong_region",
          message: `This control plane serves region "eu"; deploy region "us" at ${ELSEWHERE} .`,
          detail: { region: "eu", requestedRegion: "us", endpoint: ELSEWHERE }
        }
      }
    },
    { status: 429, headers: { "retry-after": "30" }, body: { error: { code: "rate_limited", message: "Too many requests." } } }
  ]);
  const folder = mkdtempSync(join(tmpdir(), "deploy-from-python-"));
  writeFileSync(join(folder, "omega.studio.json"), '{"entries": []}\n');
  writeFileSync(join(folder, "agent.py"), "print('hello')\n");
  const env = { OMEGA_CONTROL_PLANE_TOKEN: WORKSPACE_TOKEN, CONTROL_PLANE: stub.url };
  const [first = "", second = ""] = DEPLOYMENT_IDS;
  try {
    // The Python bundler's content digest is the JavaScript bundler's for the same folder.
    const content = bundleProject(folder).contentSha256;

    const ran = await python(["deploy", folder], env);
    assert.equal(ran.code, 0, ran.stderr);
    assert.deepEqual(ran.steps, [
      { step: "deploy_folder", id: first, status: "live", revision: 1, tokens: [[ACCESS_TOKENS[0], first]] },
      { step: "deploy_bundle", status: "building", revision: 2, tokens: [[ACCESS_TOKENS[0], first]] },
      { step: "roll_back", status: "deploying", revision: 1, live: 2 }
    ]);
    assert.deepEqual(ran.printed, [`2 files, content sha256 ${content.slice(0, 12)}`, "support-bot      building  revision 2, live 1"]);
    const posts = stub.exchanges.filter((item) => item.method === "POST");
    assert.deepEqual(posts.map((item) => [item.path, item.status]), [
      ["/workspace/deployments", 202], ["/workspace/deployments", 202], [`/workspace/deployments/${first}/revisions/1/rollback`, 202]
    ]);
    const [folderCreate, bundleCreate, rollback] = posts.map((item) => item.body as Record<string, unknown>);
    for (const body of [folderCreate, bundleCreate]) {
      assert.equal((body?.bundle as { contentSha256?: string } | undefined)?.contentSha256, content);
      assert.equal(body !== undefined && "region" in body, false, "no region is sent without one");
    }
    assert.deepEqual([folderCreate?.env, folderCreate?.secretRefs], [{ OMEGA_SERVE_NO_STUDIO: "1" }, []]);
    assert.deepEqual([bundleCreate?.env, bundleCreate?.secretRefs], [{ LOG_LEVEL: "info", OMEGA_SERVE_NO_STUDIO: "1" }, ["OPENAI_API_KEY"]]);
    assert.deepEqual(rollback, { expectedRevision: 2, reason: REASON });
    assert.match(posts[0]?.idempotencyKey ?? "", /^omega-deploy-[0-9a-f]{40}$/);
    assert.notEqual(posts[0]?.idempotencyKey, posts[1]?.idempotencyKey, "other settings make another key");
    assert.match(posts[2]?.idempotencyKey ?? "", /^omega-rollback-[0-9a-f-]{36}$/);
    assert.ok(stub.exchanges.every((item) => item.authorization === `Bearer ${WORKSPACE_TOKEN}` && item.query.region === undefined));

    // Another revision goes live between the read and the rollback: the fence refuses it, and nothing is retried.
    stub.refuseNextRollback(3);
    const before = stub.exchanges.length;
    const conflict = await python(["conflict", folder, first], env);
    assert.equal(conflict.code, 0, conflict.stderr);
    assert.deepEqual(conflict.printed, ["Revision 3 went live first: read it again, then decide."]);
    assert.deepEqual(conflict.steps, [{
      step: "conflict", code: "conflict", status: 409, server: "revision_conflict", live: 3, retry: null, requested: null, endpoint: null,
      message: "The control plane refused to roll back (HTTP 409, revision_conflict): revision 3 is live now; read the deployment again and decide again.",
      next: "Read the deployment again, then decide again."
    }]);
    assert.deepEqual(stub.exchanges.slice(before).map((item) => [item.method, item.path, item.status]), [
      ["GET", `/workspace/deployments/${first}`, 200], ["POST", `/workspace/deployments/${first}/revisions/2/rollback`, 409]
    ]);

    // A region picks its endpoint from the map; a plane that serves another region refers, and is never followed.
    const regionStart = stub.exchanges.length;
    const regional = await python(["region", folder], { ...env, OMEGA_DEPLOY_REGION_ENDPOINTS: JSON.stringify({ eu: stub.url, us: plane.url }) });
    assert.equal(regional.code, 0, regional.stderr);
    assert.deepEqual(regional.printed, ["support-bot      live      revision 1, live 1", "support-bot-eu   live      revision 1, live 1"]);
    assert.deepEqual(regional.steps, [
      { step: "region", status: "live", revision: 1, tokens: [[ACCESS_TOKENS[1], second]] },
      {
        step: "wrong_region", code: "bad_request", status: 400, server: "wrong_region", live: null, retry: null, requested: "us", endpoint: ELSEWHERE,
        message: `The control plane refused to create the deployment (HTTP 400, wrong_region): this control plane serves another region. Set the endpoint for region us to ${ELSEWHERE} in OMEGA_DEPLOY_REGION_ENDPOINTS.`,
        next: `Check ${ELSEWHERE}, then add it for region us to OMEGA_DEPLOY_REGION_ENDPOINTS.`
      },
      {
        step: "rate_limited", code: "rate_limited", status: 429, server: "rate_limited", live: null, retry: 30, requested: null, endpoint: null,
        message: "The control plane refused to list deployments (HTTP 429, rate_limited): too many requests; try again in 30 s.",
        next: "Try again in 30 s."
      }
    ]);
    const eu = stub.exchanges.slice(regionStart);
    assert.deepEqual(eu.map((item) => [item.method, item.path, item.query.region ?? null]), [
      ["POST", "/workspace/deployments", null], ["GET", `/workspace/deployments/${second}`, "eu"], ["GET", "/workspace/deployments", "eu"]
    ]);
    assert.equal((eu[0]?.body as { region?: string } | undefined)?.region, "eu");
    assert.deepEqual(plane.seen.map((item) => [item.method, item.url, item.authorization]), [
      ["POST", "/workspace/deployments", `Bearer ${WORKSPACE_TOKEN}`], ["GET", "/workspace/deployments?region=us", `Bearer ${WORKSPACE_TOKEN}`]
    ]);
    assert.equal((JSON.parse(plane.seen[0]?.body ?? "{}") as { region?: string }).region, "us");
  } finally {
    rmSync(folder, { recursive: true, force: true });
    await plane.close();
    await stub.close();
  }
});
