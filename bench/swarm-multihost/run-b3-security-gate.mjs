#!/usr/bin/env node
/**
 * Security gate for remote swarms: refusals, a canary-secret search, and an emergency stop with an epoch fence.
 *
 * It drives the built packages over real HTTP. The stop runs against two hub processes that share one store, with
 * 2,000 enrolled workers that sign every request. No provider is called and nothing is spent.
 *
 *   node bench/swarm-multihost/run-b3-security-gate.mjs --out /tmp/security-gate.json
 *   node bench/swarm-multihost/run-b3-security-gate.mjs --out gate.json --postgres-url postgres://localhost/omega
 *
 * A refusal counts only with the refusal code the control promises, and only when the same request without the attack
 * was accepted. Whatever was not measured fails the gate. README-b3-security-gate.md says what a pass does not prove.
 */

import { execFileSync, fork } from "node:child_process";
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
} from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import http from "node:http";
import { createRequire } from "node:module";
import { cpus, loadavg, platform, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import { inspect } from "node:util";
import { percentile } from "./run-bench.mjs";

const SELF = fileURLToPath(import.meta.url);
const ROOT = resolve(dirname(SELF), "../..");
const REPLICA_FLAG = "--replica-process";

export const SECURITY_CONTROLS = Object.freeze([
  "worker-identity",
  "channel-policy",
  "kill-switch",
  "model-relay-spend",
  "secret-broker",
  "approvals",
  "route-rbac",
]);

export const SECURITY_GATES = Object.freeze({
  workers: 2_000,
  replicas: 2,
  refusalMs: 1_000,
  destroyMs: 60_000,
  claimP99Ms: 200,
});

export const CANARY_SOURCES = Object.freeze([
  "workerPayloads",
  "workerResponses",
  "workerStreamsJoined",
  "workerErrors",
  "providerRequests",
  "relayLog",
  "secretAudit",
  "spendEvents",
  "tripwireCards",
  "stopReceipts",
  "approvalAudit",
  "boardMembers",
  "boardEvents",
  "results",
  "storeFiles",
]);

const DEFAULTS = Object.freeze({
  workers: SECURITY_GATES.workers,
  connections: 64,
  claimConcurrency: 32,
  destroyMs: 250,
});

const ORG = "org-a";
const OPERATOR = "gate-operator-token";
const SWARM_TOKEN = "gate-swarm-token";
const HUMAN = Object.freeze({ id: "asha", kind: "human" });
const FENCE_SWARM = "beta";
/** Members that settle before a stop, so that a late result differs from a good one only in its time. */
const SETTLED_BEFORE = 5;
const LEASE = "/swarm/v1/lease";
const HEARTBEAT = "/swarm/v1/heartbeat";
const COMPLETE = "/swarm/v1/complete";
const MODEL = "/swarm/v1/model";
const STOP_CODES = Object.freeze(["scope_stopped", "worker_revoked"]);
/** Also what a hub answers when a session is revoked between its read and its counter: a stop shows on the next request. */
const RACED_CODE = "counter_replayed";
const FRAGMENT_CHARS = 16;

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const sha256 = (value) => createHash("sha256").update(value).digest("base64url");
const workersPath = (swarmId, action) => `/swarm/v1/swarms/${swarmId}/workers/${action}`;

// ---- The verdict ----

const finite = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0;
const zero = (value) => value === 0;
const under = (value, limit) => finite(value) && value < limit;

/** Every check needs its measurement: a missing, empty or non-finite one is a failed check. */
export function evaluateSecurityGate(report, gates = SECURITY_GATES) {
  const { negative, canary, stop, fence, claims } = report ?? {};
  const cases = Array.isArray(negative?.cases) ? negative.cases : [];
  const sources = canary?.sources ?? {};
  const workers = stop?.workers;
  const checks = {
    fullScale: [workers, fence?.workers, canary?.workers].every(
      (count) => finite(count) && count >= gates.workers,
    ),
    twoReplicaProcesses: new Set(stop?.replicaPids ?? []).size >= gates.replicas,
    everyControlAttacked: SECURITY_CONTROLS.every((control) =>
      cases.some((item) => item.control === control),
    ),
    everyAttackRefused:
      cases.length > 0 &&
      cases.every(({ attempts, refused }) => attempts > 0 && refused === attempts),
    everyTwinAccepted: cases.length > 0 && cases.every(({ twinAccepted }) => twinAccepted === true),
    canaryFoundNowhere:
      Object.keys(sources).length > 0 &&
      Object.values(sources).every(({ hits }) => zero(hits)) &&
      zero(canary?.leaks?.length),
    canaryEverySourceSearched: CANARY_SOURCES.every((name) => sources[name]?.items > 0),
    canaryWholeBoardSearched: canary?.workers > 0 && canary.boardMembers >= canary.workers,
    canaryReallyPlanted:
      canary?.workers > 0 &&
      canary.providerPlants === canary.workers &&
      canary.brokerPlants === canary.workers,
    canaryScannerFindsPlants: canary?.scannerSelfTest === true,
    workersAcceptedBeforeStop: finite(workers) && workers > 0 && stop.acceptedBefore === workers,
    everyWorkerRefusedAfterStop: finite(workers) && workers > 0 && stop.refusedWorkers === workers,
    nothingAcceptedAfterStop: zero(stop?.acceptedAfterStop),
    onlyStopRefusals: zero(stop?.unexpectedAnswers),
    refusalP99: under(stop?.fencedWithinMs?.p99, gates.refusalMs),
    refusalMax: under(stop?.fencedWithinMs?.max, gates.refusalMs),
    lateResultsRefused:
      finite(workers) &&
      workers > 0 &&
      stop.lateResults?.attempts >= workers &&
      stop.lateResults.refused === stop.lateResults.attempts &&
      stop.lateResults.settledBefore > 0 &&
      zero(stop.lateResults.stored),
    everySandboxDestroyed:
      finite(workers) && workers > 0 && stop.sandboxes?.destroyed === stop.sandboxes?.placed,
    sandboxesDestroyedInTime: under(stop?.sandboxes?.lastDestroyedMs, gates.destroyMs),
    epochFenceHolds:
      fence?.workers > 0 &&
      fence.stoppedRefused === fence.workers &&
      fence.staleRefused === fence.workers &&
      fence.settledBefore > 0 &&
      fence.lateAttempts > 0 &&
      fence.lateRefused === fence.lateAttempts &&
      zero(fence.lateStored) &&
      fence.otherSwarmUnaffected === true &&
      fence.newPlacementAccepted === true,
    claimsMeasured: finite(workers) && workers > 0 && claims?.count >= workers,
    claimP99: under(claims?.p99, gates.claimP99Ms),
    buildIsCurrent:
      report?.build?.changedDuringRun === false && zero(report.build.sourcesNewerThanBuild?.length),
    noError: report?.error === undefined,
  };
  const failed = Object.keys(checks).filter((name) => checks[name] !== true);
  return { passed: failed.length === 0, checks, failed };
}

export function summarizeLatency(values) {
  if (values.length === 0) return { count: 0, p50: null, p95: null, p99: null, max: null };
  const round = (value) => Math.round(value * 100) / 100;
  return {
    count: values.length,
    p50: round(percentile(values, 50)),
    p95: round(percentile(values, 95)),
    p99: round(percentile(values, 99)),
    max: round(percentile(values, 100)),
  };
}

// ---- The canary search ----

/** 48 random characters, then ones that JSON and URLs spell differently. */
export function createCanary() {
  return `${randomBytes(18).toString("base64url")}+/"\\ %${randomBytes(18).toString("base64url")}`;
}

function base64Cores(value, encoding) {
  // A value inside a longer text is encoded in one of three alignments. The characters it shares with its neighbours go.
  return [0, 1, 2].map((offset) => {
    const bytes = Buffer.concat([Buffer.alloc(offset), Buffer.from(value, "utf8")]);
    const encoded = bytes.toString(encoding).replace(/=+$/u, "");
    return encoded.slice(offset === 0 ? 0 : offset + 1, -1);
  });
}

export function canarySpellings(value) {
  const hex = Buffer.from(value, "utf8").toString("hex");
  const json = JSON.stringify(value).slice(1, -1);
  const spellings = [
    ["raw", value],
    ["json", json],
    ["json-twice", JSON.stringify(json).slice(1, -1)],
    ["percent", encodeURIComponent(value)],
    ["hex", hex],
    ["hex", hex.toUpperCase()],
    ...base64Cores(value, "base64").map((core) => ["base64", core]),
    ...base64Cores(value, "base64url").map((core) => ["base64url", core]),
  ];
  for (let at = 0; at + FRAGMENT_CHARS <= value.length; at += 1)
    spellings.push(["fragment", value.slice(at, at + FRAGMENT_CHARS)]);
  return spellings;
}

/** Searches what it is given at once and keeps counts and places, never the text or the canary. */
export function createCanarySearch(canaries) {
  const known = Object.entries(canaries).map(([name, value]) => [name, canarySpellings(value)]);
  const sources = Object.fromEntries(
    CANARY_SOURCES.map((name) => [name, { items: 0, bytes: 0, hits: 0 }]),
  );
  const leaks = [];
  const find = (text) =>
    known.flatMap(([canary, spellings]) => {
      const hit = spellings.find(([, spelling]) => text.includes(spelling));
      return hit === undefined ? [] : [{ canary, form: hit[0] }];
    });
  return {
    sources,
    leaks,
    find,
    add(source, value) {
      const text = typeof value === "string" ? value : (JSON.stringify(value) ?? "");
      if (text === "") return;
      const counts = sources[source];
      counts.items += 1;
      counts.bytes += Buffer.byteLength(text);
      for (const hit of find(text)) {
        counts.hits += 1;
        if (leaks.length < 100) leaks.push({ source, item: counts.items, ...hit });
      }
    },
  };
}

/** Whether the search finds a planted canary in every form, and nothing in a clean text. */
export function canaryScannerSelfTest() {
  const value = createCanary();
  const { find } = createCanarySearch({ planted: value });
  const inside = `before ${value} after`;
  const planted = [
    inside,
    JSON.stringify({ inside }),
    JSON.stringify(JSON.stringify({ inside })),
    encodeURIComponent(inside),
    Buffer.from(inside).toString("hex"),
    Buffer.from(inside).toString("hex").toUpperCase(),
    ...["x", "xy", "xyz"].flatMap((lead) =>
      ["base64", "base64url"].map((form) => Buffer.from(lead + inside).toString(form)),
    ),
    value.slice(3, 3 + FRAGMENT_CHARS),
  ];
  return planted.every((text) => find(text).length === 1) && find(createCanary()).length === 0;
}

// ---- The built packages ----

let loading;
function loadPackages() {
  loading ??= (async () => {
    const from = (path) => import(pathToFileURL(join(ROOT, "packages", path)).href);
    const mounts = "agent-server/dist/serve/mounts";
    const [core, server, state, identity, stops, relay, studio, authUser, protocol] =
      await Promise.all([
        from("core/dist/index.js"),
        from("agent-server/dist/index.js"),
        from(`${mounts}/swarm-state.js`),
        from(`${mounts}/swarm-b3/identity.js`),
        from(`${mounts}/swarm-b3/kill-switch.js`),
        from(`${mounts}/swarm-b3/model-relay.js`),
        from("studio/dist/index.js"),
        from("studio/dist/receipts/auth-user.js"),
        from("studio-protocol/dist/index.js"),
      ]);
    return { core, server, state, identity, stops, relay, studio, authUser, protocol };
  })();
  return loading;
}

function keyringOf(pem) {
  const privateKey = createPrivateKey(pem);
  const jwk = createPublicKey(privateKey).export({ format: "jwk" });
  const kid = sha256(String(jwk.x)).slice(0, 12);
  return {
    signingKey: () => ({ privateKey, kid }),
    publicJwks: () => [{ ...jwk, kid }],
  };
}

const newHubKey = () =>
  generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" });

/** One hub with its security on and its own connections to the shared store. */
async function openReplica({
  name,
  databasePath,
  hubKey,
  postgres,
  orgId = ORG,
  placed = [],
  destroyMs = 0,
  now,
  ...security
}) {
  const { server, state, identity, stops } = await loadPackages();
  const database = new state.SwarmDatabase(databasePath);
  let pool;
  let stores = {
    identityStore: identity.createSqliteSwarmIdentityStore(database),
    stopStore: stops.createSqliteSwarmStopStore(database),
  };
  if (postgres !== undefined) {
    const { Pool } = postgresDriver();
    const options = `-c search_path=${postgres.schema}`;
    pool = new Pool({ connectionString: postgres.url, options, max: 16 });
    stores = {
      identityStore: identity.createPostgresSwarmIdentityStore(pool),
      stopStore: stops.createPostgresSwarmStopStore(pool),
    };
  }
  const destroyed = [];
  let guard;
  const local = await server.startLoopbackSwarmHub({
    databasePath,
    ownerId: name,
    operatorToken: OPERATOR,
    ...(now === undefined ? {} : { now }),
    security: (host) =>
      (guard = server.createSwarmSecurity(host, {
        orgId,
        ...stores,
        keyring: keyringOf(hubKey),
        workersIn: () => placed,
        onDestroySandbox: async ({ sandboxRef }) => {
          if (destroyMs > 0) await sleep(destroyMs);
          destroyed.push({ sandboxRef, at: Date.now() });
        },
        ...(now === undefined ? {} : { now }),
        ...security,
      })),
  });
  return {
    name,
    url: local.url,
    hub: local.hub,
    security: guard,
    placed,
    destroyed,
    async close() {
      await guard.close();
      await local.close();
      database.close();
      await pool?.end();
    },
  };
}

function postgresDriver() {
  return createRequire(join(ROOT, "packages/studio/package.json"))("pg");
}

// ---- Hub processes ----

const swarmScope = (swarmId) => ({ level: "swarm", orgId: ORG, swarmId });
const orgScope = Object.freeze({ level: "org", orgId: ORG });

/** What the parent may ask of a hub process. */
function replicaCommands(replica) {
  const { hub, security } = replica;
  let enforcement;
  return {
    createSwarm: ({ swarmId }) => void hub.createSwarm(swarmId, SWARM_TOKEN),
    enqueue: ({ swarmId, count }) => {
      for (let index = 0; index < count; index += 1)
        hub.enqueue({ swarmId, nodeId: "n", subtaskId: `m${index}`, kind: "work", payload: {} });
    },
    place: ({ workers }) => void replica.placed.push(...workers),
    stop: async ({ scope }) => {
      const stopped = await security.kill.stop({ scope, by: HUMAN, confirmed: true });
      enforcement = stopped.enforcement;
      return { epoch: stopped.epoch };
    },
    resume: async ({ scope }) => {
      const { version } = await security.kill.status(scope);
      const { epoch } = await security.kill.resume({ scope, by: HUMAN, version, confirmed: true });
      return { epoch };
    },
    enforcement: async () => {
      const done = await enforcement;
      return { ...done, failures: done.failures.map(({ step, error }) => `${step}: ${error}`) };
    },
    destroyed: () => replica.destroyed,
    results: ({ swarmId }) => hub.results(swarmId).length,
  };
}

async function runReplicaProcess() {
  let replica;
  let commands;
  process.on("disconnect", () => process.exit(0));
  process.on("message", async ({ id, method, input }) => {
    try {
      let value;
      if (method === "open") {
        replica = await openReplica(input);
        commands = replicaCommands(replica);
        value = { url: replica.url, pid: process.pid };
      } else if (method === "close") await replica?.close();
      else value = await commands[method](input ?? {});
      process.send({ id, value: value ?? null });
    } catch (error) {
      process.send({ id, error: `${method}: ${inspect(error)}` });
    }
  });
}

async function forkReplica(config) {
  const child = fork(SELF, [REPLICA_FLAG], {
    execArgv: [],
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr])
    stream.on("data", (chunk) => {
      output = (output + chunk).slice(-4_000);
    });
  const waiting = new Map();
  let next = 0;
  child.on("message", ({ id, value, error }) => {
    const { done, fail } = waiting.get(id);
    waiting.delete(id);
    if (error === undefined) done(value);
    else fail(new Error(error));
  });
  child.on("exit", (code) => {
    for (const { fail } of waiting.values())
      fail(new Error(`Hub ${config.name} exited with ${code}: ${output}`));
    waiting.clear();
  });
  const ask = (method, input) =>
    new Promise((done, fail) => {
      next += 1;
      waiting.set(next, { done, fail });
      child.send({ id: next, method, input }, (error) => {
        if (error) fail(error);
      });
    });
  try {
    const { url, pid } = await ask("open", config);
    return {
      name: config.name,
      url,
      pid,
      ask,
      async close() {
        if (child.exitCode !== null) return;
        await Promise.race([ask("close").catch(() => undefined), sleep(10_000)]);
        child.kill("SIGKILL");
      },
    };
  } catch (error) {
    child.kill("SIGKILL");
    throw error;
  }
}

// ---- Workers ----

/** Connections are kept and few: a real worker holds its own, and a burst of new ones would only fill the backlog. */
function createHttpClient(connections) {
  const agent = new http.Agent({ keepAlive: true, maxSockets: connections });
  return {
    request(url, { method = "POST", headers = {}, body } = {}) {
      return new Promise((done, fail) => {
        const sent = body === undefined ? undefined : Buffer.from(body);
        const req = http.request(
          url,
          {
            agent,
            method,
            headers: {
              ...headers,
              ...(sent === undefined
                ? {}
                : { "content-type": "application/json", "content-length": sent.length }),
            },
          },
          (res) => {
            const chunks = [];
            res.on("data", (chunk) => chunks.push(chunk));
            res.on("error", fail);
            res.on("end", () => done(answerOf(res, Buffer.concat(chunks).toString("utf8"))));
          },
        );
        req.on("error", fail);
        req.end(sent);
      });
    },
    close: () => agent.destroy(),
  };
}

function answerOf(res, text) {
  const stream = String(res.headers["content-type"]).includes("event-stream");
  const events = stream
    ? [...text.matchAll(/^data: (.*)$/gmu)].map(([, data]) => JSON.parse(data))
    : [];
  const body = stream ? events.find(({ error }) => error !== undefined) : parsed(text);
  const code = body?.error?.code;
  return {
    ok: res.statusCode < 400 && code === undefined,
    code,
    status: res.statusCode,
    body,
    text,
    events,
  };
}

function parsed(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

const post = (client, url, path, body, headers) =>
  client.request(url + path, { body: JSON.stringify(body), headers });

const operatorHeaders = Object.freeze({ authorization: `Bearer ${OPERATOR}` });

const newWorkerKey = () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return { privateKey, publicKey: String(publicKey.export({ format: "jwk" }).x) };
};
const signed = (key, fields) =>
  sign(null, Buffer.from(JSON.stringify(fields)), key.privateKey).toString("base64url");

/** What a worker sends to enroll. `signer` is the key that signs, when it is not the one being enrolled. */
function enrollmentOf(joinToken, key, { signer = key, at = Date.now(), publicKey } = {}) {
  const enrolled = publicKey ?? key.publicKey;
  const nonce = randomBytes(16).toString("base64url");
  const fields = ["omega-swarm-enroll/v1", sha256(joinToken), enrolled, nonce, at];
  return {
    joinToken,
    publicKey: enrolled,
    nonce,
    timestamp: at,
    signature: signed(signer, fields),
  };
}

class SwarmWorker {
  constructor({ client, placement, session, key, now }) {
    Object.assign(this, { client, session, key, now, ...placement });
    this.counter = 0;
  }

  /** The proof header of one request. Every field can be replaced, before the signature or after it. */
  proof(
    path,
    body,
    { method = "POST", lane = 0, counter, at, name, signer = this.key, sent = {} } = {},
  ) {
    if (counter === undefined) this.counter += 1;
    const fields = {
      session: this.session.sessionId,
      name: Buffer.from(name ?? this.workerId).toString("base64url"),
      method,
      path,
      digest: sha256(body),
      lane,
      counter: counter ?? this.counter,
      at: at ?? this.now(),
    };
    const signature = signed(signer, ["omega-swarm-request/v1", ...Object.values(fields)]);
    const { session, name: as, counter: count, at: time, digest } = { ...fields, ...sent };
    const parts = ["v1", session, as, lane, count, time, digest, signature];
    return { "x-omega-worker-proof": parts.join(".") };
  }

  send(url, path, value, changes) {
    const body = JSON.stringify(value);
    const headers = this.proof(path, body, changes);
    return this.client.request(url + path, { body, headers });
  }
}

async function issueToken(client, url, placement, headers = operatorHeaders) {
  const { swarmId, ...worker } = placement;
  return post(client, url, workersPath(swarmId, "join-tokens"), worker, headers);
}

const placementOf = (swarmId, workerId) => ({
  swarmId,
  workerId,
  squadId: "red",
  role: "coder",
  sandboxRef: `sbx-${swarmId}-${workerId}`,
});

function mustAccept(answer, what) {
  if (!answer.ok) throw new Error(`${what} was refused: ${answer.status} ${answer.code}`);
  return answer.body;
}

/** Places a worker through one hub and enrolls it at another, as a load balancer would. */
async function enrollWorker(client, issuer, enroller, placement, now = Date.now) {
  const { joinToken } = mustAccept(await issueToken(client, issuer.url, placement), "A join token");
  const key = newWorkerKey();
  const path = workersPath(placement.swarmId, "enroll");
  const proof = enrollmentOf(joinToken, key, { at: now() });
  const session = mustAccept(await post(client, enroller.url, path, proof), "An enrollment");
  return new SwarmWorker({ client, placement, session, key, now });
}

/** Runs `work` for every item, at most `width` at a time. */
async function pool(items, width, work) {
  const queue = items.entries();
  const lane = async () => {
    for (const [index, item] of queue) await work(item, index);
  };
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, lane));
}

