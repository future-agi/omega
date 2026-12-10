import { describe, expect, it } from "vitest";
import type { ProjectBundle } from "./bundle.js";
import { DeploymentClient, DeploymentClientError, type DeploymentClientOptions } from "./client.js";
import { ControlPlaneError } from "./control-plane.js";

// A create the control plane refuses with wrong_region reports the facts list and get report: the requested region
// when it is a region name, and the endpoint when it is safe to show. One request, nothing followed or retried, and no
// server text unless the caller's decoder supplies it. Deterministic fixtures only: a fake fetch, no network.
const BASE = "https://cp.example/omega";
const COLLECTION = `${BASE}/workspace/deployments`;
const TOKEN = "test-token-for-the-control-plane";
const ID = "dep-0123456789abcdef";
const MAP = "OMEGA_DEPLOY_REGION_ENDPOINTS";
const SERVER_TEXT = "echo-from-the-control-plane";
const SAFE = "https://eu.cp.example/omega";
const BUNDLE: ProjectBundle = {
  root: "/fixed-fake-project", files: [], excluded: [], archive: Buffer.from("fixed-fake-bundle"),
  sha256: "a".repeat(64), contentSha256: "b".repeat(64)
};
const BUILDING = { id: ID, name: "sample", revision: 1, status: "building", url: null, studioUrl: null, message: null };

interface Call { readonly method: string | undefined; readonly url: string }

function json(value: unknown, status: number): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

/** A wrong_region refusal whose error object also carries server text and the token. */
function wrongRegion(detail: unknown): unknown {
  return { error: { code: "wrong_region", message: `${SERVER_TEXT} ${TOKEN}`, detail } };
}

/** Creates through a client for region eu whose control plane answers each request with `answer`; settles to the error. */
function deploy(answer: (method: string | undefined) => Response, refusalMessage?: DeploymentClientOptions["refusalMessage"]) {
  const calls: Call[] = [];
  const fetch = async (url: string, init: RequestInit) => { calls.push({ method: init.method, url }); return answer(init.method); };
  const client = new DeploymentClient({ baseUrl: BASE, token: TOKEN, region: "eu", fetch, ...(refusalMessage === undefined ? {} : { refusalMessage }) });
  return { calls, settled: client.create({ name: "sample", bundle: BUNDLE, pollMs: 1 }).then(() => undefined, (error: unknown) => error) };
}

async function refused(answer: (method: string | undefined) => Response, refusalMessage?: DeploymentClientOptions["refusalMessage"]) {
  const { calls, settled } = deploy(answer, refusalMessage);
  const error = await settled;
  expect(error).toBeInstanceOf(DeploymentClientError);
  expect(error).toBeInstanceOf(ControlPlaneError);
  return { calls, error: error as DeploymentClientError };
}

const onCreate = (detail: unknown) => () => json(wrongRegion(detail), 400);
const served = (place: string, region = "region eu", what = "create the deployment") =>
  `The control plane refused to ${what} (HTTP 400, wrong_region): this control plane serves another region. Set the endpoint for ${region} to ${place} in ${MAP}.`;
const elsewhere = (region = "region eu") => `The control plane refused to create the deployment (HTTP 400, wrong_region): ${region} is served elsewhere.`;
const ONE_POST: readonly Call[] = [{ method: "POST", url: COLLECTION }];

