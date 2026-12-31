import { createHash, createPrivateKey, createPublicKey, verify } from "node:crypto";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalOnlyError } from "../local-only-rule.js";
import { OmegaServerHttpError, createSwarmHubClient } from "../omega-server-client.js";
import {
  SWARM_WORKER_PROOF_HEADER,
  enrollSwarmWorker,
  isSwarmJoinToken,
  requestSwarmJoinToken,
  signSwarmEnrollment,
  signSwarmRequest,
} from "./join-token.js";

const NOW = 1_700_000_000_000;
const JOIN = "omega-join.v1.payload.signature";
const HUB = "https://hub.test/base/swarm/v1/swarms/alpha";
const SESSION = Buffer.alloc(16, 2).toString("base64url");
const sha256 = (value: string): string => createHash("sha256").update(value).digest("base64url");

interface Seen {
  readonly url: string;
  readonly method: string;
  readonly headers: Headers;
  readonly body: string;
}

/** A hub that answers `reply` and keeps what it was sent. */
function fakeHub(reply: (seen: Seen) => unknown | Promise<unknown> = () => ({})) {
  const seen: Seen[] = [];
  const fetchImpl = (async (input: string, init: RequestInit) => {
    const request = {
      url: String(input),
      method: String(init.method),
      headers: new Headers(init.headers),
      body: String(init.body ?? ""),
    };
    seen.push(request);
    if (request.url.endsWith("/workers/enroll"))
      return Response.json({
        sessionId: SESSION,
        expiresAt: NOW + 600_000,
        worker: { workerId: "worker-1" },
      });
    const answer = await reply(request);
    return answer instanceof Response ? answer : Response.json(answer);
  }) as typeof fetch;
  return { seen, fetchImpl };
}

const partsOf = (seen: Seen): string[] =>
  String(seen.headers.get(SWARM_WORKER_PROOF_HEADER)).split(".");

const enroll = (fetchImpl: typeof fetch) =>
  enrollSwarmWorker({ hubUrl: HUB, joinToken: JOIN, fetchImpl, now: () => NOW });

/** Checks a request as the hub does, with the key that enrolled. */
function holds(enrolled: Seen, sent: Seen, target: string): boolean {
  const { publicKey } = JSON.parse(enrolled.body) as { publicKey: string };
  const [, session, worker, lane, counter, timestamp, digest, signature] = partsOf(sent);
  const message = JSON.stringify([
    "omega-swarm-request/v1",
    session,
    worker,
    sent.method,
    target,
    digest,
    Number(lane),
    Number(counter),
    Number(timestamp),
  ]);
  return (
    digest === sha256(sent.body) &&
    verify(
      null,
      Buffer.from(message),
      createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: publicKey }, format: "jwk" }),
      Buffer.from(String(signature), "base64url"),
    )
  );
}

// The hub's half of the protocol is in agent-server's swarm-b3/identity.ts; its test holds the same vector.
it("signs the wire format the hub is pinned to", () => {
  const seed = Buffer.concat([
    Buffer.from("302e020100300506032b657004220420", "hex"),
    Buffer.alloc(32, 7),
  ]);
  const key = createPrivateKey({ key: seed, format: "der", type: "pkcs8" });
  expect(signSwarmEnrollment(JOIN, key, NOW, Buffer.alloc(16, 1).toString("base64url"))).toEqual({
    joinToken: JOIN,
    publicKey: "6kpsY-KcUgq-9VB7Ey7F-ZVHdq6-vnuSQh7qaRRG0iw",
    nonce: "AQEBAQEBAQEBAQEBAQEBAQ",
    timestamp: NOW,
    signature:
      "V08exIA6RLHqse2oiPleLV1_HGMV2nwHrUvK17l8uznjosEWljcYOviM1vyz2OXz8TcdLtcgqYIPQ4p7AUtgCg",
  });
  const request = {
    sessionId: SESSION,
    workerId: "worker-1",
    method: "POST",
    target: "/swarm/v1/renew?x=1",
    body: '{"leaseId":"l1"}',
    lane: 3,
    counter: 9,
    timestamp: NOW,
  };
  const proof =
    "v1.AgICAgICAgICAgICAgICAg.d29ya2VyLTE.3.9.1700000000000.snCtHAtI8LqPBbgYSmioWpWTK2WE8ydSgOth2n-nWCs.tjd71VlNNDzF0rRtmmRK1rv5EWLdEBWSvSDWaJkLo-bGpaqrXCQAz70bsx5VMX0CSe7wxr4_x8VmWxx4ziu_BQ";
  expect(signSwarmRequest(request, key)).toBe(proof);
  expect(signSwarmRequest({ ...request, body: Buffer.from(request.body) }, key)).toBe(proof);
});