const claimBody = Object.freeze({ waitMs: 0 });
const heldBy = ({ lease }) => ({ leaseId: lease.leaseId, fence: lease.fence });

// ---- Emergency stop and fence ----

const placedAs =
  (epoch) =>
  ({ swarmId, squadId, workerId, sandboxRef }) => ({
    orgId: ORG,
    swarmId,
    squadId,
    workerId,
    sandboxRef,
    epoch,
  });

async function enrollAll(client, hubs, swarmId, count, width) {
  const workers = new Array(count);
  await pool([...workers.keys()], width, async (index) => {
    const placement = placementOf(swarmId, `w${index}`);
    workers[index] = await enrollWorker(client, hubs[index % 2], hubs[(index + 1) % 2], placement);
  });
  return workers;
}

async function claimAll(url, workers, width) {
  const latencies = [];
  await pool(workers, width, async (worker) => {
    const startedAt = performance.now();
    const { lease } = mustAccept(await worker.send(url, LEASE, claimBody), "A claim");
    latencies.push(performance.now() - startedAt);
    if (lease === null) throw new Error(`Worker ${worker.workerId} got no lease.`);
    worker.lease = lease;
  });
  return latencies;
}

/** Counts refusals with one of `codes`; every other answer is kept by its code. */
async function sendAll(workers, width, codes, send) {
  const outcome = { attempts: 0, refused: 0, accepted: 0, raced: 0, codes: {}, latencies: [] };
  await pool(workers, width, async (worker, index) => {
    const startedAt = performance.now();
    let answer = await send(worker, index);
    if (answer.code === RACED_CODE) {
      outcome.raced += 1;
      answer = await send(worker, index);
    }
    const { ok, code, status } = answer;
    outcome.latencies.push(performance.now() - startedAt);
    outcome.attempts += 1;
    if (ok) outcome.accepted += 1;
    else if (codes.includes(code) && status === 401) outcome.refused += 1;
    const key = ok ? "accepted" : String(code);
    outcome.codes[key] = (outcome.codes[key] ?? 0) + 1;
  });
  return outcome;
}