describe("DeploymentClient.create: a wrong_region refusal", () => {
  it.each([SAFE, "http://127.0.0.1:4100", "http://localhost:4100", "http://[::1]:4100"])("reports the safe endpoint %s with the requested region, after one POST", async (place) => {
    const { calls, error } = await refused(onCreate({ requestedRegion: "eu", endpoint: place }));
    expect(error).toMatchObject({ code: "bad_request", status: 400, serverCode: "wrong_region", requestedRegion: "eu", endpoint: place });
    expect(error.message).toBe(served(place));
    expect(error.message).not.toContain(SERVER_TEXT);
    expect(error.message).not.toContain(TOKEN);
    expect(calls).toEqual(ONE_POST);
  });

  it.each<[string, unknown]>([
    ["plain http to another host", "http://eu.cp.example"],
    ["credentials", "https://user:pw@eu.cp.example"],
    ["a query", "https://eu.cp.example/?next=1"],
    ["the token", `https://eu.cp.example/${TOKEN}`],
    ["the token in another case", `https://eu.cp.example/${TOKEN.toUpperCase()}`],
    ["the token percent-encoded", `https://eu.cp.example/%74${TOKEN.slice(1)}`],
    ["non-ASCII text", "https://eu.cp.example/région"],
    ["not text", 5]
  ])("drops an endpoint with %s, keeping the requested region", async (_why, place) => {
    const { calls, error } = await refused(onCreate({ requestedRegion: "eu", endpoint: place }));
    expect(error).toMatchObject({ code: "bad_request", status: 400, serverCode: "wrong_region", requestedRegion: "eu", endpoint: null });
    expect(error.message).toBe(elsewhere());
    expect(error.message).not.toContain(SERVER_TEXT);
    expect(error.message).not.toContain(TOKEN);
    expect(error.message).not.toContain("eu.cp.example");
    expect(calls).toEqual(ONE_POST);
  });

  it("names the requested region only when it is a region name", async () => {
    for (const requested of ["EU", "eu-west", "europewest", 5, undefined]) {
      const { error } = await refused(onCreate({ requestedRegion: requested, endpoint: SAFE }));
      expect(error, String(requested)).toMatchObject({ code: "bad_request", requestedRegion: null, endpoint: SAFE });
      expect(error.message).toBe(served(SAFE, "the requested region"));
    }
    const bare = await refused(onCreate(undefined));
    expect(bare.error).toMatchObject({ code: "bad_request", serverCode: "wrong_region", requestedRegion: null, endpoint: null });
    expect(bare.error.message).toBe(elsewhere("the requested region"));
  });

  it("drops a requested region that holds the token, so a region-shaped token never reaches the message", async () => {
    const token = "abcdefgh";
    const answer = () => json({ error: { code: "wrong_region", detail: { requestedRegion: token } } }, 400);
    const client = new DeploymentClient({ baseUrl: BASE, token, region: "eu", fetch: async () => answer() });
    const error = await client.create({ name: "sample", bundle: BUNDLE, pollMs: 1 }).then(() => undefined, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(DeploymentClientError);
    expect(error).toMatchObject({ code: "bad_request", serverCode: "wrong_region", requestedRegion: null, endpoint: null });
    expect((error as Error).message).toBe(elsewhere("the requested region"));
  });

  it("reports a refused poll the same way, after one POST and one GET", async () => {
    const { calls, error } = await refused((method) => method === "POST" ? json(BUILDING, 202) : json(wrongRegion({ requestedRegion: "eu", endpoint: SAFE }), 400));
    expect(error).toMatchObject({ code: "bad_request", status: 400, serverCode: "wrong_region", requestedRegion: "eu", endpoint: SAFE });
    expect(error.message).toBe(served(SAFE, "region eu", "read the deployment"));
    expect(calls).toEqual([{ method: "POST", url: COLLECTION }, { method: "GET", url: `${COLLECTION}/${ID}?region=eu` }]);
  });

  it("shows server text only through the caller's decoder, called once with the parsed body, and keeps the facts", async () => {
    const body = wrongRegion({ requestedRegion: "eu", endpoint: SAFE });
    const seen: unknown[] = [];
    const decoded = await refused(() => json(body, 400), (parsed) => { seen.push(parsed); return `${SERVER_TEXT}: deploy to eu`; });
    expect(decoded.error.message).toBe(`${SERVER_TEXT}: deploy to eu`);
    expect(decoded.error).toMatchObject({ code: "bad_request", status: 400, serverCode: "wrong_region", requestedRegion: "eu", endpoint: SAFE });
    expect(seen).toEqual([body]);
    expect(decoded.calls).toEqual(ONE_POST);

    const declined = await refused(() => json(body, 400), () => undefined);
    expect(declined.error.message).toBe(served(SAFE));
    expect(declined.error).toMatchObject({ requestedRegion: "eu", endpoint: SAFE });
  });
});

describe("DeploymentClient.create: other refusals carry no region facts", () => {
  const detail = { requestedRegion: "eu", endpoint: SAFE };

  it.each<[string, number, unknown]>([
    ["another 400 error code", 400, { error: { code: "bad_input", message: SERVER_TEXT, detail } }],
    ["a top-level wrong_region code", 400, { code: "wrong_region", message: SERVER_TEXT, detail }],
    ["wrong_region on a 409", 409, wrongRegion(detail)]
  ])("%s", async (_why, status, body) => {
    const { calls, settled } = deploy(() => json(body, status));
    const error = await settled;
    expect(error).toBeInstanceOf(ControlPlaneError);
    expect(error).not.toHaveProperty("requestedRegion", "eu");
    expect(error).not.toHaveProperty("endpoint", SAFE);
    expect((error as Error).message).toBe(`The control plane refused the deploy (${status}).`);
    expect((error as Error).message).not.toContain(SERVER_TEXT);
    expect(calls).toEqual(ONE_POST);
  });
});