it("follows no redirect, so no other host sees a join token", async () => {
  const seen: string[] = [];
  const listen = async (handler: RequestListener) => {
    const server = createServer(handler);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
  };
  const other = await listen((request, response) => {
    seen.push(String(request.url));
    response.end("{}");
  });
  const hub = await listen((request, response) => {
    response.writeHead(307, { location: `${other.url}${request.url}` }).end();
  });
  try {
    await expect(
      enrollSwarmWorker({ hubUrl: `${hub.url}/swarm/v1/swarms/alpha`, joinToken: JOIN }),
    ).rejects.toThrow();
    expect(seen).toEqual([]);
  } finally {
    hub.server.close();
    other.server.close();
  }
});

it("tells a join token from the token a swarm shares", () => {
  expect(isSwarmJoinToken(JOIN)).toBe(true);
  for (const shared of ["", "omega-join.v2.a.b", ` ${JOIN}`, "swarm-token"])
    expect(isSwarmJoinToken(shared)).toBe(false);
});

describe("asking for a join token", () => {
  const placement = {
    workerId: "worker-1",
    squadId: "squad-1",
    role: "reviewer",
    sandboxRef: "sbx-1",
  };

  it("sends the placement with the operator's credential", async () => {
    const { seen, fetchImpl } = fakeHub(() => ({ joinToken: JOIN, expiresAt: NOW }));
    const options = { hubUrl: HUB, operatorToken: "operator", placement, fetchImpl };
    expect(await requestSwarmJoinToken(options)).toEqual({ joinToken: JOIN, expiresAt: NOW });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe(`${HUB}/workers/join-tokens`);
    expect(seen[0]!.headers.get("authorization")).toBe("Bearer operator");
    expect(JSON.parse(seen[0]!.body)).toEqual(placement);
  });

  it("refuses a hub reached in clear text and an answer without a token", async () => {
    const { seen, fetchImpl } = fakeHub();
    const options = { hubUrl: HUB, operatorToken: "operator", placement, fetchImpl };
    await expect(
      requestSwarmJoinToken({ ...options, hubUrl: "http://hub.test/swarm/v1/swarms/alpha" }),
    ).rejects.toThrow("https://");
    expect(seen).toHaveLength(0);
    await expect(requestSwarmJoinToken(options)).rejects.toThrow("no joinToken");
  });
});