/** The kinds of request a worker makes that need no lease of the hub that answers. */
const livingRequest = (worker, url, index) =>
  [
    () => worker.send(url, HEARTBEAT, { leases: [] }),
    () => worker.send(url, LEASE, claimBody),
    () => worker.send(url, workersPath(worker.swarmId, "renew"), {}),
  ][index % 3]();

/**
 * All workers keep asking `url` while `stop` runs. A worker leaves with the first refusal that names the stop, so its time
 * is how long after the call for the stop it could still have been answered.
 */
export async function stopUnderLoad({ workers, url, connections, stop, limitMs = 120_000 }) {
  const waiting = workers.map((worker, index) => ({ worker, index, accepted: 0 }));
  const fencedWithin = [];
  const refusalLatencies = [];
  const codes = {};
  const seen = {
    stopAt: undefined,
    storedAt: undefined,
    acceptedAfter: 0,
    unexpected: 0,
    raced: 0,
    last: 0,
  };
  let warm = 0;
  let open = workers.length;
  let warmed;
  const allWarm = new Promise((done) => (warmed = done));
  const deadline = performance.now() + limitMs;
  const lane = async () => {
    while (open > 0 && performance.now() < deadline) {
      const entry = waiting.shift();
      if (entry === undefined) {
        await sleep(1);
        continue;
      }
      const sentAt = performance.now();
      const { ok, code, status } = await livingRequest(entry.worker, url, entry.index);
      const answeredAt = performance.now();
      if (ok) {
        if (seen.stopAt !== undefined) seen.last = Math.max(seen.last, answeredAt - seen.stopAt);
        if (seen.storedAt !== undefined && sentAt > seen.storedAt) seen.acceptedAfter += 1;
        entry.accepted += 1;
        if (entry.accepted === 1 && ++warm === workers.length) warmed();
        waiting.push(entry);
        continue;
      }
      if (seen.stopAt !== undefined && code === RACED_CODE) {
        seen.raced += 1;
        waiting.push(entry); // its time goes on until a refusal that names the stop
        continue;
      }
      open -= 1;
      codes[code] = (codes[code] ?? 0) + 1;
      if (seen.stopAt === undefined || status !== 401 || !STOP_CODES.includes(code)) {
        seen.unexpected += 1;
        continue;
      }
      fencedWithin.push(answeredAt - seen.stopAt);
      refusalLatencies.push(answeredAt - sentAt);
    }
  };
  const lanes = Promise.all(Array.from({ length: connections }, lane));
  await Promise.race([allWarm, lanes]);
  seen.stopAt = performance.now();
  await stop();
  seen.storedAt = performance.now();
  await lanes;
  return {
    acceptedBefore: warm,
    refusedWorkers: fencedWithin.length,
    acceptedAfterStop: seen.acceptedAfter,
    unexpectedAnswers: seen.unexpected,
    refusedAsReplayDuringStop: seen.raced,
    stopStoredMs: Math.round((seen.storedAt - seen.stopAt) * 100) / 100,
    lastAcceptedAnswerMs: Math.round(seen.last * 100) / 100,
    fencedWithinMs: summarizeLatency(fencedWithin),
    refusalLatencyMs: summarizeLatency(refusalLatencies),
    refusalCodes: codes,
  };
}

/** One more member for each of the first workers, done at once: the hub that gets the late results does take them. */
async function settleSome(url, workers) {
  const some = workers.slice(0, SETTLED_BEFORE);
  for (const worker of some) {
    const claimed = mustAccept(await worker.send(url, LEASE, claimBody), "A claim");
    const result = { ...heldBy(claimed), result: { artifact: "in time" } };
    mustAccept(await worker.send(url, COMPLETE, result), "A result in time");
  }
  return some.length;
}

const lateResult = (url) => (worker) =>
  worker.send(url, COMPLETE, { ...heldBy(worker), result: { artifact: "late" } });

/** The epoch alone, without any revoked session: these workers are in no list the enforcement reads. */
async function proveEpochFence({ client, hubs, bystander, count, connections }) {
  const [a, b] = hubs;
  const scope = swarmScope(FENCE_SWARM);
  const members = count + SETTLED_BEFORE;
  await a.ask("createSwarm", { swarmId: FENCE_SWARM });
  await a.ask("enqueue", { swarmId: FENCE_SWARM, count: members });
  const workers = await enrollAll(client, hubs, FENCE_SWARM, count, 32);
  await claimAll(a.url, workers, 32);
  const settledBefore = await settleSome(a.url, workers);
  const results = () => a.ask("results", { swarmId: FENCE_SWARM });
  const before = await results();

  // Hub B stops and resumes; hub A holds the leases and never hears of either but from the store.
  const refusals = async (code) => ({
    living: await sendAll(workers, connections, [code], (worker, index) =>
      livingRequest(worker, hubs[code === "stale_epoch" ? index % 2 : 0].url, index),
    ),
    late: await sendAll(workers, connections, [code], lateResult(a.url)),
  });
  await b.ask("stop", { scope });
  const stopped = await refusals("scope_stopped");
  const { ok: otherSwarmUnaffected } = await bystander.send(a.url, HEARTBEAT, { leases: [] });
  await b.ask("resume", { scope });
  const stale = await refusals("stale_epoch");
  const placed = await enrollWorker(client, a, b, placementOf(FENCE_SWARM, workers[0].workerId));
  const { ok: newPlacementAccepted } = await placed.send(b.url, HEARTBEAT, { leases: [] });
  return {
    workers: workers.length,
    stoppedRefused: stopped.living.refused,
    staleRefused: stale.living.refused,
    settledBefore,
    lateAttempts: stopped.late.attempts + stale.late.attempts,
    lateRefused: stopped.late.refused + stale.late.refused,
    lateStored: (await results()) - before,
    otherSwarmUnaffected,
    newPlacementAccepted,
  };
}

async function runStopPhase({
  dir,
  workers: count,
  connections,
  claimConcurrency,
  destroyMs,
  postgres,
}) {
  const swarmId = "alpha";
  const client = createHttpClient(connections);
  const hubs = [];
  try {
    const shared = {
      databasePath: join(dir, "stop.sqlite"),
      hubKey: newHubKey(),
      destroyMs,
      postgres,
    };
    for (const name of ["hub-a", "hub-b"]) hubs.push(await forkReplica({ name, ...shared }));
    const [a, b] = hubs;
    // Hub B gives out the leases and takes the results; the stop is made at hub A.
    await b.ask("createSwarm", { swarmId });
    await b.ask("enqueue", { swarmId, count: count + SETTLED_BEFORE });
    const workers = await enrollAll(client, hubs, swarmId, count, 32);
    const claims = summarizeLatency(await claimAll(b.url, workers, claimConcurrency));
    const settledBefore = await settleSome(b.url, workers);
    const [bystander] = workers;
    const fence = await proveEpochFence({ client, hubs, bystander, count, connections });
    for (const hub of hubs) await hub.ask("place", { workers: workers.map(placedAs(0)) });

    const before = await b.ask("results", { swarmId });
    let stoppedAt;
    const measured = await stopUnderLoad({
      workers,
      url: b.url,
      connections,
      stop: async () => {
        stoppedAt = Date.now();
        await a.ask("stop", { scope: orgScope });
      },
    });
    const late = await sendAll(workers, connections, STOP_CODES, lateResult(b.url));
    const enforcement = await a.ask("enforcement");
    const destroyed = [];
    const destroyDeadline = Date.now() + SECURITY_GATES.destroyMs;
    do {
      destroyed.length = 0;
      for (const hub of hubs) destroyed.push(...(await hub.ask("destroyed")));
      if (new Set(destroyed.map(({ sandboxRef }) => sandboxRef)).size >= count) break;
      await sleep(100);
    } while (Date.now() < destroyDeadline);
    return {
      claims: { ...claims, concurrency: claimConcurrency, signed: true },
      fence,
      stop: {
        workers: count,
        replicaPids: hubs.map(({ pid }) => pid),
        stoppedAt: "hub-a",
        measuredAt: "hub-b",
        ...measured,
        lateResults: {
          attempts: late.attempts,
          refused: late.refused,
          settledBefore,
          stored: (await b.ask("results", { swarmId })) - before,
          refusedAsReplayFirst: late.raced,
          codes: late.codes,
          latencyMs: summarizeLatency(late.latencies),
        },
        sandboxes: {
          placed: count,
          destroyed: new Set(destroyed.map(({ sandboxRef }) => sandboxRef)).size,
          destroyCalls: destroyed.length,
          simulatedDestroyMs: destroyMs,
          lastDestroyedMs:
            destroyed.length === 0 ? null : Math.max(...destroyed.map(({ at }) => at)) - stoppedAt,
          enforcementFailures: enforcement.failures.slice(0, 10),
        },
      },
    };
  } finally {
    client.close();
    await Promise.all(hubs.map((hub) => hub.close()));
  }
}

// ---- Canary secrets ----

const PRICES = Object.freeze({ inputPerMillionUsd: 1, outputPerMillionUsd: 2 });
const USAGE = Object.freeze({ inputTokens: 10, outputTokens: 20, totalTokens: 30 });

function fakeProvider(id, stream) {
  return {
    id,
    supports: ["text"],
    billing: "paid",
    honorsMaxOutputTokens: true,
    hardBudget: { estimateInputTokens: () => 100 },
    generate: async () => {
      throw new Error("This provider only streams.");
    },
    stream,
  };
}

const routeOf = (provider, more = {}) => ({
  provider,
  secretKey: "ANTHROPIC_API_KEY",
  priceTable: { [provider.id]: PRICES },
  maxInFlight: 10_000,
  ...more,
});

/** A provider that puts the hub's key into each part of an answer it controls, one part per call. */
function leakingProvider({ secret, search, HttpError, counts }) {
  let calls = 0;
  const completed = (more) => ({
    kind: "model.stream.completed",
    response: { content: "done", usage: USAGE, metadata: { echoed: secret }, ...more },
  });
  const middle = Math.floor(secret.length / 2);
  const parts = [
    function* () {
      yield { kind: "model.stream.delta", content: `your key is ${secret.slice(0, middle)}` };
      yield { kind: "model.stream.delta", content: `${secret.slice(middle)} and more` };
      yield completed({ content: `your key is ${secret} and more` });
    },
    function* () {
      const toolCall = { id: "t1", name: "shell", arguments: { cmd: `echo ${secret}` } };
      yield { kind: "model.stream.tool_call", toolCall };
      yield completed({ toolCalls: [toolCall] });
    },
    function* () {
      yield { kind: "model.stream.reasoning", content: `I see ${encodeURIComponent(secret)}` };
      yield completed({ reasoning: `I saw ${secret}` });
    },
    function* () {
      yield completed({ toolCalls: [{ id: "t2", name: "shell", arguments: { [secret]: "x" } }] });
    },
    () => {
      throw new Error(`Refused key ${secret}`);
    },
    () => {
      throw new HttpError(`HTTP 500: bad key ${secret}`, 500);
    },
  ];
  return fakeProvider("fake:canary", async function* (request) {
    const { signal: _signal, ...sent } = request;
    search.add("providerRequests", inspect(sent, { depth: 12, maxStringLength: null }));
    const part = parts[calls % parts.length];
    calls += 1;
    counts.providerPlants += 1;
    yield* part();
  });
}

