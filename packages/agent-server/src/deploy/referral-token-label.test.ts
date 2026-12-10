import { describe, expect, it } from "vitest";
import type { ProjectBundle } from "./bundle.js";
import { DeploymentClient, DeploymentClientError } from "./client.js";
import { deployToControlPlane, regionReferral } from "./control-plane.js";
import { referralEndpoint, referralRegion } from "./region.js";

// A wrong_region referral is compared with the token as a request sends it, and drops every label of that token. Headers
// trims spaces and tabs from both ends of the authorization value, so a token given as "abcdefgh " is sent, and echoed,
// as "abcdefgh". A requested region or an endpoint label that holds the sent token, or is a piece of it 4 characters or
// longer, is never reported; a shorter piece may be, so eu and us are never dropped for a token that holds them.
// Deterministic fixtures only: a fake fetch, no network. Every token here is synthetic.
const BASE = "https://cp.example/omega";
const ID = "dep-0123456789abcdef";
const BUNDLE: ProjectBundle = {
  root: "/fixed-fake-project", files: [], excluded: [], archive: Buffer.from("fixed-fake-bundle"),
  sha256: "a".repeat(64), contentSha256: "b".repeat(64)
};
const BUILDING = { id: ID, name: "sample", revision: 1, status: "building", url: null, studioUrl: null, message: null };
/** Letters at the start (0-8), the middle (12-20) and the end (24-32) of a longer token. */
const LONG = "wxyzabcd0123efghijkl4567mnopqrst";

type Path = "list" | "get" | "create" | "poll";
const PATHS: readonly (readonly [Path, string])[] = [
  ["list", "list deployments"], ["get", "read the deployment"], ["create", "create the deployment"], ["poll", "read the deployment"]
];

function json(value: unknown, status: number): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