describe("an enrolled worker", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("proves its own new key and never sends the private half", async () => {
    const { seen, fetchImpl } = fakeHub();
    const worker = await enroll(fetchImpl);
    await enroll(fetchImpl);
    expect(worker).toMatchObject({
      serverUrl: "https://hub.test/base",
      swarmId: "alpha",
      workerId: "worker-1",
      expiresAt: NOW + 600_000,
    });
    const sent = seen.map((request) => JSON.parse(request.body) as Record<string, unknown>);
    for (const body of sent)
      expect(Object.keys(body).sort()).toEqual([
        "joinToken",
        "nonce",
        "publicKey",
        "signature",
        "timestamp",
      ]);
    expect(sent[0]!.publicKey).not.toBe(sent[1]!.publicKey);
    expect(sent[0]!.nonce).not.toBe(sent[1]!.nonce);
    expect(JSON.stringify(worker)).not.toContain("privateKey");
  });

  it("signs what the hub client sends, on the hub's own path and without a bearer", async () => {
    const { seen, fetchImpl } = fakeHub(() => ({ lease: null }));
    const worker = await enroll(fetchImpl);
    const client = createSwarmHubClient({
      serverUrl: worker.serverUrl,
      swarmId: worker.swarmId,
      token: JOIN,
      fetchImpl: worker.fetch,
    });
    await client.lease({ workerId: "worker-1", waitMs: 0 });
    const [enrolled, lease] = seen as [Seen, Seen];
    expect(lease.url).toBe("https://hub.test/base/swarm/v1/lease");
    expect(lease.headers.get("authorization")).toBeNull();
    expect(holds(enrolled, lease, "/swarm/v1/lease")).toBe(true);
    expect(holds(enrolled, lease, "/swarm/v1/complete")).toBe(false);
    expect(holds(enrolled, { ...lease, body: "{}" }, "/swarm/v1/lease")).toBe(false);
    await worker.fetch(`${worker.serverUrl}/swarm/v1/x?a=%20b`);
    expect(holds(enrolled, seen[2]!, "/swarm/v1/x?a=%20b")).toBe(true);
  });

  it("gives requests in flight together a lane each, and reuses a lane with a higher counter", async () => {
    const waiting: (() => void)[] = [];
    const { seen, fetchImpl } = fakeHub(
      () => new Promise((resolve) => waiting.push(() => resolve({}))),
    );
    const worker = await enroll(fetchImpl);
    const send = () => worker.fetch(`${worker.serverUrl}/swarm/v1/x`, { method: "POST" });
    const together = [send(), send(), send()];
    await expect.poll(() => waiting.length).toBe(3);
    for (const answer of waiting.splice(0)) answer();
    await Promise.all(together);
    const after = send();
    await expect.poll(() => waiting.length).toBe(1);
    waiting[0]!();
    await after;
    const used = seen.slice(1).map((request) => partsOf(request).slice(3, 5).map(Number));
    expect(used.slice(0, 3)).toEqual([
      [0, 1],
      [1, 1],
      [2, 1],
    ]);
    expect(used[3]![1]).toBe(2);
  });

  it("frees the lane of a request that failed and never repeats its counter", async () => {
    const { seen, fetchImpl } = fakeHub(() => Promise.reject(new Error("connection lost")));
    const worker = await enroll(fetchImpl);
    const url = `${worker.serverUrl}/swarm/v1/x`;
    await expect(worker.fetch(url)).rejects.toThrow("connection lost");
    await expect(worker.fetch(url)).rejects.toThrow("connection lost");
    expect(seen.slice(1).map((request) => partsOf(request).slice(3, 5))).toEqual([
      ["0", "1"],
      ["0", "2"],
    ]);
  });

  it("signs nothing for another host, another path base or a body it cannot hash", async () => {
    const { seen, fetchImpl } = fakeHub();
    const worker = await enroll(fetchImpl);
    for (const url of [
      "https://evil.test/base/swarm/v1/x",
      "https://hub.test/baseball/x",
      "https://hub.test.evil.test/base/x",
      "https://hub.test/swarm/v1/x",
    ])
      await expect(worker.fetch(url)).rejects.toThrow("own hub");
    await expect(
      worker.fetch(`${worker.serverUrl}/x`, { method: "POST", body: new Blob(["x"]) }),
    ).rejects.toThrow("text or bytes");
    expect(seen).toHaveLength(1);
  });

  it("sends nothing to a remote hub in local-only mode", async () => {
    const { seen, fetchImpl } = fakeHub();
    const worker = await enroll(fetchImpl);
    vi.stubEnv("OMEGA_LOCAL_ONLY", "1");
    await expect(worker.fetch(`${worker.serverUrl}/swarm/v1/x`)).rejects.toBeInstanceOf(
      LocalOnlyError,
    );
    await expect(enroll(fetchImpl)).rejects.toBeInstanceOf(LocalOnlyError);
    expect(seen).toHaveLength(1);
  });

  it("renews its session with a signed request", async () => {
    const { seen, fetchImpl } = fakeHub(() => ({ expiresAt: NOW + 900_000 }));
    const worker = await enroll(fetchImpl);
    await worker.renew();
    expect(worker.expiresAt).toBe(NOW + 900_000);
    expect(holds(seen[0]!, seen[1]!, "/swarm/v1/swarms/alpha/workers/renew")).toBe(true);
  });

  it("hands on the hub's refusal with its status", async () => {
    const refusal = (async () =>
      Response.json({ error: { code: "join_token_spent" } }, { status: 401 })) as typeof fetch;
    const failed = await enroll(refusal).catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(OmegaServerHttpError);
    expect(failed).toMatchObject({ status: 401 });
    expect(String(failed)).toContain("join_token_spent");
    expect(String(failed)).not.toContain(JOIN);
    const { fetchImpl } = fakeHub();
    const text = (async () => new Response("<html>")) as typeof fetch;
    await expect(enroll(text)).rejects.toThrow("did not return JSON");
    await expect((await enroll(fetchImpl)).renew()).rejects.toThrow("no expiresAt");
  });
});