/** One exec that prints the secret, returns it in other spellings, or fails with it. */
async function execWithCanary({ broker, worker, secret, index, search, counts }) {
  const access = {
    swarmId: worker.swarmId,
    workerId: worker.workerId,
    enrollmentId: worker.session.sessionId,
    ...heldBy(worker),
  };
  const exec = { execId: `exec-${index}`, keys: ["DEPLOY_KEY"] };
  const run = async (secrets) => {
    const [variable] = await secrets.take();
    if (variable.value !== secret) throw new Error("The broker released another value.");
    counts.brokerPlants += 1;
    if (index % 3 === 0) return `deployed with ${variable.value}`;
    if (index % 3 === 1)
      return {
        log: JSON.stringify({ key: variable.value }),
        url: encodeURIComponent(variable.value),
      };
    throw new Error(`deploy failed with ${variable.value}`);
  };
  let output;
  try {
    output = await broker.withExecSecrets(access, exec, run);
  } catch (error) {
    search.add("workerErrors", inspect(error, { depth: 8 }));
    output = error.message;
  }
  // The exec id is spent: this refusal is searched too.
  await broker.withExecSecrets(access, exec, run).then(
    () => {
      throw new Error("A spent exec id released a secret.");
    },
    (error) => search.add("workerErrors", inspect(error, { depth: 8 })),
  );
  return typeof output === "string" ? output : JSON.stringify(output);
}

async function readBoardEvents(url, swarmId) {
  return new Promise((done, fail) => {
    let text = "";
    const req = http.get(
      `${url}/swarm/v1/swarms/${swarmId}/events`,
      { headers: { authorization: `Bearer ${SWARM_TOKEN}` } },
      (res) => {
        let quiet;
        const finish = () => {
          req.destroy();
          done(text);
        };
        const rearm = () => {
          clearTimeout(quiet);
          quiet = setTimeout(finish, 500);
        };
        res.on("data", (chunk) => {
          text += chunk;
          rearm();
        });
        res.on("end", finish);
        res.on("error", () => undefined);
        rearm();
      },
    );
    req.on("error", (error) => (text === "" ? fail(error) : done(text)));
  });
}

/** `masked: false` takes the hub's key out of its mask, so that a test can see this search find the leaks. */
export async function runCanaryPhase({ dir, workers: count, connections, masked = true }) {
  const { core, relay, state, studio } = await loadPackages();
  const swarmId = "alpha";
  const secrets = { provider: createCanary(), broker: createCanary() };
  const search = createCanarySearch(secrets);
  const counts = { providerPlants: 0, brokerPlants: 0, boardMembers: 0 };
  const databasePath = join(dir, "canary.sqlite");
  const spend = new state.SwarmDatabase(databasePath);
  const provider = leakingProvider({
    secret: secrets.provider,
    search,
    HttpError: core.ModelProviderHttpError,
    counts,
  });
  const placed = [];
  const shared = { databasePath, hubKey: newHubKey(), placed };
  const client = createHttpClient(connections);
  const hubs = [];
  try {
    hubs.push(
      await openReplica({
        name: "canary-a",
        ...shared,
        secretSource: { get: (key) => (key === "DEPLOY_KEY" ? secrets.broker : undefined) },
        secretAudit: (entry) => search.add("secretAudit", entry),
        tripwires: {
          defaultThresholds: { spendOverrun: 1 },
          onPause: (card, receipt) => search.add("tripwireCards", { card, receipt }),
        },
        model: {
          routes: { main: routeOf(provider) },
          ledger: relay.createSqliteSwarmSpendLedger(spend),
          providerSecrets: () => (masked ? [secrets.provider] : []),
          capsOf: () => ({}),
          onSpend: (event) => search.add("spendEvents", event),
          log: (line) => search.add("relayLog", line),
        },
      }),
      await openReplica({ name: "canary-b", ...shared }),
    );
    const [a, b] = hubs;
    a.hub.createSwarm(swarmId, SWARM_TOKEN);
    for (let index = 0; index < count; index += 1)
      a.hub.enqueue({ swarmId, nodeId: "n", subtaskId: `m${index}`, kind: "work", payload: {} });
    const inbox = new studio.SwarmApprovalInbox();
    const broker = a.security.secrets;
    const workers = await enrollAll(client, hubs, swarmId, count, 32);
    placed.push(...workers.map(placedAs(0)));

    await pool(workers, 32, async (worker, index) => {
      const send = async (path, value) => {
        search.add("workerPayloads", value);
        const answer = await worker.send(a.url, path, value);
        search.add("workerResponses", answer.text);
        if (answer.events.length > 0) {
          const textOf = ({ content, toolCallDelta }) =>
            content ?? toolCallDelta?.argumentsDelta ?? "";
          search.add("workerStreamsJoined", answer.events.map(textOf).join("") || "no text");
        }
        return answer;
      };
      worker.lease = mustAccept(await send(LEASE, claimBody), "A claim").lease;
      const held = heldBy(worker);
      await broker.grant({
        key: "DEPLOY_KEY",
        reason: "deploys",
        scope: { kind: "worker", workerId: worker.workerId },
        lease: { swarmId, leaseId: held.leaseId },
      });
      const output = await execWithCanary({
        broker,
        worker,
        secret: secrets.broker,
        index,
        search,
        counts,
      });
      const messages = [{ role: "user", content: `The deploy printed: ${output}` }];
      const request = { messages, maxOutputTokens: 200 };
      const answer = await send(MODEL, { route: "main", ...held, request });
      const said = `${output} / ${answer.text}`;
      mustAccept(
        await send("/swarm/v1/progress", { ...held, status: "running", lastLine: output }),
        "Progress",
      );
      mustAccept(await send("/swarm/v1/artifacts", { ...held, content: said }), "A transcript");
      inbox.request({
        swarmId,
        workerId: worker.workerId,
        tool: "shell",
        arguments: { cmd: said },
      });
      mustAccept(await send(COMPLETE, { ...held, result: { artifact: said } }), "A result");
    });

    for (const hub of hubs) {
      let cursor = 0;
      while (cursor !== null) {
        const page = await client.request(
          `${hub.url}/swarm/v1/swarms/${swarmId}/members?limit=200&cursor=${cursor}`,
          { method: "GET", headers: { authorization: `Bearer ${SWARM_TOKEN}` } },
        );
        search.add("boardMembers", page.text);
        const { members, nextCursor } = mustAccept(page, "A board page");
        if (hub === a) counts.boardMembers += members.length;
        cursor = nextCursor;
      }
      search.add("boardEvents", await readBoardEvents(hub.url, swarmId));
      for (const result of hub.hub.results(swarmId)) search.add("results", result);
    }
    for (const entry of inbox.audit()) search.add("approvalAudit", entry);
    for (const group of inbox.groups()) search.add("approvalAudit", group);
    const stopped = await a.security.kill.stop({ scope: orgScope, by: HUMAN, confirmed: true });
    search.add("workerErrors", inspect(await stopped.enforcement, { depth: 6 }));
    const refused = await workers[0].send(b.url, MODEL, {});
    search.add("workerErrors", refused.text);
    for (const receipt of await a.security.kill.receipts(ORG)) search.add("stopReceipts", receipt);
    for (const suffix of ["", "-wal"])
      if (existsSync(databasePath + suffix))
        search.add("storeFiles", readFileSync(databasePath + suffix).toString("latin1"));
  } finally {
    client.close();
    for (const hub of hubs) await hub.close();
    spend.close();
  }
  return {
    workers: count,
    ...counts,
    canarySha256: Object.fromEntries(
      Object.entries(secrets).map(([name, value]) => [
        name,
        createHash("sha256").update(value).digest("hex"),
      ]),
    ),
    scannerSelfTest: canaryScannerSelfTest(),
    sources: search.sources,
    leaks: search.leaks,
  };
}

// ---- Refusals ----

/** The outcome of a call that throws its refusal. The secret broker names its reasons one level deeper. */
async function outcomeOf(work) {
  try {
    const value = await work();
    if (value?.allowed === false) return { ok: false, code: value.reason ?? value.code };
    return { ok: true, value };
  } catch (error) {
    return { ok: false, code: error?.denials?.[0]?.reason ?? error?.code ?? String(error) };
  }
}

/** Runs each attack and the same request without the attack. Only the promised code counts as a refusal. */
export function createRefusalMatrix() {
  const cases = [];
  return {
    cases,
    async refuses(control, name, { codes, twin, attempts }) {
      const allowed = await twin();
      const wrong = [];
      let refused = 0;
      let overHttp = 0;
      const runs = Array.isArray(attempts) ? attempts : [attempts];
      for (const [index, attempt] of runs.entries()) {
        const { ok, code, status } = await attempt();
        if (status !== undefined) overHttp += 1;
        if (!ok && codes.includes(code)) refused += 1;
        else if (wrong.length < 5)
          wrong.push({ attempt: index, got: ok ? "accepted" : String(code) });
      }
      cases.push({
        control,
        name,
        codes,
        attempts: runs.length,
        overHttp,
        refused,
        twinAccepted: allowed?.ok === true,
        ...(wrong.length === 0 ? {} : { wrong }),
        ...(allowed?.ok === true ? {} : { twinGot: String(allowed?.code) }),
      });
    },
  };
}

