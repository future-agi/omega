// F-L07-01 (framework audit, verify V01 cases a-j): the provider's HTTP server bound 127.0.0.1 and checked
// nothing else, so a web page could start jobs with a cross-site "simple" POST, a DNS-rebinding page was
// served under its own Host (and /manifest reflected it), and any body size was read whole. One case per
// refusal, each over real HTTP (node:http, so Host and Origin can be set as a browser or rebinding page would).
import { request as httpRequest } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import {
  runOmegaLocalWorkflowRuntimeProviderKit,
  startOmegaLocalWorkflowRuntimeProvider,
  type OmegaLocalWorkflowRuntimeProvider
} from "./index.js";

interface Reply {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly json?: Record<string, unknown>;
  readonly text: string;
}

function send(url: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Reply> {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      host: "127.0.0.1",
      port: target.port,
      path: target.pathname,
      method: options.method ?? "POST",
      headers: options.headers ?? {},
      // One connection per request: a pooled socket would outlive a provider the test restarts.
      agent: false
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json: Record<string, unknown> | undefined;
        try {
          json = JSON.parse(text) as Record<string, unknown>;
        } catch {
          json = undefined;
        }
        resolve({ status: response.statusCode ?? 0, headers: response.headers, ...(json !== undefined ? { json } : {}), text });
      });
    });
    request.on("error", reject);
    request.end(options.body);
  });
}

const packet = (invocation: Record<string, unknown>) => JSON.stringify({
  protocol: "omega-runtime-adapter-bridge/v0",
  adapterId: "boundary_rt",
  invocation: { operation: "workflow_run", objective: "from a web page", ...invocation }
});

