import { describe, expect, it } from "vitest";
import type { ProjectBundle } from "./bundle.js";
import { DeploymentClient, DeploymentClientError } from "./client.js";
import { referralRegion } from "./region.js";

// A wrong_region refusal never reports a token-shaped requested region. The control plane echoes the caller's token, or
// a credential-shaped string, as detail.requestedRegion; list(), get(), and create() with its status polls drop it from
// requestedRegion, the message, toString, JSON and the cause chain. A region name that does not hold the token is still
// reported. Deterministic fixtures only: a fake fetch, no network. Every credential-shaped value here is synthetic.
const BASE = "https://cp.example/omega";
const TOKEN = "test-token-for-the-control-plane";
const ID = "dep-0123456789abcdef";
const BUNDLE: ProjectBundle = {
  root: "/fixed-fake-project", files: [], excluded: [], archive: Buffer.from("fixed-fake-bundle"),
  sha256: "a".repeat(64), contentSha256: "b".repeat(64)
};
const BUILDING = { id: ID, name: "sample", revision: 1, status: "building", url: null, studioUrl: null, message: null };

// JWT-shaped test data only: the last segment is deterministic filler, not a signature.
const JWT_FIXTURE = [
  Buffer.from(JSON.stringify({ alg: "HS256" })).toString("base64url"),
  Buffer.from(JSON.stringify({ sub: "test-user" })).toString("base64url"),
  Buffer.alloc(19, 0xa5).toString("base64url")
].join(".");

const API_KEY_FIXTURE = `sk-${Buffer.alloc(32, 0x61).toString("base64url")}`;
const HEX_FIXTURE = Buffer.alloc(20, 0xab).toString("hex");
const APPENDED_TOKEN_FIXTURE = `synthetic-${Buffer.alloc(18, 0x6a).toString("base64url")}`;

/** [label, the client's token, detail.requestedRegion the control plane sends back]: never reported. */
const DROPPED: readonly (readonly [string, string, string])[] = [
  ["a region-shaped token", "abcdefgh", "abcdefgh"],
  ["a region-shaped token in upper case", "ABCDEFGH", "abcdefgh"],
  ["a two-letter token", "zq", "zq"],
  ["a region holding the token", "abcd", "xabcdy"],
  ["a region name with the token appended", "abcdef", "euabcdef"],
  ["an API-key-shaped token", API_KEY_FIXTURE, API_KEY_FIXTURE],
  ["a JWT-shaped token", JWT_FIXTURE, JWT_FIXTURE],
  ["a Bearer value", "synthetic-bearer-0123456789", "Bearer synthetic-bearer-0123456789"],
  ["a 40-hex token", HEX_FIXTURE, HEX_FIXTURE],
  ["a region string with a token appended", APPENDED_TOKEN_FIXTURE, `eu-${APPENDED_TOKEN_FIXTURE}`],
  ["a region string with a space and a token", "abcdefgh", "eu abcdefgh"]
];

/** [detail.requestedRegion, the requestedRegion reported] with an ordinary token: unchanged by the token check. */
const KEPT: readonly (readonly [string, string | null])[] = [
  ["eu", "eu"], ["us", "us"], ["apac", "apac"], ["useast", "useast"], ["us-east-1", null]
];

const elsewhere = (what: string, region: string | null) =>
  `The control plane refused to ${what} (HTTP 400, wrong_region): ${region === null ? "the requested region" : `region ${region}`} is served elsewhere.`;

function json(value: unknown, status: number): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

function refusal(requestedRegion: string): Response {
  return json({ error: { code: "wrong_region", detail: { requestedRegion } } }, 400);
}

type Path = "list" | "get" | "create" | "poll";
const PATHS: readonly (readonly [Path, string])[] = [
  ["list", "list deployments"], ["get", "read the deployment"], ["create", "create the deployment"], ["poll", "read the deployment"]
];

/** Settles one request path against a control plane that refuses with wrong_region; returns the error. */
async function refused(path: Path, token: string, requestedRegion: string): Promise<DeploymentClientError> {
  const fetch = async (_url: string, init: RequestInit) =>
    path === "poll" && init.method === "POST" ? json(BUILDING, 202) : refusal(requestedRegion);
  const client = new DeploymentClient({ baseUrl: BASE, token, region: "eu", fetch });
  const pending = path === "list" ? client.list() : path === "get" ? client.get(ID) : client.create({ name: "sample", bundle: BUNDLE, pollMs: 1 });
  const caught = await pending.then(() => undefined, (error: unknown) => error);
  expect(caught).toBeInstanceOf(DeploymentClientError);
  return caught as DeploymentClientError;
}

/** Every text the error shows: its message, toString, JSON, and each cause's message and toString. */
function shown(error: unknown): string {
  const texts: string[] = [JSON.stringify(error)];
  for (let current: unknown = error, depth = 0; current !== undefined && current !== null && depth < 8; depth += 1) {
    texts.push(String(current));
    if (current instanceof Error) texts.push(current.message);
    current = current instanceof Error ? current.cause : undefined;
  }
  return texts.join("\n").toLowerCase();
}

describe("wrong_region referral: a token-shaped requested region is never reported", () => {
  for (const [label, token, requested] of DROPPED) {
    it.each(PATHS)(`drops ${label} on %s`, async (path, what) => {
      const error = await refused(path, token, requested);
      expect(error).toMatchObject({ code: "bad_request", status: 400, serverCode: "wrong_region", requestedRegion: null, endpoint: null });
      expect(error.message).toBe(elsewhere(what, null));
      expect(shown(error)).not.toContain(requested.toLowerCase());
      expect(shown(error)).not.toContain(token.toLowerCase());
    });
  }

  for (const [requested, reported] of KEPT) {
    it.each(PATHS)(`reports ${requested} as ${String(reported)} on %s`, async (path, what) => {
      const error = await refused(path, TOKEN, requested);
      expect(error).toMatchObject({ code: "bad_request", status: 400, serverCode: "wrong_region", requestedRegion: reported, endpoint: null });
      expect(error.message).toBe(elsewhere(what, reported));
    });
  }

  it("decides each value as referralRegion does", () => {
    for (const [, token, requested] of DROPPED) expect(referralRegion(requested, token)).toBeNull();
    for (const [requested, reported] of KEPT) expect(referralRegion(requested, TOKEN)).toBe(reported);
  });
});