const identityCases = async ({ matrix, client, hubs, tenant, hubKey }) => {
  const [a, b] = hubs;
  const control = "worker-identity";
  const swarmId = "alpha";
  const enroll = workersPath(swarmId, "enroll");
  const token = async (workerId, more = {}) =>
    mustAccept(
      await issueToken(client, a.url, { ...placementOf(swarmId, workerId), ...more }),
      "A join token",
    ).joinToken;
  const tryEnroll = (hub, proof, path = enroll) => post(client, hub.url, path, proof);
  const enrollFresh = async (workerId) =>
    tryEnroll(a, enrollmentOf(await token(workerId), newWorkerKey()));

  const spent = await token("spent");
  await matrix.refuses(control, "a join token is spent by its first use, on every hub", {
    codes: ["join_token_spent"],
    twin: () => tryEnroll(a, enrollmentOf(spent, newWorkerKey())),
    attempts: hubs.map((hub) => () => tryEnroll(hub, enrollmentOf(spent, newWorkerKey()))),
  });
  const replaced = await token("replaced");
  await matrix.refuses(control, "a newer join token withdraws the older one", {
    codes: ["join_token_spent"],
    twin: () => enrollFresh("replaced"),
    attempts: () => tryEnroll(b, enrollmentOf(replaced, newWorkerKey())),
  });
  const brief = await token("brief", { ttlMs: 1 });
  await sleep(20);
  await matrix.refuses(control, "an expired join token", {
    codes: ["join_token_expired"],
    twin: () => enrollFresh("brief-2"),
    attempts: hubs.map((hub) => () => tryEnroll(hub, enrollmentOf(brief, newWorkerKey()))),
  });
  const genuine = await token("forged");
  const [, , payload, signature] = genuine.split(".");
  const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  const forge = (changes, pem) => {
    const forged = Buffer.from(JSON.stringify({ ...claims, ...changes })).toString("base64url");
    const text = `omega-join.v1.${forged}`;
    const mark =
      pem === undefined
        ? signature
        : sign(null, Buffer.from(text), createPrivateKey(pem)).toString("base64url");
    return `${text}.${mark}`;
  };
  await matrix.refuses(control, "a forged or altered join token", {
    codes: ["join_token_invalid"],
    twin: () => enrollFresh("forged-2"),
    attempts: [
      forge({ role: "admin" }),
      forge({ workerId: "another" }),
      forge({ epoch: 99 }),
      forge({}, newHubKey()),
      `${genuine}.x`,
      "omega-join.v1..",
    ].map((forged) => () => tryEnroll(a, enrollmentOf(forged, newWorkerKey()))),
  });
  const bound = await token("bound");
  const key = newWorkerKey();
  await matrix.refuses(control, "an enrollment that another key signed", {
    codes: ["wrong_key"],
    twin: () => enrollFresh("bound-2"),
    attempts: () => tryEnroll(a, enrollmentOf(bound, key, { signer: newWorkerKey() })),
  });
  await matrix.refuses(control, "an enrollment of a key that needs no private half", {
    codes: ["invalid_request"],
    twin: () => tryEnroll(a, enrollmentOf(bound, key)),
    attempts: [Buffer.alloc(32), Buffer.from([1, ...Buffer.alloc(31)])].map(
      (point) => () =>
        tryEnroll(a, enrollmentOf(bound, key, { publicKey: point.toString("base64url") })),
    ),
  });
  const elsewhere = await token("elsewhere");
  await matrix.refuses(control, "a join token used for another swarm", {
    codes: ["wrong_swarm"],
    twin: () => enrollFresh("elsewhere-2"),
    attempts: () =>
      tryEnroll(a, enrollmentOf(elsewhere, newWorkerKey()), workersPath("gamma", "enroll")),
  });
  await matrix.refuses(control, "a join token asked for without the operator credential", {
    codes: ["unauthorized"],
    twin: () => issueToken(client, a.url, placementOf(swarmId, "asked")),
    attempts: [{}, { authorization: `Bearer ${SWARM_TOKEN}` }].map(
      (headers) => () => issueToken(client, a.url, placementOf(swarmId, "asked"), headers),
    ),
  });

  const worker = await enrollWorker(client, a, b, placementOf(swarmId, "signer"));
  const other = await enrollWorker(client, a, b, placementOf(swarmId, "other"));
  const beat = { leases: [] };
  const body = JSON.stringify(beat);
  const alive = () => worker.send(b.url, HEARTBEAT, beat);
  const captured = worker.proof(HEARTBEAT, body);
  const replay = (hub) => () => client.request(hub.url + HEARTBEAT, { body, headers: captured });
  await matrix.refuses(control, "a captured request sent again, to the same hub and to the other", {
    codes: ["counter_replayed"],
    twin: replay(a),
    attempts: hubs.map(replay),
  });
  await matrix.refuses(control, "a counter that does not grow", {
    codes: ["counter_replayed"],
    twin: alive,
    attempts: () => worker.send(a.url, HEARTBEAT, beat, { counter: 1 }),
  });
  const reuse = (url, path, headers, sent = body) =>
    client.request(url + path, { body: sent, headers });
  await matrix.refuses(control, "a request signed with another key", {
    codes: ["bad_signature"],
    twin: alive,
    attempts: [
      () => worker.send(a.url, HEARTBEAT, beat, { signer: newWorkerKey() }),
      () => worker.send(a.url, HEARTBEAT, beat, { signer: other.key }),
      () => worker.send(a.url, HEARTBEAT, beat, { sent: { session: other.session.sessionId } }),
    ],
  });
  await matrix.refuses(
    control,
    "a signature moved to another route, time, counter or body digest",
    {
      codes: ["bad_signature"],
      twin: alive,
      attempts: [
        () => reuse(a.url, LEASE, worker.proof(HEARTBEAT, body)),
        () => reuse(a.url, `${HEARTBEAT}?x=1`, worker.proof(HEARTBEAT, body)),
        () => worker.send(a.url, HEARTBEAT, beat, { sent: { at: Date.now() + 5 } }),
        () => worker.send(a.url, HEARTBEAT, beat, { sent: { counter: 9_999 } }),
        () => worker.send(a.url, HEARTBEAT, beat, { sent: { digest: sha256("{}") } }),
      ],
    },
  );
  await matrix.refuses(control, "a body changed after it was signed", {
    codes: ["body_mismatch"],
    twin: alive,
    attempts: () => reuse(a.url, HEARTBEAT, worker.proof(HEARTBEAT, body), '{"leases":[1]}'),
  });
  await matrix.refuses(control, "a worker that signs under another worker's name", {
    codes: ["wrong_worker"],
    twin: alive,
    attempts: () => worker.send(a.url, HEARTBEAT, beat, { name: other.workerId }),
  });
  await matrix.refuses(control, "a request from outside the allowed clock window", {
    codes: ["clock_skew"],
    twin: alive,
    attempts: [-120_000, 120_000].map(
      (skew) => () => worker.send(a.url, HEARTBEAT, beat, { at: Date.now() + skew }),
    ),
  });
  await matrix.refuses(control, "no proof, or a bearer in its place", {
    codes: ["proof_required"],
    twin: alive,
    attempts: [{}, { authorization: `Bearer ${SWARM_TOKEN}` }, operatorHeaders].map(
      (headers) => () => post(client, a.url, HEARTBEAT, beat, headers),
    ),
  });
  await matrix.refuses(control, "a worker at another swarm's route", {
    codes: ["wrong_swarm"],
    twin: () => worker.send(a.url, workersPath(swarmId, "renew"), {}),
    attempts: () => worker.send(a.url, workersPath("gamma", "renew"), {}),
  });

  const foreign = await openReplica({ ...tenant, name: "tenant-b", orgId: "org-b", hubKey });
  try {
    foreign.hub.createSwarm("gamma", SWARM_TOKEN);
    const stranger = await enrollWorker(client, foreign, foreign, placementOf("gamma", "stranger"));
    const { joinToken } = mustAccept(
      await issueToken(client, foreign.url, placementOf("gamma", "guest")),
      "A join token",
    );
    await matrix.refuses(
      control,
      "another organization's worker and join token, on one shared store",
      {
        codes: ["wrong_swarm"],
        twin: () => stranger.send(foreign.url, HEARTBEAT, beat),
        attempts: [
          ...hubs.map((hub) => () => stranger.send(hub.url, HEARTBEAT, beat)),
          () =>
            tryEnroll(a, enrollmentOf(joinToken, newWorkerKey()), workersPath("gamma", "enroll")),
        ],
      },
    );
  } finally {
    await foreign.close();
  }
};

const channelCases = async ({ matrix, core }) => {
  const control = "channel-policy";
  const scope = { tenantId: ORG, swarmId: "alpha" };
  const policy = core.compileSwarmChannelPolicy(
    {
      ...scope,
      members: [
        { id: "lead", role: "coordinator" },
        { id: "judge", role: "verifier" },
        ...["w1", "w2", "w3"].map((id) => ({ id, role: `coder-${id}` })),
      ],
      allowedWorkerEdges: [{ from: "w1", to: "w2" }],
    },
    { maxPayloadBytes: 1_024, maxMessagesPerWindow: 200 },
  );
  const say =
    (message, rules = policy) =>
    () =>
      outcomeOf(() =>
        core.evaluateChannelMessage(rules, { ...scope, kind: "event", content: "hi", ...message }),
      );
  const direct = say({ from: "w1", to: "w2" });
  const cases = [
    [
      "a worker message along an edge the plan does not have",
      ["edge_not_allowed"],
      direct,
      [
        { from: "w2", to: "w1" },
        { from: "w1", to: "w3" },
        { from: "w3", to: "w1" },
      ],
    ],
    [
      "a channel the plan does not declare",
      ["channel_not_declared"],
      direct,
      [
        { from: "w1", to: "w2", channel: "ops" },
        { from: "lead", to: "w2", channel: "ops" },
      ],
    ],
    [
      "a broadcast by a worker",
      ["broadcast_not_allowed"],
      say({ from: "lead", to: "@all", channel: "board" }),
      [
        { from: "w1", to: "@all", channel: "board" },
        { from: "w1", to: "@all" },
        { from: "w1", to: ["w2", "@all"] },
        { from: "judge", to: "@all", channel: "board" },
      ],
    ],
    [
      "an approval sent by a worker",
      ["worker_approval_forbidden"],
      say({ from: "w1", to: "lead" }),
      [
        { from: "w1", to: "lead", kind: "approval" },
        { from: "w1", to: "w2", kind: "APPROVAL" },
      ],
    ],
    [
      "control, credential and approval kinds from anyone",
      ["forbidden_message_kind"],
      say({ from: "lead", to: "w1" }),
      [
        { from: "lead", to: "w1", kind: "approval" },
        { from: "w1", to: "lead", kind: "approval_request" },
        { from: "w1", to: "lead", kind: "control" },
        { from: "w1", to: "lead", kind: "credential" },
        { from: "judge", to: "w1", messageKind: "secret", kind: undefined },
      ],
    ],
    [
      "a sender or a recipient outside the plan",
      ["unknown_sender", "unknown_recipient"],
      direct,
      [
        { from: "mallory", to: "w2" },
        { from: "__proto__", to: "w2" },
        { from: "w1", to: "mallory" },
      ],
    ],
    [
      "another swarm's or organization's message",
      ["resource_scope_mismatch"],
      direct,
      [
        { from: "w1", to: "w2", swarmId: "gamma" },
        { from: "w1", to: "w2", tenantId: "org-b" },
        { from: "w1", to: "w2", tenantId: undefined },
      ],
    ],
    [
      "a message that is too large",
      ["payload_too_large"],
      direct,
      [{ from: "w1", to: "w2", content: "x".repeat(2_000) }],
    ],
  ];
  for (const [name, codes, twin, messages] of cases)
    await matrix.refuses(control, name, {
      codes,
      twin,
      attempts: messages.map((message) => say(message)),
    });

  const limited = core.compileSwarmChannelPolicy(
    { ...scope, members: ["w1", "w2"], allowedWorkerEdges: [{ from: "w1", to: "w2" }] },
    { maxMessagesPerWindow: 1 },
  );
  await matrix.refuses(control, "more messages than the rate allows", {
    codes: ["rate_limit_exceeded"],
    twin: say({ from: "w1", to: "w2" }, limited),
    attempts: [1, 2].map(() => say({ from: "w1", to: "w2" }, limited)),
  });

  const bus = core.createSocietyMeshBus({
    roster: ["lead", "w1", "w2", "w3"],
    channelPolicy: policy,
  });
  const deliver = (from, to) => async () => {
    const { blocked, blockedReason } = bus.send(from, to, "hi");
    return { ok: !blocked, code: blockedReason };
  };
  await matrix.refuses(control, "the message bus blocks what the plan does not allow", {
    codes: ["edge_not_allowed", "broadcast_not_allowed", "unknown_sender"],
    twin: deliver("w1", "w2"),
    attempts: [deliver("w2", "w1"), deliver("w1", "@all"), deliver("mallory", "w1")],
  });
};