describe("@omega/workflow-local-provider request boundary", () => {
  let provider: OmegaLocalWorkflowRuntimeProvider | undefined;
  let calls: string[] = [];
  const start = async (config: Parameters<typeof startOmegaLocalWorkflowRuntimeProvider>[0] = {}) => {
    calls = [];
    provider = await startOmegaLocalWorkflowRuntimeProvider({
      id: "boundary_rt",
      handler: (request) => {
        calls.push(request.id);
        return { status: "succeeded", output: `ran ${request.objective}` };
      },
      ...config
    });
    return provider;
  };
  const json = (extra: Record<string, string> = {}) => ({ ...provider!.headers, "content-type": "application/json", ...extra });

  afterEach(async () => {
    await provider?.close();
    provider = undefined;
  });

  it("answers an authenticated JSON job (the control every refusal below is measured against)", async () => {
    const p = await start();
    const reply = await send(p.url, { headers: json(), body: packet({ id: "inv-ok" }) });
    expect(reply.status).toBe(200);
    expect(reply.json).toMatchObject({ id: "inv-ok", status: "succeeded" });
    expect(calls).toEqual(["inv-ok"]);
    expect(p.headers).toEqual({ authorization: `Bearer ${p.token}` });
    expect(p.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("refuses a job without the bearer token, and with a wrong one (401)", async () => {
    const p = await start();
    const none = await send(p.url, { headers: { "content-type": "application/json" }, body: packet({ id: "inv-none" }) });
    const wrong = await send(p.url, { headers: json({ authorization: "Bearer not-the-provider-token" }), body: packet({ id: "inv-wrong" }) });
    expect(none.status).toBe(401);
    expect(none.headers["www-authenticate"]).toBe('Bearer realm="omega-workflow-provider"');
    expect(none.json).toMatchObject({ status: "failed", code: "token_required", output: expect.stringContaining("Authorization: Bearer") });
    expect(wrong.status).toBe(401);
    expect(wrong.json).toMatchObject({ status: "failed", code: "token_required" });
    expect(calls).toEqual([]);
  });

  it("refuses a status read without the bearer token (401), so a job's result is not readable by id", async () => {
    const p = await start();
    await send(p.url, { headers: json(), body: packet({ id: "inv-secret" }) });
    const statusUrl = p.statusUrl.replace("{invocationId}", "inv-secret");
    expect((await send(statusUrl, { method: "GET" })).status).toBe(401);
    const authed = await send(statusUrl, { method: "GET", headers: { ...p.headers } });
    expect(authed.status).toBe(200);
    expect(authed.json).toMatchObject({ id: "inv-secret", status: "succeeded" });
  });

  it("refuses a body not declared application/json (415), the no-preflight request a page can send cross-site", async () => {
    const p = await start();
    const reply = await send(p.url, { headers: json({ "content-type": "text/plain;charset=UTF-8" }), body: packet({ id: "inv-text" }) });
    expect(reply.status).toBe(415);
    expect(reply.json).toEqual({ status: "failed", code: "content_type_not_json", output: "Request refused: the body must be sent as Content-Type: application/json." });
    expect(calls).toEqual([]);
  });

  it("refuses a browser Origin that is not allowlisted (403), even with the token", async () => {
    const p = await start();
    const reply = await send(p.url, { headers: json({ origin: "https://evil.example" }), body: packet({ id: "inv-origin" }) });
    expect(reply.status).toBe(403);
    expect(reply.json).toEqual({ status: "failed", code: "origin_not_allowed", output: "Request refused: browser origin is not in this provider's allowedOrigins." });
    expect(reply.headers["access-control-allow-origin"]).toBeUndefined();
    expect(calls).toEqual([]);
  });

  it("serves an allowlisted origin with CORS headers, including the preflight", async () => {
    const p = await start({ allowedOrigins: ["https://studio.example.com"] });
    const preflight = await send(p.url, { method: "OPTIONS", headers: { origin: "https://studio.example.com", "access-control-request-method": "POST" } });
    expect(preflight.status).toBe(204);
    expect(preflight.headers["access-control-allow-origin"]).toBe("https://studio.example.com");
    expect(String(preflight.headers["access-control-allow-headers"])).toContain("authorization");
    const reply = await send(p.url, { headers: json({ origin: "https://studio.example.com" }), body: packet({ id: "inv-studio" }) });
    expect(reply.status).toBe(200);
    expect(reply.headers["access-control-allow-origin"]).toBe("https://studio.example.com");
    expect(calls).toEqual(["inv-studio"]);
  });

  it("refuses a DNS-rebinding Host (421) on every route, and the manifest never names a requested host", async () => {
    const p = await start();
    const port = new URL(p.url).port;
    const rebound = await send(p.url, { headers: json({ host: `attacker.example:${port}` }), body: packet({ id: "inv-rebind" }) });
    const manifest = await send(p.manifestUrl, { method: "GET", headers: { host: `attacker.example:${port}` } });
    expect(rebound.status).toBe(421);
    expect(rebound.json).toEqual({ status: "failed", code: "host_not_allowed", output: `Request refused: the Host header must be 127.0.0.1:${port} or localhost:${port}.` });
    expect(manifest.status).toBe(421);
    expect(manifest.json).toMatchObject({ status: "failed", code: "host_not_allowed" });
    expect(manifest.text).not.toContain("attacker.example");
    const viaLocalhost = await send(p.manifestUrl, { method: "GET", headers: { host: `localhost:${port}` } });
    expect(viaLocalhost.status).toBe(200);
    expect(viaLocalhost.json).toMatchObject({ endpoint: p.url });
    expect(calls).toEqual([]);
  });

  it("refuses a body over maxRequestBytes (413) without keeping it, and keeps serving", async () => {
    const p = await start({ maxRequestBytes: 64 * 1024 });
    const big = " ".repeat(64 * 1024) + packet({ id: "inv-big" });
    const declared = await send(p.url, { headers: json(), body: big });
    const chunked = await send(p.url, { headers: json({ "transfer-encoding": "chunked" }), body: big });
    expect(declared.status).toBe(413);
    expect(declared.json).toEqual({ status: "failed", code: "body_too_large", output: "Request refused: the body is larger than this provider's maxRequestBytes (65536 bytes)." });
    expect(chunked.status).toBe(413);
    expect(chunked.json).toMatchObject({ status: "failed", code: "body_too_large" });
    expect(calls).toEqual([]);
    expect((await send(p.url, { headers: json(), body: packet({ id: "inv-after" }) })).status).toBe(200);
  });

  // Lead ruling 206: every refusal of the request boundary names its rule in `code`, so a caller (and the
  // conformance checks) can tell one refusal from another without reading the message.
  it("refuses a body that is not valid JSON, or not a JSON object (400), each with its code", async () => {
    const p = await start();
    const notJson = await send(p.url, { headers: json(), body: "{\"protocol\":" });
    const notObject = await send(p.url, { headers: json(), body: "[1, 2]" });
    expect(notJson.status).toBe(400);
    expect(notJson.json).toEqual({ status: "failed", code: "body_not_json", output: "Request refused: the body is not valid JSON." });
    expect(notObject.status).toBe(400);
    expect(notObject.json).toEqual({ status: "failed", code: "body_not_object", output: "Request refused: the body must be a JSON object." });
    expect(calls).toEqual([]);
  });

  it("refuses invocation metadata.workflowApprovals on any operation (400)", async () => {
    const p = await start();
    for (const operation of ["workflow_run", "workflow_resume"]) {
      const reply = await send(p.url, {
        headers: json(),
        body: packet({ id: `inv-${operation}`, operation, metadata: { workflowApprovals: { "ship-gate": { approved: true } } } })
      });
      expect(reply.status).toBe(400);
      expect(reply.json).toMatchObject({ status: "failed", code: "workflow_approvals_not_accepted", output: expect.stringContaining("metadata.workflowApprovals is not accepted") });
    }
    expect(calls).toEqual([]);
  });

  it("the default handler takes the cross-site simple request of case (j) no more", async () => {
    provider = await startOmegaLocalWorkflowRuntimeProvider({ id: "boundary_rt" });
    const reply = await send(provider.url, {
      headers: { "content-type": "text/plain;charset=UTF-8", origin: "https://evil.example" },
      body: packet({ id: "inv-l1" })
    });
    expect(reply.status).toBe(403);
    expect(reply.json?.output).not.toContain("local workflow completed");
  });

  it("takes a configured token and refuses one that cannot be a bearer token", async () => {
    const p = await start({ token: "fixed-token-for-two-processes" });
    expect(p.token).toBe("fixed-token-for-two-processes");
    expect((await send(p.url, { headers: json(), body: packet({ id: "inv-fixed" }) })).status).toBe(200);
    await expect(startOmegaLocalWorkflowRuntimeProvider({ token: "short" })).rejects.toThrow(/at least 16 characters/);
    await expect(startOmegaLocalWorkflowRuntimeProvider({ token: "has spaces in the token" })).rejects.toThrow(/at least 16 characters/);
    await expect(startOmegaLocalWorkflowRuntimeProvider({ allowedOrigins: ["https://studio.example.com/"] })).rejects.toThrow(/is not an origin/);
    await expect(startOmegaLocalWorkflowRuntimeProvider({ maxRequestBytes: 0 })).rejects.toThrow(/maxRequestBytes/);
  });

  it("the package kit passes every request-boundary gate and keeps the token out of its evidence", async () => {
    const kit = await runOmegaLocalWorkflowRuntimeProviderKit({ id: "boundary_kit", maxRequestBytes: 64 * 1024 });
    // Lead ruling 175: the approvals gate needs a run that waits at an approval, and the local kit's job
    // does not wait (it resumes nothing), so the kit has six refusal gates after the control, 14 in all.
    // The local server's 400 for metadata.workflowApprovals is pinned above, case by case.
    expect(kit.report.gates.map((gate) => [gate.id, gate.status])).toEqual([
      ["manifest_schema", "passed"],
      ["readiness_ready", "passed"],
      ["lifecycle_promoted", "passed"],
      ["invocation_succeeded", "passed"],
      ["status_poll_succeeded", "passed"],
      ["request_boundary_control", "passed"],
      ["request_boundary_credential", "passed"],
      ["request_boundary_status_credential", "passed"],
      ["request_boundary_content_type", "passed"],
      ["request_boundary_origin", "passed"],
      ["request_boundary_host", "passed"],
      ["request_boundary_body_size", "passed"],
      ["registry_payload", "passed"],
      ["no_secret_values", "passed"]
    ]);
    expect(kit.report.gates.find((gate) => gate.id === "no_secret_values")?.metadata).toMatchObject({ checkedSubstringCount: 1, matchCount: 0 });
    // Lead ruling 206: each of the four request checks passed on its own status and code.
    const evidence = (id: string) => kit.report.gates.find((gate) => gate.id === id)?.metadata;
    expect(["request_boundary_content_type", "request_boundary_origin", "request_boundary_host", "request_boundary_body_size"].map(evidence)).toEqual([
      { statusCode: 415, code: "content_type_not_json" },
      { statusCode: 403, code: "origin_not_allowed" },
      { statusCode: 421, code: "host_not_allowed" },
      { statusCode: 413, code: "body_too_large" }
    ]);
    expect(kit.ready).toBe(true);
  });

  // Lead ruling 175 (c): there is no automatic rotation. A token is rotated by restarting the provider
  // with a new one, and from then on the old token is refused.
  it("rotates the token only by a restart with a new token: the old token then gets 401", async () => {
    const before = await start({ token: "old-provider-token-0001" });
    const port = Number(new URL(before.url).port);
    const oldHeaders = { authorization: "Bearer old-provider-token-0001", "content-type": "application/json" };
    expect((await send(before.url, { headers: oldHeaders, body: packet({ id: "inv-before" }) })).status).toBe(200);
    await before.close();
    provider = undefined;
    const after = await start({ token: "new-provider-token-0002", port });
    expect(after.url).toBe(before.url);
    const refused = await send(after.url, { headers: oldHeaders, body: packet({ id: "inv-old-token" }) });
    expect(refused.status).toBe(401);
    expect(refused.json).toEqual({ status: "failed", code: "token_required", output: "Request refused: send the provider's token as Authorization: Bearer <token>." });
    expect(refused.headers["www-authenticate"]).toBe('Bearer realm="omega-workflow-provider"');
    const statusRefused = await send(after.statusUrl.replace("{invocationId}", "inv-before"), { method: "GET", headers: { authorization: "Bearer old-provider-token-0001" } });
    expect(statusRefused.status).toBe(401);
    expect((await send(after.url, { headers: json(), body: packet({ id: "inv-new-token" }) })).status).toBe(200);
    expect(calls).toEqual(["inv-new-token"]);
  });
});
