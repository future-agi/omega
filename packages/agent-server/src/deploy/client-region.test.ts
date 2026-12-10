import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { bundleProject } from "./bundle.js";
import * as deployClient from "./client.js";
import { ControlPlaneError, deploymentIdempotencyKey, deploymentRequest } from "./control-plane.js";

// A region on the deployments client: chosen locally, asserted on reads, sent with each create, and a wrong_region
// refusal's referral reported as facts, never followed. Deterministic fixtures only: a fake fetch, no network.
const { DeploymentClient, DeploymentClientError } = deployClient;
const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const BASE = "https://cp.example/omega";
const COLLECTION = `${BASE}/workspace/deployments`;
const TOKEN = "test-token-for-the-control-plane";
const ID = "dep-0123456789abcdef";
const MAP = "OMEGA_DEPLOY_REGION_ENDPOINTS";
const MAP_ERROR = `${MAP} must be a JSON object of lowercase region names and HTTPS endpoints (HTTP only for loopback), without credentials, query, fragment or whitespace.`;
const NAME_ERROR = "region must be a lowercase region name.";

interface Call { readonly url: string; readonly init: RequestInit }
type Answer = (url: string, init: RequestInit) => Response | Promise<Response>;

function regional(answer: Answer, region: unknown = "eu", token = TOKEN) {
  const calls: Call[] = [];
  const fetch = async (url: string, init: RequestInit) => { calls.push({ url, init }); return answer(url, init); };
  // Built through a cast: the option is new, and the request must reach the assertions below.
  const options = { baseUrl: BASE, token, fetch, region } as unknown as deployClient.DeploymentClientOptions;
  return { calls, client: new DeploymentClient(options) };
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

function header(call: Call | undefined, name: string): string | null {
  return new Headers(call?.init.headers).get(name);
}

async function failure(promise: Promise<unknown>): Promise<deployClient.DeploymentClientError> {
  const caught = await promise.then(() => undefined, (error: unknown) => error);
  expect(caught).toBeInstanceOf(DeploymentClientError);
  return caught as deployClient.DeploymentClientError;
}

function regionalBaseUrl(region: unknown, env: Readonly<Record<string, string | undefined>>): string {
  const exported = (deployClient as unknown as Readonly<Record<string, unknown>>).regionalBaseUrl;
  expect(exported, "regionalBaseUrl is exported next to DeploymentClient").toBeTypeOf("function");
  return (exported as (region: unknown, env: Readonly<Record<string, string | undefined>>) => string)(region, env);
}

const VIEW = { id: ID, name: "sample", revision: 3, status: "live", url: null, studioUrl: null, message: null, liveRevision: 3 };
const DETAIL = { ...VIEW, revisions: [{ revision: 3, status: "live" }] };

describe("DeploymentClient region: reads", () => {
  it("asserts the region on list, find, get and revisions with ?region=", async () => {
    const { calls, client } = regional((url) => json(url.startsWith(`${COLLECTION}?`) ? { deployments: [VIEW] } : DETAIL));
    expect((await client.list()).map((item) => item.id)).toEqual([ID]);
    expect((await client.find("sample")).id).toBe(ID);
    expect((await client.get(ID)).id).toBe(ID);
    expect((await client.revisions(ID)).id).toBe(ID);
    expect(calls.map((call) => [call.init.method, call.url])).toEqual([
      ["GET", `${COLLECTION}?region=eu`], ["GET", `${COLLECTION}?region=eu`], ["GET", `${COLLECTION}/${ID}?region=eu`], ["GET", `${COLLECTION}/${ID}?region=eu`]
    ]);
  });

  it("leaves health, logs and every change URL as they were", async () => {
    const { calls, client } = regional(() => json(DETAIL));
    await client.health(ID).catch(() => undefined);
    await client.rollback(ID, 2, { expectLive: 3 }).catch(() => undefined);
    await client.rotateToken(ID, { onAccessToken: () => undefined }).catch(() => undefined);
    await client.delete(ID).catch(() => undefined);
    const events = client.logs(ID, { source: "runtime" })[Symbol.asyncIterator]();
    await events.next().catch(() => undefined);
    expect(calls.map((call) => call.url)).toEqual([
      `${COLLECTION}/${ID}/health`, `${COLLECTION}/${ID}/revisions/2/rollback`, `${COLLECTION}/${ID}/access-token`, `${COLLECTION}/${ID}`,
      `${COLLECTION}/${ID}/logs?source=runtime&follow=false`
    ]);
  });

  it("sends no region query without a region", async () => {
    const calls: string[] = [];
    const client = new DeploymentClient({ baseUrl: BASE, token: TOKEN, fetch: async (url) => { calls.push(url); return json({ deployments: [] }); } });
    await client.list();
    expect(calls).toEqual([COLLECTION]);
  });
});

describe("DeploymentClient region: create", () => {
  const created = (_url: string, init: RequestInit) => json({
    id: ID, name: "serve-fixture", revision: 1, status: init.method === "POST" ? "building" : "live", url: null, studioUrl: null, message: null
  }, init.method === "POST" ? 202 : 200);

  it("sends the region in the create body and its Idempotency-Key, and asserts it on each poll", async () => {
    const bundle = bundleProject(FIXTURE);
    const { calls, client } = regional(created);
    expect((await client.create({ name: "serve-fixture", bundle, pollMs: 1 })).status).toBe("live");
    const expected = deploymentRequest({ name: "serve-fixture", bundle, region: "eu" });
    expect([calls[0]!.init.method, calls[0]!.url]).toEqual(["POST", COLLECTION]);
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual(JSON.parse(JSON.stringify(expected)));
    expect(header(calls[0], "idempotency-key")).toBe(deploymentIdempotencyKey(expected));
    expect(header(calls[0], "idempotency-key")).not.toBe(deploymentIdempotencyKey(deploymentRequest({ name: "serve-fixture", bundle })));
    expect(calls.length).toBeGreaterThan(1);
    expect(calls.slice(1).map((call) => [call.init.method, call.url])).toEqual(calls.slice(1).map(() => ["GET", `${COLLECTION}/${ID}?region=eu`]));
  });

  it("keeps the client's region when the input names the same one or leaves it unset, and refuses another before any request", async () => {
    const bundle = bundleProject(FIXTURE);
    const key = deploymentIdempotencyKey(deploymentRequest({ name: "serve-fixture", bundle, region: "eu" }));
    for (const input of [{ region: "eu" }, { region: undefined }]) {
      const { calls, client } = regional(created);
      await client.create({ name: "serve-fixture", bundle, pollMs: 1, ...input } as deployClient.DeploymentCreateInput);
      expect(header(calls[0], "idempotency-key")).toBe(key);
    }
    const { calls, client } = regional(created);
    expect(await failure(client.create({ name: "serve-fixture", bundle, region: "us" }))).toMatchObject({ code: "invalid_request" });
    expect(calls).toHaveLength(0);
  });
});

describe("DeploymentClient region: the name", () => {
  it.each(["EU", "e", "europewest", "e1", "eu-west", " eu", "eu ", "", "eü", 5, null])("refuses %j before any request", (region) => {
    expect(() => regional(() => json({ deployments: [] }), region)).toThrow(NAME_ERROR);
  });

  it.each(["eu", "us", "abcdefgh"])("accepts %s", (region) => {
    expect(() => regional(() => json({ deployments: [] }), region)).not.toThrow();
  });
});

describe("regionalBaseUrl", () => {
  const MAPPED = JSON.stringify({
    eu: "https://eu.cp.example/omega", local: "http://127.0.0.1:4000", here: "http://localhost:4000/omega", six: "http://[::1]:4000"
  });

  it("returns the endpoint the map names for the region, https or loopback http", () => {
    expect(regionalBaseUrl("eu", { [MAP]: MAPPED })).toBe("https://eu.cp.example/omega");
    expect(regionalBaseUrl("local", { [MAP]: MAPPED })).toBe("http://127.0.0.1:4000");
    expect(regionalBaseUrl("here", { [MAP]: MAPPED })).toBe("http://localhost:4000/omega");
    expect(regionalBaseUrl("six", { [MAP]: MAPPED })).toBe("http://[::1]:4000");
  });

  it("refuses a region that is not a lowercase region name, before reading the map", () => {
    for (const region of ["EU", "e", "europewest", "e1", "", 5]) {
      expect(() => regionalBaseUrl(region, { [MAP]: "not json" })).toThrow(NAME_ERROR);
    }
  });

  it("asks for the region to be added when the map is unset or does not name it", () => {
    const missing = `Add region eu to ${MAP} with its control-plane endpoint before deploying.`;
    expect(() => regionalBaseUrl("eu", {})).toThrow(missing);
    expect(() => regionalBaseUrl("eu", { [MAP]: JSON.stringify({ us: "https://us.cp.example" }) })).toThrow(missing);
  });

  it.each([
    "not json", "null", "[]", "\"https://eu.cp.example\"", "5",
    JSON.stringify({ EU: "https://eu.cp.example" }),
    JSON.stringify({ e: "https://eu.cp.example" }),
    JSON.stringify({ eu: 5 }),
    JSON.stringify({ eu: null }),
    JSON.stringify({ eu: "http://eu.cp.example" }),
    JSON.stringify({ eu: "ftp://eu.cp.example" }),
    JSON.stringify({ eu: "eu.cp.example" }),
    JSON.stringify({ eu: "https:///omega" }),
    JSON.stringify({ eu: "https://user:pw@eu.cp.example" }),
    JSON.stringify({ eu: "https://@eu.cp.example" }),
    JSON.stringify({ eu: "https://eu.cp.example?next=1" }),
    JSON.stringify({ eu: "https://eu.cp.example/#top" }),
    JSON.stringify({ eu: "https://eu.cp.example/a b" }),
    JSON.stringify({ eu: "https://eu.cp.example/a\tb" }),
    JSON.stringify({ eu: "https://eu.cp.example\\omega" }),
    JSON.stringify({ eu: "https://eu.cp.example:99999" }),
    JSON.stringify({ eu: "https://eu.cp.example", us: "http://us.cp.example" }),
    "{\"__proto__\":\"https://eu.cp.example\"}"
  ])("checks the whole map and refuses %s", (raw) => {
    expect(() => regionalBaseUrl("eu", { [MAP]: raw })).toThrow(MAP_ERROR);
  });
});

describe("DeploymentClient region: wrong_region", () => {
  const SERVER_TEXT = "echo-from-the-control-plane";
  const refusal = (detail: unknown, status = 400, token = TOKEN) =>
    regional(() => json({ error: { code: "wrong_region", message: `${SERVER_TEXT} ${token}`, detail } }, status), "eu", token);
  const served = (place: string) =>
    `The control plane refused to list deployments (HTTP 400, wrong_region): this control plane serves another region. Set the endpoint for region eu to ${place} in ${MAP}.`;
  const elsewhere = "The control plane refused to list deployments (HTTP 400, wrong_region): region eu is served elsewhere.";

  it.each(["https://eu.cp.example/omega", "http://127.0.0.1:4100", "http://localhost:4100", "http://[::1]:4100"])("reports the safe endpoint %s with the requested region", async (place) => {
    const error = await failure(refusal({ requestedRegion: "eu", endpoint: place }).client.list());
    expect(error).toMatchObject({ code: "bad_request", status: 400, serverCode: "wrong_region", requestedRegion: "eu", endpoint: place });
    expect(error.message).toBe(served(place));
  });

  it.each([
    ["plain http to another host", "http://eu.cp.example"],
    ["credentials", "https://user:pw@eu.cp.example"],
    ["a query", "https://eu.cp.example/?next=1"],
    ["a fragment", "https://eu.cp.example/#top"],
    ["whitespace", "https://eu.cp.example/a b"],
    ["a control character", "https://eu.cp.example/a\u0007b"],
    ["a backslash", "https://eu.cp.example\\omega"],
    ["non-ASCII text", "https://eu.cp.example/région"],
    ["more than 2048 characters", `https://eu.cp.example/${"a".repeat(2048)}`],
    ["the token", `https://eu.cp.example/${TOKEN}`],
    ["the token in another case", `https://eu.cp.example/${TOKEN.toUpperCase()}`],
    ["the token percent-encoded", `https://eu.cp.example/%74${TOKEN.slice(1)}`],
    ["another scheme", "javascript:alert(1)"],
    ["not text", 5]
  ])("drops an endpoint with %s, keeping the requested region", async (_why, place) => {
    const error = await failure(refusal({ requestedRegion: "eu", endpoint: place }).client.list());
    expect(error).toMatchObject({ code: "bad_request", status: 400, serverCode: "wrong_region", requestedRegion: "eu", endpoint: null });
    expect(error.message).toBe(elsewhere);
    expect(error.message).not.toContain(TOKEN);
    expect(error.message).not.toContain(SERVER_TEXT);
  });

  it("drops a requested region that holds the token, so a region-shaped token never reaches the message", async () => {
    const token = "abcdefgh";
    const error = await failure(refusal({ requestedRegion: token }, 400, token).client.list());
    expect(error).toMatchObject({ code: "bad_request", status: 400, serverCode: "wrong_region", requestedRegion: null, endpoint: null });
    expect(error.message).not.toContain(token);
  });

  it("names the requested region only when it is a region name", async () => {
    for (const requested of ["EU", "eu-west", 5, undefined]) {
      const error = await failure(refusal({ requestedRegion: requested, endpoint: "https://eu.cp.example" }).client.list());
      expect(error).toMatchObject({ requestedRegion: null, endpoint: "https://eu.cp.example" });
      expect(error.message).toBe(
        `The control plane refused to list deployments (HTTP 400, wrong_region): this control plane serves another region. Set the endpoint for the requested region to https://eu.cp.example in ${MAP}.`
      );
    }
    const bare = await failure(refusal(undefined).client.list());
    expect(bare).toMatchObject({ requestedRegion: null, endpoint: null });
    expect(bare.message).toBe("The control plane refused to list deployments (HTTP 400, wrong_region): the requested region is served elsewhere.");
  });

  it("reads the referral only from a 400 whose error object says wrong_region", async () => {
    const detail = { requestedRegion: "eu", endpoint: "https://eu.cp.example" };
    const conflict = await failure(refusal(detail, 409).client.list());
    expect(conflict).toMatchObject({ code: "conflict", requestedRegion: null, endpoint: null });
    expect(conflict.message).not.toContain("eu.cp.example");
    const topLevel = await failure(regional(() => json({ code: "wrong_region", detail }, 400)).client.list());
    expect(topLevel).toMatchObject({ code: "bad_request", requestedRegion: null, endpoint: null });
    expect(topLevel.message).toBe("The control plane refused to list deployments (HTTP 400, wrong_region): it did not accept the request.");
    const outerDetail = await failure(regional(() => json({ error: { code: "wrong_region" }, detail }, 400)).client.list());
    expect(outerDetail).toMatchObject({ requestedRegion: null, endpoint: null });
    expect(outerDetail.message).toBe("The control plane refused to list deployments (HTTP 400, wrong_region): the requested region is served elsewhere.");
    const other = await failure(regional(() => json({ error: { code: "bad_input", detail } }, 400)).client.list());
    expect(other).toMatchObject({ requestedRegion: null, endpoint: null });
  });

  it("follows and retries nothing: one request, no redirect, nothing sent to the referral", async () => {
    const place = "https://eu.cp.example/omega";
    const { calls, client } = refusal({ requestedRegion: "eu", endpoint: place });
    await failure(client.get(ID));
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`${COLLECTION}/${ID}?region=eu`);
    expect(calls[0]!.init.redirect).toBe("error");
    expect(calls.some((call) => call.url.startsWith("https://eu.cp.example"))).toBe(false);

    const created = refusal({ requestedRegion: "eu", endpoint: place });
    const caught = await created.client.create({ name: "serve-fixture", bundle: bundleProject(FIXTURE) }).then(() => undefined, (error: unknown) => error);
    expect(caught).toBeInstanceOf(ControlPlaneError);
    expect((caught as Error).message).not.toContain(SERVER_TEXT);
    expect((caught as Error).message).not.toContain(TOKEN);
    expect(created.calls.map((call) => [call.init.method, call.url])).toEqual([["POST", COLLECTION]]);
  });
});