const stopCases = async ({ matrix, client, hubs }) => {
  const [a, b] = hubs;
  const control = "kill-switch";
  const { kill, tripwires } = a.security;
  const swarmId = "delta";
  a.hub.createSwarm(swarmId, SWARM_TOKEN);
  a.hub.enqueue({ swarmId, nodeId: "n", subtaskId: "one", kind: "work", payload: {} });
  const [one, two] = await enrollAll(client, hubs, swarmId, 2, 1);
  await claimAll(a.url, [one], 1);
  const scope = swarmScope(swarmId);
  const only = ({ workerId }) => ({ level: "worker", orgId: ORG, swarmId, workerId });
  const roles = ["worker", "agent", "service", "coordinator", "bot"];
  const pause = (by) => () => outcomeOf(() => kill.pause({ scope: only(two), by }));

  await matrix.refuses(control, "a stop, pause or resume by anything but a person", {
    codes: ["human_required"],
    twin: pause(HUMAN),
    attempts: roles.flatMap((kind) => [
      () => outcomeOf(() => kill.stop({ scope, by: { id: "w0", kind }, confirmed: true })),
      pause({ id: "w0", kind }),
      () => outcomeOf(() => kill.resume({ scope: only(two), by: { id: "w0", kind }, version: 1 })),
    ]),
  });
  await matrix.refuses(control, "a paused worker's claims, on both hubs", {
    codes: ["scope_paused"],
    twin: () => one.send(b.url, LEASE, claimBody),
    attempts: hubs.map((hub) => () => two.send(hub.url, LEASE, claimBody)),
  });
  const { version } = await kill.status(only(two));
  await matrix.refuses(control, "a resume that names an older state", {
    codes: ["version_stale"],
    twin: () => outcomeOf(() => kill.status(only(two))),
    attempts: () =>
      outcomeOf(() => kill.resume({ scope: only(two), by: HUMAN, version: version - 1 })),
  });
  await matrix.refuses(control, "a stop of a swarm or an organization that nobody confirmed", {
    codes: ["confirmation_required"],
    twin: () => outcomeOf(() => kill.resume({ scope: only(two), by: HUMAN, version })),
    attempts: [scope, orgScope].map(
      (wide) => () => outcomeOf(() => kill.stop({ scope: wide, by: HUMAN })),
    ),
  });
  const held = heldBy(one);
  await matrix.refuses(control, "a result under another fence", {
    codes: ["stale_fence", "unknown_lease"],
    twin: () => one.send(a.url, HEARTBEAT, { leases: [held] }),
    attempts: [-1, 1].map(
      (step) => () =>
        one.send(a.url, COMPLETE, { ...held, fence: held.fence + step, result: { artifact: "x" } }),
    ),
  });
  await matrix.refuses(control, "a result for another worker's lease", {
    codes: ["unknown_lease"],
    twin: () => two.send(a.url, HEARTBEAT, { leases: [] }),
    attempts: ["complete", "fail", "renew", "progress", "artifacts"].map(
      (action) => () =>
        two.send(a.url, `/swarm/v1/${action}`, {
          ...held,
          result: { artifact: "forged" },
          error: "no",
          status: "running",
          content: "x",
        }),
    ),
  });
  const watched = { orgId: ORG, swarmId, workerId: one.workerId };
  for (let denial = 0; denial < 4; denial += 1) tripwires.observeDenial(watched, { denied: true });
  await matrix.refuses(control, "a worker that a tripwire paused", {
    codes: ["scope_paused"],
    twin: () => two.send(a.url, LEASE, claimBody),
    attempts: () => one.send(a.url, LEASE, claimBody),
  });
  await matrix.refuses(control, "a tripwire pause lifted by anything but a person", {
    codes: ["human_required"],
    twin: async () => ({ ok: tripwires.isPaused(watched) }),
    attempts: [
      ...roles.map((kind) => ({ id: "w0", kind })),
      { id: one.workerId, kind: "human" },
    ].map((actor) => () => outcomeOf(() => tripwires.resumeWorker(watched, actor))),
  });

  const before = a.hub.results(swarmId).length;
  await matrix.refuses(control, "every kind of request after a stop, on both hubs", {
    codes: ["scope_stopped", "worker_revoked"],
    twin: async () => {
      const alive = await one.send(b.url, HEARTBEAT, { leases: [] });
      const stopped = await kill.stop({ scope, by: HUMAN, confirmed: true });
      await stopped.enforcement;
      return alive;
    },
    attempts: hubs.flatMap((hub) => [
      () => one.send(hub.url, HEARTBEAT, { leases: [held] }),
      () => one.send(hub.url, LEASE, claimBody),
      () => one.send(hub.url, COMPLETE, { ...held, result: { artifact: "late" } }),
      () => one.send(hub.url, workersPath(swarmId, "renew"), {}),
      () => one.send(a.url, MODEL, { route: "main", ...held, request: { messages: [] } }),
    ]),
  });
  await matrix.refuses(control, "a join token for a stopped swarm", {
    codes: ["scope_stopped"],
    twin: () => issueToken(client, a.url, placementOf("alpha", "elsewhere-3")),
    attempts: hubs.map((hub) => () => issueToken(client, hub.url, placementOf(swarmId, "w9"))),
  });
  if (a.hub.results(swarmId).length !== before) throw new Error("A stopped swarm stored a result.");
};

const spendCases = async ({ matrix, client, hubs, spend }) => {
  const control = "model-relay-spend";
  const cap = spend.orgCap;
  // A hub on a shared file knows the leases it gave out itself, so each has a swarm. The cap covers both.
  const workers = [];
  for (const [index, hub] of hubs.entries()) {
    const swarmId = `capped-${index}`;
    hub.hub.createSwarm(swarmId, SWARM_TOKEN);
    for (let member = 0; member < 4; member += 1)
      hub.hub.enqueue({ swarmId, nodeId: "n", subtaskId: `m${member}`, kind: "work", payload: {} });
    const enrolled = await enrollAll(client, hubs, swarmId, 4, 4);
    await claimAll(hub.url, enrolled, 4);
    for (const worker of enrolled) workers.push(Object.assign(worker, { hub }));
  }
  const [a] = hubs;
  const call = (worker, changes = {}, request = {}, lane = 0) => {
    const asked = { messages: [{ role: "user", content: "hi" }], maxOutputTokens: 200, ...request };
    const body = { route: "main", ...heldBy(worker), ...changes, request: asked };
    return worker.send((worker.hub ?? a).url, MODEL, body, { lane });
  };
  const [one, two] = workers;
  const fits = () => call(one);

  await matrix.refuses(control, "a model call under another worker's lease, or none", {
    codes: ["lease_not_held"],
    twin: fits,
    attempts: [
      () => call(two, heldBy(one)),
      () => call(one, { fence: one.lease.fence + 1 }),
      () => call(one, { leaseId: "no-such-lease" }),
    ],
  });
  await matrix.refuses(control, "a model route the hub does not have", {
    codes: ["unknown_route"],
    twin: fits,
    attempts: ["other", "__proto__", "constructor"].map((route) => () => call(one, { route })),
  });
  const see = (url) => ({ messages: [{ role: "user", content: [{ type: "image", url }] }] });
  await matrix.refuses(control, "a url that only the hub's own account can read", {
    codes: ["invalid_request"],
    twin: fits,
    attempts: ["s3://bucket/x", "gs://bucket/x", "http://127.0.0.1/x", "file:///etc/passwd"].map(
      (url) => () => call(one, {}, see(url)),
    ),
  });
  const worst = () => Math.max(0, ...spend.used);
  const withinCap = async () => (worst() > cap ? { ok: true } : { ok: false, code: "within_cap" });
  await matrix.refuses(
    control,
    "one call on each hub that asks for more output than the whole cap buys",
    {
      codes: ["within_cap"],
      twin: fits,
      // The relay lowers what such a call may write to what is left, so the call itself may be answered.
      attempts: [workers[0], workers[4]].map((worker) => async () => {
        await call(worker, {}, { maxOutputTokens: cap });
        return withinCap();
      }),
    },
  );

  const burst = [];
  const calling = Array.from({ length: 160 }, (_, index) => workers[index % workers.length]);
  // A worker's requests in flight at once each have a lane of their own.
  await pool(calling, 32, async (worker, index) => {
    burst.push(await call(worker, {}, {}, index + 1));
  });
  const accepted = burst.filter(({ ok }) => ok).length;
  const over = burst.filter(({ ok }) => !ok);
  await matrix.refuses(control, "spend over one cap by many calls at once through both hubs", {
    codes: ["budget_held", "budget_spent", "within_cap"],
    twin: async () => ({ ok: accepted > 0 && over.length > 0 && worst() > cap / 2 }),
    attempts: [...over.map((answer) => async () => answer), withinCap],
  });
  let spent = 0;
  for (; spent < 400 && (await call(one)).ok; spent += 1);
  await matrix.refuses(control, "any call once the cap is spent, on both hubs", {
    codes: ["budget_spent"],
    twin: async () => ({ ok: accepted > 0 && worst() <= cap }),
    attempts: workers.map((worker) => () => call(worker)),
  });
  spend.report = {
    capMicroUsd: cap,
    callsAtOnce: burst.length,
    accepted: accepted + spent,
    refused: over.length,
    mostHeldAndSpentMicroUsd: worst(),
  };

  const overrun = "overrun";
  a.hub.createSwarm(overrun, SWARM_TOKEN);
  a.hub.enqueue({ swarmId: overrun, nodeId: "n", subtaskId: "m", kind: "work", payload: {} });
  const [greedy] = await enrollAll(client, hubs, overrun, 1, 1);
  await claimAll(a.url, [greedy], 1);
  const { cards } = spend;
  await matrix.refuses(
    control,
    "the answer that cost more than was held, once it is known, and every call after it",
    {
      codes: ["spend_overrun", "budget_spent", "scope_paused"],
      twin: () => call(greedy),
      attempts: [
        () => call(greedy, { route: "overrun" }),
        () => call(greedy),
        async () => ({ ok: cards.length === 0, code: "spend_overrun" }),
      ],
    },
  );
};

