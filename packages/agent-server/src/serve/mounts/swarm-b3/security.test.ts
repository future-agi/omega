import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  type KeyObject,
} from "node:crypto";
import type { JsonObject, ModelProvider } from "@omega/core";
import { afterEach, expect, it } from "vitest";
import { startLoopbackSwarmHub } from "../../swarm-loopback.js";
import { cardJoinKeyring, createMemorySwarmIdentityStore } from "./identity.js";
import { createMemorySwarmStopStore, type SwarmPlacedWorker } from "./kill-switch.js";
import { createMemorySwarmSpendLedger } from "./model-relay.js";
import { createSwarmSecurity, type SwarmSecurity, type SwarmSecurityOptions } from "./security.js";

const ORG = "org-a";
const OPERATOR = "serve-token-for-tests";
const TOKEN = "swarm-token-for-tests";
const ASHA = { id: "asha", kind: "human" } as const;
const sha256 = (value: string) => createHash("sha256").update(value).digest("base64url");
const closing: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of closing.splice(0).reverse()) await close();
});

const provider: ModelProvider = {
  id: "fake:model",
  supports: ["text"],
  billing: "paid",
  honorsMaxOutputTokens: true,
  hardBudget: { estimateInputTokens: () => 100 },
  generate: async () => {
    throw new Error("this provider only streams");
  },
  async *stream() {
    yield {
      kind: "model.stream.completed",
      response: {
        content: "hello",
        usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
      },
    };
  },
};