/** Settles one request path against a control plane that refuses with wrong_region and `detail`; returns the error. */
async function refused(path: Path, token: string, detail: unknown, code = "wrong_region"): Promise<DeploymentClientError> {
  const fetch = async (_url: string, init: RequestInit) =>
    path === "poll" && init.method === "POST" ? json(BUILDING, 202) : json({ error: { code, detail } }, 400);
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

const elsewhere = (what: string, region: string | null) =>
  `The control plane refused to ${what} (HTTP 400, wrong_region): ${region === null ? "the requested region" : `region ${region}`} is served elsewhere.`;

describe("wrong_region referral: the token is compared as it is sent", () => {
  const SPACED = ["abcdefgh ", " abcdefgh", "  abcdefgh  "];

  for (const token of SPACED) {
    it.each(PATHS)(`drops the echoed requested region for the token ${JSON.stringify(token)} on %s`, async (path, what) => {
      const error = await refused(path, token, { requestedRegion: "abcdefgh" });
      expect(error).toMatchObject({ code: "bad_request", status: 400, serverCode: "wrong_region", requestedRegion: null, endpoint: null });
      expect(error.message).toBe(elsewhere(what, null));
      expect(shown(error)).not.toContain("abcdefgh");
    });

    it.each(PATHS)(`drops an endpoint holding the token ${JSON.stringify(token)} as sent on %s`, async (path) => {
      const error = await refused(path, token, { requestedRegion: "eu", endpoint: "https://eu.cp.example/abcdefgh" });
      expect(error).toMatchObject({ requestedRegion: "eu", endpoint: null });
      expect(shown(error)).not.toContain("abcdefgh");
    });

    it(`drops a server code that is the token ${JSON.stringify(token)} as sent`, async () => {
      const client = new DeploymentClient({ baseUrl: BASE, token, fetch: async () => json({ error: { code: "abcdefgh" } }, 400) });
      const error = await client.list().then(() => undefined, (caught: unknown) => caught);
      expect(error).toMatchObject({ code: "bad_request", status: 400, serverCode: null });
      expect(shown(error)).not.toContain("abcdefgh");
    });
  }

  it("sends the token trimmed, so the trimmed token is the one compared", async () => {
    const seen: string[] = [];
    const fetch = async (_url: string, init: RequestInit) => {
      seen.push(new Headers(init.headers).get("authorization") ?? "");
      return json({ deployments: [] }, 200);
    };
    await new DeploymentClient({ baseUrl: BASE, token: "abcdefgh ", fetch }).list();
    expect(seen).toEqual(["Bearer abcdefgh"]);
  });

  it.each(["abcdefgh\t", "\tabcdefgh", "abcdefgh \t", "\t abcdefgh"])("drops the echoed token for %j on deployToControlPlane's create and poll", async (token) => {
    for (const poll of [false, true]) {
      const fetch = async (_url: string, init: RequestInit) => poll && init.method === "POST" ? json(BUILDING, 202)
        : json({ error: { code: "wrong_region", detail: { requestedRegion: "abcdefgh", endpoint: "https://abcdefgh.cp.example" } } }, 400);
      const caught = await deployToControlPlane({ baseUrl: BASE, token, name: "sample", bundle: BUNDLE, pollMs: 1, fetch }).then(() => undefined, (error: unknown) => error);
      expect(regionReferral(caught)).toMatchObject({ action: poll ? "status" : "deploy", requestedRegion: null, endpoint: null });
      expect(shown(caught)).not.toContain("abcdefgh");
    }
  });

  it.each(["abcdefgh\t", "\tabcdefgh", "abcdefgh ", " abcdefgh", "abcdefgh\r\n"])("referralRegion and referralEndpoint compare %j as sent", (token) => {
    expect(referralRegion("abcdefgh", token)).toBeNull();
    expect(referralEndpoint("https://eu.cp.example/abcdefgh", token)).toBeNull();
    expect(referralRegion("eu", token)).toBe("eu");
    expect(referralEndpoint("https://eu.cp.example/omega", token)).toBe("https://eu.cp.example/omega");
  });
});

describe("wrong_region referral: a piece of the token is never reported", () => {
  /** [where, length, the piece]: letters at the start, middle and end of LONG, 2 to 8 long. */
  const PIECES: (readonly [string, number, string])[] = [];
  for (let length = 2; length <= 8; length += 1) {
    PIECES.push(["start", length, LONG.slice(0, length)], ["middle", length, LONG.slice(12, 12 + length)], ["end", length, LONG.slice(LONG.length - length)]);
  }

  for (const [where, length, piece] of PIECES) {
    for (const token of [LONG, LONG.toUpperCase()]) {
      const dropped = length >= 4;
      it.each(PATHS)(`${dropped ? "drops" : "reports"} the ${length}-letter piece at the ${where} of a ${token === LONG ? "lower" : "upper"}-case token on %s`, async (path, what) => {
        const error = await refused(path, token, { requestedRegion: piece });
        expect(error).toMatchObject({ code: "bad_request", status: 400, serverCode: "wrong_region", requestedRegion: dropped ? null : piece, endpoint: null });
        expect(error.message).toBe(elsewhere(what, dropped ? null : piece));
        if (dropped) expect(shown(error)).not.toContain(piece);
      });
    }
  }

  it.each([
    ["a host label", "https://efghijkl.cp.example/omega", "efghijkl"],
    ["a host label in upper case", "https://EFGHIJKL.cp.example/omega", "efghijkl"],
    ["a path segment", "https://eu.cp.example/wxyzabcd", "wxyzabcd"],
    ["a percent-encoded path segment", "https://eu.cp.example/%6Dnopqrst", "nopqrst"],
    ["a 4-letter piece between dashes", "https://eu-abcd-x.cp.example", "abcd"],
    ["a port-like piece", "https://eu.cp.example:4567/omega", "4567"]
  ])("drops an endpoint with %s from the token", async (_why, place, piece) => {
    for (const [path] of PATHS) {
      const error = await refused(path, LONG, { requestedRegion: "eu", endpoint: place });
      expect(error).toMatchObject({ requestedRegion: "eu", endpoint: null });
      expect(shown(error)).not.toContain(piece);
    }
  });

  it("drops an endpoint that holds the token as written, before it is decoded", async () => {
    for (const [path] of PATHS) {
      const error = await refused(path, "abc%64ef ", { requestedRegion: "eu", endpoint: "https://eu.cp.example/abc%64ef" });
      expect(error).toMatchObject({ requestedRegion: "eu", endpoint: null });
      expect(shown(error)).not.toContain("abc%64ef");
    }
  });

  it.each(["https://eu.cp.example/%FF", "https://eu.cp.example/%ZZ", "https://eu.cp.example/%E9", "https://eu.cp.example/50%"])("drops %s, which does not decode", (place) => {
    expect(referralEndpoint(place, "test-token-for-the-control-plane")).toBeNull();
  });

  it("keeps an endpoint whose labels are no 4-character piece of the token", async () => {
    const place = "https://eu.cp.example/omega";
    const error = await refused("list", LONG, { requestedRegion: "eu", endpoint: place });
    expect(error).toMatchObject({ requestedRegion: "eu", endpoint: place });
    const held = "synthetic-museum-apac-useast-0123";
    for (const kept of ["https://eu.cp.example/omega", "https://us.cp.example:4100/cp"]) expect(referralEndpoint(kept, held)).toBe(kept);
  });

  it.each(["eu", "us", "apac", "useast"])("keeps reporting %s for a token that does not hold it", (region) => {
    for (const token of [LONG, "sk-synthetic-0123456789QRSTVWXYZ", "0123456789abcdef0123456789abcdef01234567"]) {
      expect(referralRegion(region, token)).toBe(region);
    }
  });

  it("reports eu and us even for a token holding them, and drops apac and useast only then", () => {
    const held = "synthetic-museum-apac-useast-0123";
    expect(referralRegion("eu", held)).toBe("eu");
    expect(referralRegion("us", held)).toBe("us");
    expect(referralRegion("apac", held)).toBeNull();
    expect(referralRegion("useast", held)).toBeNull();
  });
});