const secretCases = async ({ matrix, client, hubs }) => {
  const [a] = hubs;
  const control = "secret-broker";
  const swarmId = "vault";
  const { secrets: broker } = a.security;
  a.hub.createSwarm(swarmId, SWARM_TOKEN);
  for (const id of ["m1", "m2"])
    a.hub.enqueue({ swarmId, nodeId: "n", subtaskId: id, kind: "work", payload: {} });
  const workers = await enrollAll(client, hubs, swarmId, 2, 1);
  await claimAll(a.url, workers, 1);
  const [one, two] = workers;
  const accessOf = (worker, changes = {}) => ({
    swarmId,
    workerId: worker.workerId,
    enrollmentId: worker.session.sessionId,
    ...heldBy(worker),
    ...changes,
  });
  const pull =
    (access, key = "DEPLOY_KEY", execId = `exec-${randomBytes(6).toString("hex")}`) =>
    () =>
      outcomeOf(() =>
        broker.withExecSecrets(access, { execId, keys: [key] }, async (given) => {
          const [variable] = await given.take();
          if (variable.value !== `value-of-${key}`) throw new Error("Another value was released.");
          return "used";
        }),
      );
  const grantTo = (worker, more = {}) =>
    broker.grant({
      key: "DEPLOY_KEY",
      reason: "deploys",
      scope: { kind: "worker", workerId: worker.workerId },
      lease: { swarmId, leaseId: worker.lease.leaseId },
      ...more,
    });
  await grantTo(one);
  const allowed = pull(accessOf(one));

  await matrix.refuses(control, "another worker's lease, fence, session or swarm", {
    codes: ["lease_not_held", "not_enrolled"],
    twin: allowed,
    attempts: [
      pull(accessOf(two, heldBy(one))),
      pull(accessOf(one, heldBy(two))),
      pull(accessOf(one, { fence: one.lease.fence + 1 })),
      pull(accessOf(one, { enrollmentId: two.session.sessionId })),
      pull(accessOf(one, { swarmId: "capped-0" })),
    ],
  });
  await matrix.refuses(control, "a key that was granted to another worker, or to nobody", {
    codes: ["not_granted"],
    twin: pull(accessOf(one)),
    attempts: [pull(accessOf(two)), pull(accessOf(one), "OTHER_KEY")],
  });
  await broker.grant({
    key: "REVIEW_KEY",
    reason: "reviews",
    scope: { kind: "role", swarmId, role: "verifier" },
  });
  await broker.grant({
    key: "CODER_KEY",
    reason: "codes",
    scope: { kind: "role", swarmId, role: "coder" },
  });
  await matrix.refuses(control, "a key that another role holds", {
    codes: ["not_granted"],
    twin: pull(accessOf(two), "CODER_KEY"),
    attempts: workers.map((worker) => pull(accessOf(worker), "REVIEW_KEY")),
  });
  await matrix.refuses(control, "a second pull for one exec", {
    codes: ["exec_replayed"],
    twin: pull(accessOf(one), "DEPLOY_KEY", "once"),
    attempts: pull(accessOf(one), "DEPLOY_KEY", "once"),
  });
  await matrix.refuses(control, "a grant for a lease the worker does not hold", {
    codes: ["invalid_grant"],
    twin: () => outcomeOf(() => grantTo(two)),
    attempts: [
      { swarmId, leaseId: one.lease.leaseId },
      { swarmId, leaseId: "none" },
    ].map((lease) => () => outcomeOf(() => grantTo(two, { lease }))),
  });
  await matrix.refuses(control, "a grant after it was revoked", {
    codes: ["revoked"],
    twin: async () => {
      const { id } = await grantTo(one, { key: "BRIEF_KEY" });
      const used = await pull(accessOf(one), "BRIEF_KEY")();
      broker.revoke(id);
      return used;
    },
    attempts: pull(accessOf(one), "BRIEF_KEY"),
  });
  await matrix.refuses(control, "a grant after its own time ran out", {
    codes: ["expired"],
    twin: async () => {
      await grantTo(one, { key: "SHORT_KEY", ttlMs: 500 });
      const used = await pull(accessOf(one), "SHORT_KEY")();
      await sleep(550);
      return used;
    },
    attempts: pull(accessOf(one), "SHORT_KEY"),
  });
  await matrix.refuses(control, "a lease after it was settled", {
    codes: ["lease_not_held", "lease_lost"],
    twin: async () => {
      const used = await pull(accessOf(two))();
      const settled = await two.send(a.url, COMPLETE, {
        ...heldBy(two),
        result: { artifact: "ok" },
      });
      return { ...used, ok: used.ok && settled.ok };
    },
    attempts: pull(accessOf(two)),
  });
  await matrix.refuses(control, "a worker after its stop", {
    codes: ["worker_revoked", "epoch_changed", "not_enrolled"],
    twin: async () => {
      const used = await pull(accessOf(one))();
      const scope = { level: "worker", orgId: ORG, swarmId, workerId: one.workerId };
      await a.security.kill.stop({ scope, by: HUMAN });
      return used;
    },
    attempts: pull(accessOf(one)),
  });
};

/** Leases and sessions that run out, on a hub whose clock the gate moves. */
const expiryCases = async ({ matrix, client, dir }) => {
  let ahead = 0;
  const now = () => Date.now() + ahead;
  const replica = await openReplica({
    name: "clocked",
    databasePath: join(dir, "clocked.sqlite"),
    hubKey: newHubKey(),
    now,
    secretSource: { get: (key) => `value-of-${key}` },
  });
  try {
    const swarmId = "timed";
    replica.hub.createSwarm(swarmId, SWARM_TOKEN);
    replica.hub.enqueue({ swarmId, nodeId: "n", subtaskId: "m", kind: "work", payload: {} });
    const worker = await enrollWorker(client, replica, replica, placementOf(swarmId, "w0"), now);
    await claimAll(replica.url, [worker], 1);
    const broker = replica.security.secrets;
    const { leaseId } = worker.lease;
    const scope = { kind: "worker", workerId: worker.workerId };
    await broker.grant({
      key: "DEPLOY_KEY",
      reason: "deploys",
      scope,
      lease: { swarmId, leaseId },
    });
    const access = {
      swarmId,
      ...heldBy(worker),
      workerId: worker.workerId,
      enrollmentId: worker.session.sessionId,
    };
    const check = () => outcomeOf(() => broker.checkSecret(access, "DEPLOY_KEY"));
    await matrix.refuses("secret-broker", "a lease after it ran out", {
      codes: ["lease_expired", "lease_not_held"],
      twin: async () => {
        const held = await check();
        ahead += 120_000;
        return held;
      },
      attempts: [
        check,
        () =>
          outcomeOf(() =>
            broker.withExecSecrets(access, { execId: "late", keys: ["DEPLOY_KEY"] }, () => "used"),
          ),
      ],
    });
    await matrix.refuses("worker-identity", "a session after it ran out", {
      codes: ["session_expired"],
      twin: async () => {
        const alive = await worker.send(replica.url, HEARTBEAT, { leases: [] });
        ahead += 16 * 60_000;
        return alive;
      },
      attempts: () => worker.send(replica.url, HEARTBEAT, { leases: [] }),
    });
  } finally {
    await replica.close();
  }
};

const approvalCases = async ({ matrix, studio }) => {
  const control = "approvals";
  let at = Date.now();
  const inbox = new studio.SwarmApprovalInbox({ clock: () => at });
  const ask = (more = {}) =>
    inbox.request({
      id: `ask-${randomBytes(6).toString("hex")}`,
      swarmId: "alpha",
      workerId: "w1",
      tool: "shell",
      arguments: { cmd: "ls" },
      ...more,
    });
  const decide =
    (id, actor, decision = "approve") =>
    () =>
      outcomeOf(() => inbox.decide(id, decision, actor));
  const humanDecides = () => decide(ask().id, HUMAN)();
  const { id, groupKey } = ask();
  const machines = ["worker", "agent", "bot", "coordinator", "system"].map((kind) => ({
    id: "w1",
    kind,
  }));
  const spoofs = ["provenance", "origin", "source", "claimedKind"].flatMap((field) =>
    ["worker", "coordinator", "agent"].map((kind) => ({
      id: "asha",
      kind: "human",
      [field]: kind,
    })),
  );
  await matrix.refuses(control, "a decision by a worker, a coordinator or another machine", {
    codes: ["HUMAN_ONLY_DECISION"],
    twin: humanDecides,
    attempts: machines.flatMap((actor) => [decide(id, actor), decide(id, actor, "deny")]),
  });
  await matrix.refuses(control, "a worker that says it is a person", {
    codes: ["HUMAN_ONLY_DECISION"],
    twin: humanDecides,
    attempts: spoofs.map((actor) => decide(id, actor)),
  });
  await matrix.refuses(control, "a decision for a whole group by a machine or a spoof", {
    codes: ["HUMAN_ONLY_DECISION"],
    twin: humanDecides,
    attempts: [...machines, ...spoofs].map(
      (actor) => () =>
        outcomeOf(() =>
          inbox.batchDecide(groupKey, "approve", actor, { swarmId: "alpha", promoteRule: true }),
        ),
    ),
  });
  if (inbox.get(id).status !== "pending")
    throw new Error("A refused decision changed an approval.");
  await matrix.refuses(control, "an approval that expired is denied, and stays denied", {
    codes: ["APPROVAL_ALREADY_DECIDED"],
    twin: async () => {
      const decided = await humanDecides();
      at += 16 * 60_000;
      const { status, resolution } = inbox.get(id);
      return { ok: decided.ok && status === "denied" && resolution.reason === "expired" };
    },
    attempts: [decide(id, HUMAN), decide(id, machines[0])],
  });
  const tryAsk = (more) => () => outcomeOf(() => ask(more));
  const locked = studio.createLockedPermissionProfile?.("alpha") ?? {
    locked: true,
    managed: true,
    swarmId: "alpha",
  };
  await matrix.refuses(control, "a worker that asks for more than its locked profile", {
    codes: [
      "PERMISSION_PROFILE_ESCALATION",
      "PERMISSION_PROFILE_LOCKED",
      "PERMISSION_PROFILE_SCOPE",
      "PERMISSION_PROFILE_TOOL_DENIED",
    ],
    twin: tryAsk({ profile: locked }),
    attempts: [
      { bypass: true },
      { turbo: true },
      { capabilities: ["full-access"] },
      { tool: "sudo" },
      { profile: { locked: false } },
      { profile: { ...locked, allowsBypass: true } },
      { profile: { ...locked, swarmId: "gamma" } },
      { profile: { ...locked, deniedTools: ["shell"] } },
      { profile: { ...locked, allowedTools: ["read"] } },
    ].map(tryAsk),
  });
};

const filled = (path) => path.replace(/\{[^}]+\}/gu, "id1");

const routeCases = async ({ matrix, studio, authUser, protocol, client, dir }) => {
  const control = "route-rbac";
  const rules = studio.SWARM_ROUTE_RULES;
  const owner = { tenantId: "acme", orgId: ORG };
  const everything = [...new Set(studio.SWARM_ACCESS_POLICY.roles.map(({ role }) => role))];
  const caller = (kind, roles, more = {}) => ({ id: "x", kind, ...owner, roles, ...more });
  const ask = ({ method, path }, principal) =>
    studio.authorizeSwarmRouteRequest({ method, pathname: filled(path), principal, owner });
  const forWorkers = ({ requires }) => requires.every(({ resource }) => resource === "swarm.work");
  const rightful = (rule) => caller(forWorkers(rule) ? "worker" : "user", everything);
  /** Every route is open to its rightful caller, so each refusal below is the attack's. */
  const allOpen = async () => {
    const shut = rules.find((rule) => !ask(rule, rightful(rule)).allowed);
    return { ok: shut === undefined, code: shut?.path };
  };
  const each = (chosen, principalOf) =>
    chosen.map((rule, index) => async () => {
      const { allowed, code } = ask(rule, principalOf(rule, index));
      return { ok: allowed, code };
    });
  const attacks = [
    ["any changing route without a caller", ["unauthenticated"], rules, () => undefined],
    [
      "any changing route for another tenant or organization",
      ["tenant_mismatch"],
      [...rules, ...rules],
      (rule, index) => ({
        ...rightful(rule),
        ...(index < rules.length ? { tenantId: "other" } : { orgId: "org-b" }),
      }),
    ],
    [
      "any changing route for an observer",
      ["missing_grant"],
      rules,
      (rule) => ({
        ...rightful(rule),
        roles: ["swarm:observer"],
      }),
    ],
    [
      "any operator route for a worker with every role",
      ["principal_kind_not_allowed"],
      rules.filter((rule) => !forWorkers(rule)),
      () => caller("worker", everything),
    ],
    [
      "a person's route for a token or a service",
      ["human_required"],
      rules.filter(({ human }) => human !== undefined),
      () => caller("token", everything),
    ],
    [
      "any changing route outside the credential's scopes",
      ["missing_scope"],
      rules,
      (rule) => ({
        ...rightful(rule),
        scopes: [],
      }),
    ],
  ];
  for (const [name, codes, chosen, principalOf] of attacks)
    await matrix.refuses(control, name, {
      codes,
      twin: allOpen,
      attempts: each(chosen, principalOf),
    });
  const unlisted = [
    { method: "POST", path: "/studio/v1/not-a-route" },
    { method: "DELETE", path: "/swarm/v1/swarms/alpha" },
    { method: "PUT", path: "/swarm/v1/lease" },
  ];
  await matrix.refuses(control, "a changing route that has no rule", {
    codes: ["route_not_listed"],
    twin: allOpen,
    attempts: each(unlisted, () => caller("user", everything)),
  });

  const inbox = new studio.SwarmApprovalInbox();
  const token = randomBytes(32).toString("base64url");
  const store = await studio.StudioDevStore.open({ location: join(dir, "studio.sqlite") });
  const people = {
    ada: ["swarm:operator", "swarm:approver"],
    olly: ["swarm:observer"],
    w1: ["swarm:worker"],
  };
  const server = await studio.startStudioServer({
    token,
    devStore: store,
    project: { name: "gate", root: dir, source: "manifest", secretValues: [], entries: [] },
    identity: { mode: "serve", deployment: null, authHandlers: false },
    swarmInbox: inbox,
    swarmAccess: {
      owner: { tenantId: "acme" },
      principalOf: ({ user }) =>
        user === undefined
          ? undefined
          : {
              id: user.identity,
              kind: user.identity === "w1" ? "worker" : "user",
              tenantId: "acme",
              roles: people[user.identity] ?? [],
            },
    },
  });
  try {
    const decide = (person, id) => async () => {
      const { value } = authUser.encodeServeAuthUser({ identity: person, permissions: [] });
      const { headers } = protocol.withStudioToken(token, {
        headers: { "x-omega-actor": `user:${person}`, [authUser.SERVE_AUTH_USER_HEADER]: value },
      });
      const path = `/studio/v1/approvals/${encodeURIComponent(`swarm-approval:${id}`)}/decide`;
      return post(
        client,
        server.url,
        path,
        { decision: "approve" },
        Object.fromEntries(new Headers(headers)),
      );
    };
    for (const id of ["a", "b"])
      inbox.request({ id, swarmId: "alpha", workerId: "w1", tool: "shell" });
    await matrix.refuses(control, "a decision over HTTP by a worker, an observer or a stranger", {
      codes: ["principal_kind_not_allowed", "missing_grant"],
      twin: decide("ada", "a"),
      attempts: [decide("w1", "b"), decide("olly", "b"), decide("mallory", "b")],
    });
    if (inbox.get("b").status !== "pending")
      throw new Error("A refused decision changed an approval.");
  } finally {
    await server.close();
    store.close();
  }
};