/** A real hub with its security on, and workers that enroll and sign over HTTP. */
async function open(changes: Partial<SwarmSecurityOptions> = {}) {
  const placed: SwarmPlacedWorker[] = [];
  const destroyed: string[] = [];
  const hubKey = generateKeyPairSync("ed25519").privateKey;
  let security!: SwarmSecurity;
  const local = await startLoopbackSwarmHub({
    operatorToken: OPERATOR,
    security: (host) =>
      (security = createSwarmSecurity(host, {
        orgId: ORG,
        identityStore: createMemorySwarmIdentityStore(),
        stopStore: createMemorySwarmStopStore(),
        keyring: cardJoinKeyring({
          OMEGA_A2A_SIGNING_KEYRING: JSON.stringify({
            activeKid: "hub",
            keys: [{ kid: "hub", privateKeyPem: hubKey.export({ type: "pkcs8", format: "pem" }) }],
          }),
        }),
        workersIn: () => placed,
        onDestroySandbox: ({ sandboxRef }) => void destroyed.push(sandboxRef),
        secretSource: { get: (key) => `value-of-${key}` },
        ...changes,
      })),
  });
  closing.push(async () => {
    await security.close();
    await local.close();
  });
  local.hub.createSwarm("alpha", TOKEN);
  const post = async (path: string, body: JsonObject, headers: Record<string, string>) => {
    const response = await fetch(`${local.url}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    const type = response.headers.get("content-type") ?? "";
    const parsed = type.includes("json") ? (JSON.parse(text) as Record<string, any>) : {};
    return { status: response.status, body: parsed, text, headers: response.headers };
  };
  const workers = "/swarm/v1/swarms/alpha/workers";
  const operator = { authorization: `Bearer ${OPERATOR}` };

  const enroll = async (workerId: string) => {
    const placement = { workerId, squadId: "red", role: "coder", sandboxRef: `sbx-${workerId}` };
    const { body: issued } = await post(`${workers}/join-tokens`, placement, operator);
    const key: KeyObject = generateKeyPairSync("ed25519").privateKey;
    const publicKey = String(createPublicKey(key).export({ format: "jwk" }).x);
    const signed = (fields: unknown[]) =>
      sign(null, Buffer.from(JSON.stringify(fields)), key).toString("base64url");
    const nonce = randomBytes(16).toString("base64url");
    const timestamp = Date.now();
    const joinToken = String(issued.joinToken);
    const enrollment = ["omega-swarm-enroll/v1", sha256(joinToken), publicKey, nonce, timestamp];
    const proof = { joinToken, publicKey, nonce, timestamp, signature: signed(enrollment) };
    const { status, body } = await post(`${workers}/enroll`, proof, {});
    expect(status).toBe(201);
    const { epoch } = await security.kill.check({
      orgId: ORG,
      swarmId: "alpha",
      squadId: "red",
      workerId,
    });
    const { sandboxRef, squadId } = placement;
    placed.push({ orgId: ORG, swarmId: "alpha", squadId, workerId, sandboxRef, epoch });
    let counter = 0;
    const send = (path: string, sent: JsonObject) => {
      const name = Buffer.from(workerId).toString("base64url");
      const digest = sha256(JSON.stringify(sent));
      counter += 1;
      const at = Date.now();
      const fields = [body.sessionId, name, "POST", path, digest, 0, counter, at];
      const signature = signed(["omega-swarm-request/v1", ...fields]);
      const parts = ["v1", body.sessionId, name, 0, counter, at, digest, signature];
      return post(path, sent, { "x-omega-worker-proof": parts.join(".") });
    };
    return { workerId, sessionId: String(body.sessionId), send };
  };
  const queue = (subtaskId: string) =>
    local.hub.enqueue({ swarmId: "alpha", nodeId: "n", subtaskId, kind: "work", payload: {} });
  return { local, security, destroyed, post, operator, enroll, queue };
}
const LEASE = "/swarm/v1/lease";
const claim = { swarmId: "alpha", workerId: "x", waitMs: 0 };

it("serves a signed worker under its enrolled name and takes no swarm bearer in its place", async () => {
  const { post, enroll, queue, local } = await open();
  queue("m");
  const bearer = { authorization: `Bearer ${TOKEN}` };
  expect((await post(LEASE, claim, bearer)).body.error.code).toBe("proof_required");
  const worker = await enroll("w1");
  const { status, body } = await worker.send(LEASE, { ...claim, workerId: "somebody" });
  expect(status).toBe(200);
  const { leaseId, fence } = body.lease;
  expect(local.hub.busyWorkers("alpha")).toEqual(["w1"]);
  const beat = { leases: [{ leaseId, fence }] };
  expect((await worker.send("/swarm/v1/heartbeat", beat)).body).toMatchObject({ renewed: 1 });
  const done = { leaseId, fence, result: { artifact: "ok" } };
  expect((await worker.send("/swarm/v1/complete", done)).status).toBe(200);
  expect(local.hub.results("alpha")).toMatchObject([{ status: "done" }]);
});

it("refuses every request of a stopped swarm, ends its grants and destroys its sandboxes", async () => {
  const { security, enroll, queue, destroyed } = await open();
  queue("m");
  const worker = await enroll("w1");
  const { leaseId, fence } = (await worker.send(LEASE, claim)).body.lease;
  const lease = { swarmId: "alpha", leaseId };
  await security.secrets.grant({
    key: "DEPLOY_KEY",
    reason: "deploys",
    scope: { kind: "worker", workerId: "w1" },
    lease,
  });
  const access = { ...lease, workerId: "w1", enrollmentId: worker.sessionId, fence };
  const exec = { execId: "e1", keys: ["DEPLOY_KEY"] };
  const seen = await security.secrets.withExecSecrets(access, exec, async (secrets) =>
    (await secrets.take()).map(({ name }) => name),
  );
  expect(seen).toEqual(["DEPLOY_KEY"]);

  const scope = { level: "swarm", orgId: ORG, swarmId: "alpha" } as const;
  const stopped = await security.kill.stop({ scope, by: ASHA, confirmed: true });
  for (const [path, body] of [
    [LEASE, claim],
    ["/swarm/v1/complete", { leaseId, fence }],
    ["/swarm/v1/heartbeat", { leases: [{ leaseId, fence }] }],
  ] as const)
    expect((await worker.send(path, body)).status).toBe(401);
  expect(await stopped.enforcement).toMatchObject({ destroyed: 1, failures: [] });
  expect(destroyed).toEqual(["sbx-w1"]);
  expect(await security.secrets.checkSecret(access, "DEPLOY_KEY")).toMatchObject({
    allowed: false,
  });
});

it("holds the claims of a paused worker with a retry-after, lets it settle, and leaves the others alone", async () => {
  const { security, enroll, queue } = await open();
  queue("m1");
  queue("m2");
  const [one, two] = [await enroll("w1"), await enroll("w2")];
  const { leaseId, fence } = (await one.send(LEASE, claim)).body.lease;
  const scope = { level: "worker", orgId: ORG, swarmId: "alpha", workerId: "w1" } as const;
  await security.kill.pause({ scope, by: ASHA });
  const held = await one.send(LEASE, claim);
  expect(held.status).toBe(429);
  expect(held.headers.get("retry-after")).toBe("5");
  expect((await one.send("/swarm/v1/complete", { leaseId, fence })).status).toBe(200);
  expect((await two.send(LEASE, claim)).body.lease.item.subtaskId).toBe("m2");
});

it("hands a member back when the worker is stopped while it waits for one", async () => {
  const { security, enroll, queue, local } = await open();
  const worker = await enroll("w1");
  const waiting = worker.send(LEASE, { ...claim, waitMs: 5_000 });
  await new Promise((resolve) => setTimeout(resolve, 100));
  const scope = { level: "worker", orgId: ORG, swarmId: "alpha", workerId: "w1" } as const;
  await security.kill.stop({ scope, by: ASHA });
  queue("m");
  expect((await waiting).status).toBe(401);
  expect(local.hub.demand("alpha")).toMatchObject([{ queued: 1, leased: 0 }]);
});

it("takes a member back from a worker that is revoked while it waits, and ends what it holds", async () => {
  const { security, enroll, queue, local, post, operator } = await open({ enforceEveryMs: 20 });
  const [one, two] = [await enroll("w1"), await enroll("w2")];
  const revoke = (workerId: string) =>
    post("/swarm/v1/swarms/alpha/workers/revoke", { workerId }, operator);
  const waiting = one.send(LEASE, { ...claim, waitMs: 5_000 });
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect((await revoke("w1")).body).toEqual({ revoked: true });
  queue("m");
  expect((await waiting).status).toBe(401);
  expect(local.hub.modelAway("alpha")).toBeUndefined();

  const { leaseId, fence } = (await two.send(LEASE, claim)).body.lease;
  const lease = { swarmId: "alpha", leaseId };
  const scope = { kind: "worker", workerId: "w2" } as const;
  await security.secrets.grant({ key: "DEPLOY_KEY", reason: "deploys", scope, lease });
  const access = { ...lease, workerId: "w2", enrollmentId: two.sessionId, fence };
  const exec = { execId: "e1", keys: ["DEPLOY_KEY"] };
  const ended = security.secrets.withExecSecrets(access, exec, async ({ signal }) => {
    // Listen first: the enforcement can end the exec before the answer to the revoke is back.
    const stopped = new Promise<void>((resolve) =>
      signal.addEventListener("abort", () => resolve()),
    );
    await revoke("w2");
    await stopped;
    return "aborted";
  });
  expect(await ended).toBe("aborted");
});

it("lets no worker act on the lease of another", async () => {
  const { enroll, queue, local } = await open();
  queue("m");
  const [one, two] = [await enroll("w1"), await enroll("w2")];
  const { leaseId, fence } = (await one.send(LEASE, claim)).body.lease;
  const held = { leaseId, fence };
  const ask = { relayId: "r", kind: "ask", memberId: "cy", question: "Why?" };
  for (const [path, body] of [
    ["renew", held],
    ["complete", { ...held, result: { artifact: "forged" } }],
    ["fail", { ...held, error: "no" }],
    ["progress", { ...held, status: "running" }],
    ["artifacts", { ...held, content: "x" }],
    ["relay", { ...held, ...ask }],
  ] as const)
    expect((await two.send(`/swarm/v1/${path}`, body)).status, path).toBe(404);
  const beat = { leases: [held] };
  expect((await two.send("/swarm/v1/heartbeat", beat)).body).toMatchObject({ renewed: 0, lost: 1 });
  expect((await one.send("/swarm/v1/heartbeat", beat)).body).toMatchObject({ renewed: 1 });
  expect(local.hub.results("alpha")).toEqual([]);
});

it("pays a worker's model call from the ledger, and a spend tripwire holds only that worker's next", async () => {
  const cards: string[] = [];
  const ledger = createMemorySwarmSpendLedger();
  const { enroll, queue } = await open({
    model: {
      routes: {
        main: {
          provider,
          secretKey: "ANTHROPIC_API_KEY",
          priceTable: { "fake:model": { inputPerMillionUsd: 1, outputPerMillionUsd: 2 } },
        },
      },
      ledger,
      providerSecrets: () => [],
      capsOf: () => ({}),
    },
    tripwires: {
      defaultThresholds: { spendOverrun: 40 },
      onPause: ({ kind, workerId }) => void cards.push(`${workerId}:${kind}`),
    },
  });
  queue("m1");
  queue("m2");
  const [one, two] = [await enroll("w1"), await enroll("w2")];
  const callOf = async (worker: typeof one) => {
    const { leaseId, fence } = (await worker.send(LEASE, claim)).body.lease;
    const request = { messages: [{ role: "user", content: "hi" }], maxOutputTokens: 200 };
    return { route: "main", leaseId, fence, request };
  };
  const [first, second] = [await callOf(one), await callOf(two)];
  const answered = await one.send("/swarm/v1/model", first);
  expect(answered.status).toBe(200);
  expect(answered.text).toContain("hello");
  const path = { orgId: ORG, swarmId: "alpha", squadId: "red", workerId: "w1" };
  expect((await ledger.balances(path)).worker.committedMicroUsd).toBe(50);
  expect(cards).toEqual(["w1:spend_overrun"]);
  const held = await one.send("/swarm/v1/model", first);
  expect(held.status).toBe(429);
  expect(held.headers.get("retry-after")).toBe("5");
  expect((await two.send("/swarm/v1/model", second)).status).toBe(200);
});

it("has none of these routes without security", async () => {
  const local = await startLoopbackSwarmHub({ operatorToken: OPERATOR });
  closing.push(() => local.close());
  local.hub.createSwarm("alpha", TOKEN);
  const status = async (path: string, token: string) =>
    (
      await fetch(`${local.url}/swarm/v1${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ swarmId: "alpha", workerId: "w" }),
      })
    ).status;
  expect(await status("/model", TOKEN)).toBe(404);
  expect(await status("/swarms/alpha/workers/join-tokens", OPERATOR)).toBe(401);
  expect(await status("/heartbeat", TOKEN)).toBe(200);
});