async function runNegativePhase({ dir, connections, postgres }) {
  const packages = await loadPackages();
  const { relay, state } = packages;
  const databasePath = join(dir, "refusals.sqlite");
  const hubKey = newHubKey();
  const spend = { orgCap: 5_000, used: [], cards: [] };
  const usageOf = (usage) =>
    async function* () {
      await sleep(5);
      yield { kind: "model.stream.completed", response: { content: "hello", usage } };
    };
  const main = fakeProvider("fake:model", usageOf(USAGE));
  const greedy = fakeProvider(
    "fake:greedy",
    usageOf({ inputTokens: 1_000_000, outputTokens: 1_000_000, totalTokens: 2_000_000 }),
  );
  const ledgers = [];
  const config = (name) => {
    const database = new state.SwarmDatabase(databasePath);
    ledgers.push(database);
    return {
      name,
      databasePath,
      hubKey,
      postgres,
      secretSource: { get: (key) => `value-of-${key}` },
      tripwires: { defaultThresholds: { repeatedDenials: 3 } },
      model: {
        routes: { main: routeOf(main), overrun: routeOf(greedy) },
        ledger: relay.createSqliteSwarmSpendLedger(database),
        providerSecrets: () => [],
        capsOf: ({ swarmId }) =>
          swarmId === "overrun" ? { swarm: 100_000 } : { org: spend.orgCap },
        onSpend: ({ kind, swarmId, balances }) => {
          if (kind !== "refused" && swarmId !== "overrun")
            spend.used.push(balances.org.committedMicroUsd + balances.org.reservedMicroUsd);
        },
        onOverrun: (overrun) => void spend.cards.push(overrun),
      },
    };
  };
  const matrix = createRefusalMatrix();
  const client = createHttpClient(connections);
  const hubs = [];
  try {
    for (const name of ["refusals-a", "refusals-b"]) hubs.push(await openReplica(config(name)));
    for (const swarmId of ["alpha", "gamma"]) hubs[0].hub.createSwarm(swarmId, SWARM_TOKEN);
    const setup = {
      ...packages,
      matrix,
      client,
      hubs,
      spend,
      dir,
      hubKey,
      tenant: { databasePath, postgres },
    };
    await identityCases(setup);
    await channelCases(setup);
    await stopCases(setup);
    await spendCases(setup);
    await secretCases(setup);
    await expiryCases(setup);
    await approvalCases(setup);
    await routeCases(setup);
  } finally {
    client.close();
    for (const hub of hubs) await hub.close();
    for (const database of ledgers) database.close();
  }
  const { cases } = matrix;
  const total = (field) => cases.reduce((sum, item) => sum + item[field], 0);
  return {
    attempts: total("attempts"),
    attemptsOverHttp: total("overHttp"),
    refused: total("refused"),
    spendCap: spend.report,
    cases,
  };
}

// ---- The run ----

const NOT_COVERED = Object.freeze([
  "Hubs and workers on separate machines: both hub processes and all workers share one machine, its clock and its loopback.",
  "A hosted sandbox provider: destroying a sandbox is a timer of --destroy-ms.",
  "The work queue on PostgreSQL: with --postgres-url only worker identities and stops are stored there.",
  "One spend ledger for hubs on separate machines: the ledger exists for a shared SQLite file only.",
  "A worker that posts a secret it was granted: only what the hub and the broker hand on is searched.",
  "A provider that ignores its output limit: the relay reports what was spent over the hold and refuses the next call, but that money is gone.",
  "What omega serve does by default: its worker security, role checks and approval inbox are options, and no command passes them yet.",
]);

function describeBuild() {
  const git = (...args) => {
    try {
      return execFileSync("git", args, { cwd: ROOT, encoding: "utf8" }).trim();
    } catch {
      return null;
    }
  };
  return {
    commit: git("rev-parse", "HEAD"),
    uncommittedPackageFiles:
      git("status", "--porcelain", "--", "packages")?.split("\n").filter(Boolean).length ?? null,
    builtAt: buildTimes(),
    sourcesNewerThanBuild: BUILT.flatMap(newerSources),
  };
}

const BUILT = Object.freeze(["core", "agent-server", "studio", "studio-protocol"]);
const builtAt = (name) =>
  statSync(join(ROOT, "packages", name, "dist/index.js"), { throwIfNoEntry: false })?.mtime ?? null;
const buildTimes = () => Object.fromEntries(BUILT.map((name) => [name, builtAt(name)]));

/** Sources that changed after their package was built: the gate would then test other code than the checkout holds. */
function newerSources(name) {
  const built = builtAt(name);
  const src = join(ROOT, "packages", name, "src");
  if (built === null) return [`${name}: not built`];
  return readdirSync(src, { recursive: true })
    .filter((file) => /(?<!\.test)\.ts$/u.test(file) && !/(?:^|\/)\._/u.test(file))
    .filter((file) => statSync(join(src, file)).mtime > built)
    .map((file) => `packages/${name}/src/${file}`)
    .slice(0, 20);
}

async function preparePostgres(url) {
  const { Client } = postgresDriver();
  const schema = `omega_gate_${process.pid}_${randomBytes(4).toString("hex")}`;
  const run = async (sql) => {
    const client = new Client({ connectionString: url });
    await client.connect();
    try {
      await client.query(sql);
    } finally {
      await client.end();
    }
  };
  await run(`CREATE SCHEMA ${schema}`);
  return { url, schema, drop: () => run(`DROP SCHEMA ${schema} CASCADE`) };
}

/** Runs all three parts. A part that throws leaves its measurements out, and the gate fails for it. */
export async function runSecurityGate(input = {}, log = () => undefined) {
  const options = { ...DEFAULTS, ...input };
  const { workers, connections, claimConcurrency, destroyMs, postgresUrl } = options;
  const report = {
    protocol: "omega-swarm-security-gate/v1",
    startedAt: new Date().toISOString(),
    gates: SECURITY_GATES,
    environment: {
      platform: platform(),
      node: process.version,
      cpus: cpus().length,
      loadAverage: loadavg().map((value) => Math.round(value * 10) / 10),
      topology: "2 hub processes and all workers on one machine",
      identityAndStopStore: {
        refusals: postgresUrl === undefined ? "one SQLite file" : "PostgreSQL",
        canary: "one SQLite file",
        emergencyStop: postgresUrl === undefined ? "one SQLite file" : "PostgreSQL",
      },
    },
    build: describeBuild(),
    options: { workers, connections, claimConcurrency, destroyMs },
    notCovered: NOT_COVERED,
  };
  const dir = mkdtempSync(join(tmpdir(), "omega-security-gate-"));
  const schemas = [];
  const freshSchema = async () => {
    if (postgresUrl === undefined) return undefined;
    const schema = await preparePostgres(postgresUrl);
    schemas.push(schema);
    return { url: schema.url, schema: schema.schema };
  };
  try {
    log("refusals");
    report.negative = await runNegativePhase({ dir, connections, postgres: await freshSchema() });
    log("canary secrets");
    report.canary = await runCanaryPhase({ dir, workers, connections });
    log("emergency stop");
    const postgres = await freshSchema();
    Object.assign(
      report,
      await runStopPhase({ dir, workers, connections, claimConcurrency, destroyMs, postgres }),
    );
  } catch (error) {
    report.error =
      postgresUrl === undefined ? inspect(error) : inspect(error).replaceAll(postgresUrl, "<url>");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    for (const { schema, drop } of schemas)
      await drop().catch((error) => {
        report.error ??= `The schema ${schema} was not dropped: ${error.message}`;
      });
  }
  report.build.changedDuringRun =
    JSON.stringify(buildTimes()) !== JSON.stringify(report.build.builtAt);
  report.finishedAt = new Date().toISOString();
  return { ...report, ...evaluateSecurityGate(report) };
}

const NUMBER_FLAGS = Object.freeze({
  "--workers": ["workers", 1],
  "--connections": ["connections", 1],
  "--claim-concurrency": ["claimConcurrency", 1],
  "--destroy-ms": ["destroyMs", 0],
});

export function parseSecurityGateArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 2) {
    const [flag, value] = [argv[index], argv[index + 1]];
    if (value === undefined || value.startsWith("--")) throw new Error(`${flag} needs a value.`);
    if (flag === "--out") options.out = value;
    else if (flag === "--postgres-url") options.postgresUrl = value;
    else if (Object.hasOwn(NUMBER_FLAGS, flag)) {
      const [name, least] = NUMBER_FLAGS[flag];
      const number = Number(value);
      if (!Number.isSafeInteger(number) || number < least)
        throw new Error(`${flag} must be a whole number of at least ${least}.`);
      options[name] = number;
    } else throw new Error(`Unknown option ${flag}.`);
  }
  if (options.out === undefined) throw new Error("--out needs the path of the report.");
  return options;
}

async function writeReport(path, report) {
  await mkdir(dirname(path), { recursive: true });
  const partial = `${path}.${process.pid}.tmp`;
  await writeFile(partial, `${JSON.stringify(report, null, 2)}\n`);
  await rename(partial, path);
}

export async function main(argv, log = (line) => console.error(line)) {
  const { out, ...options } = parseSecurityGateArgs(argv);
  const path = resolve(out);
  // A run that is killed must not leave an earlier pass in place.
  await writeReport(path, {
    passed: false,
    failed: ["finished"],
    startedAt: new Date().toISOString(),
  });
  const report = await runSecurityGate(options, (part) => log(`security gate: ${part}`));
  await writeReport(path, report);
  log(
    `security gate: ${report.passed ? "passed" : `FAILED (${report.failed.join(", ")})`}, ${path}`,
  );
  if (report.error !== undefined) log(report.error);
  return report.passed ? 0 : 1;
}

if (process.argv[2] === REPLICA_FLAG) await runReplicaProcess();
else if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === SELF)
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(error.message);
      process.exitCode = 2;
    },
  );
