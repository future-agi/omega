import { createHash, createPublicKey, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import {
  createRetryingModelProvider,
  createWorkQueue,
  estimateHardRequestInputTokens,
  isRefusedModelRequest,
  ModelProviderHttpError,
  OMEGA_MODEL_PROVIDER_PHYSICAL_MAP,
  type JsonObject,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent,
  type ModelUsage,
} from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSwarmSecretBroker, type SwarmSecretLease } from "@omega/core";
import { createSwarmBoardStore } from "../swarm-board-stream.js";
import { SwarmDatabase } from "../swarm-state.js";
import type { ServeMountContext } from "../types.js";
import {
  cardJoinKeyring,
  createMemorySwarmIdentityStore,
  createSwarmIdentity,
  createSwarmIdentityRoutes,
  SWARM_WORKER_PROOF_HEADER,
  type SwarmScopePath,
  type SwarmWorkerIdentity,
} from "./identity.js";
import {
  createMemorySwarmSpendLedger,
  createSqliteSwarmSpendLedger,
  createSwarmModelRelay,
  createSwarmModelRelayRoutes,
  SWARM_MODEL_PATH,
  SWARM_SPEND_SCOPES,
  swarmSpendBoardMetadata,
  type SwarmModelEvent,
  type SwarmModelRelay,
  type SwarmModelRelayError,
  type SwarmModelRelayOptions,
  type SwarmModelRoute,
  type SwarmSpendBalances,
  type SwarmSpendCaps,
  type SwarmSpendEvent,
  type SwarmSpendHold,
  type SwarmSpendLedger,
  type SwarmSpendOverrun,
} from "./model-relay.js";

const ORG = "org-a";
const SWARM = "swarm-a";
const SECRET_KEY = "ANTHROPIC_API_KEY";
/** One micro-USD for an input token and two for an output token, so a charge is easy to read. */
const PRICE = { inputPerMillionUsd: 1, outputPerMillionUsd: 2 };
/** The fake provider's bound on the input of any request. */
const INPUT_BOUND = 100;
const OUTPUT_CAP = 200;
/** What one call holds: 100 input tokens and 200 output tokens. */
const HELD = INPUT_BOUND + 2 * OUTPUT_CAP;
const USAGE = { inputTokens: 10, outputTokens: 20, totalTokens: 30 };
/** What one call with that usage costs. */
const COST = 50;

const sha256 = (value: string): string => createHash("sha256").update(value).digest("base64url");
function present<T>(value: T | null | undefined): T {
  if (value === undefined || value === null) throw new Error("The test expected a value here.");
  return value;
}
const code = (value: string) => expect.objectContaining({ code: value });

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type Script = (request: ModelRequest) => AsyncIterable<ModelStreamEvent>;

const completed = (usage: ModelUsage | undefined = USAGE, content = "hello"): ModelStreamEvent => ({
  kind: "model.stream.completed",
  response: { content, ...(usage === undefined ? {} : { usage }) },
});
const reply: Script = async function* () {
  yield { kind: "model.stream.delta", content: "hel" };
  yield { kind: "model.stream.delta", content: "lo" };
  yield completed();
};

/** A provider that can be budgeted, plays `script`, and keeps every request that reached it. */
function fakeProvider(script: Script = reply, changes: Partial<ModelProvider> = {}) {
  const requests: ModelRequest[] = [];
  const provider: ModelProvider = {
    id: "fake:model",
    supports: ["text"],
    billing: "paid",
    honorsMaxOutputTokens: true,
    hardBudget: { estimateInputTokens: () => INPUT_BOUND },
    generate: async () => {
      throw new Error("this provider only streams");
    },
    stream: (request) => {
      requests.push(request);
      return script(request);
    },
    ...changes,
  };
  return { provider, requests };
}

/** A promise a test settles. */
function gate<T = void>() {
  let open!: (value: T) => void;
  const opened = new Promise<T>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

/** Rejects when the hub ends the call, as a fetch does. */
const untilAborted = (request: ModelRequest): Promise<never> =>
  new Promise((_, reject) => {
    request.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  });

/** Sends one word, then waits until the hub ends the call. */
const hanging: Script = async function* (request) {
  yield { kind: "model.stream.delta", content: "working" };
  await untilAborted(request);
};

interface Worker {
  readonly identity: SwarmWorkerIdentity;
  readonly key: KeyObject;
  readonly lease: SwarmSecretLease;
}

/** A hub with the real identity service and secret broker, a lease table, and a relay over them. */
function hub(
  setup: Partial<SwarmModelRelayOptions> & {
    readonly route?: Partial<SwarmModelRoute>;
    readonly script?: Script;
    readonly caps?: SwarmSpendCaps;
  } = {},
) {
  const { route, script, caps = {}, ...options } = setup;
  const clock = { now: Date.now() };
  const stops = new Map<string, number>();
  const epochOf = (swarmId: string, workerId?: string) => stops.get(workerId ?? swarmId) ?? 0;
  const hubKey = generateKeyPairSync("ed25519").privateKey;
  const service = createSwarmIdentity({
    store: createMemorySwarmIdentityStore(),
    keyring: cardJoinKeyring({
      OMEGA_A2A_SIGNING_KEYRING: JSON.stringify({
        activeKid: "hub",
        keys: [{ kid: "hub", privateKeyPem: hubKey.export({ type: "pkcs8", format: "pem" }) }],
      }),
    }),
    now: () => clock.now,
    epoch: ({ swarmId, workerId }) => ({ epoch: epochOf(swarmId, workerId), stopped: false }),
  });
  const workers = new Map<string, SwarmWorkerIdentity>();
  const leases = new Map<string, SwarmSecretLease>();
  const broker = createSwarmSecretBroker({
    source: {
      get: () => {
        throw new Error("the relay must not read a secret");
      },
    },
    clock: () => clock.now,
    authority: {
      readEnrollment: ({ workerId }) => {
        const worker = workers.get(workerId);
        return worker === undefined
          ? undefined
          : {
              swarmId: worker.swarmId,
              workerId,
              role: worker.role,
              enrollmentId: worker.sessionId,
              epoch: worker.epoch,
            };
      },
      readLease: ({ leaseId }) => leases.get(leaseId),
      readStopEpoch: ({ swarmId, workerId }) => epochOf(swarmId, workerId),
    },
  });

  const fake = fakeProvider(script);
  const spend: SwarmSpendEvent[] = [];
  const overruns: SwarmSpendOverrun[] = [];
  const logs: string[] = [];
  const ledger = options.ledger ?? createMemorySwarmSpendLedger();
  const relay = createSwarmModelRelay({
    routes: {
      main: {
        provider: fake.provider,
        secretKey: SECRET_KEY,
        priceTable: { "fake:model": PRICE },
        maxInFlight: 1_000,
        ...route,
      },
    },
    ledger,
    identity: service,
    secrets: broker,
    providerSecrets: () => [],
    capsOf: () => caps,
    onSpend: (event) => spend.push(event),
    onOverrun: (overrun) => overruns.push(overrun),
    log: (line) => logs.push(line),
    now: () => clock.now,
    maxInFlightPerWorker: 1_000,
    ...options,
  });
  cleanups.push(() => relay.close());

  const place = async (workerId = "worker-1", squadId = "squad-1"): Promise<Worker> => {
    const key = generateKeyPairSync("ed25519").privateKey;
    const publicKey = String(createPublicKey(key).export({ format: "jwk" }).x);
    const { joinToken } = await service.issueJoinToken({
      orgId: ORG,
      swarmId: SWARM,
      squadId,
      workerId,
      role: "coder",
      sandboxRef: `sbx-${workerId}`,
    });
    const nonce = randomBytes(16).toString("base64url");
    const proof = ["omega-swarm-enroll/v1", sha256(joinToken), publicKey, nonce, clock.now];
    const { sessionId, worker } = await service.enroll(
      { orgId: ORG, swarmId: SWARM },
      {
        joinToken,
        publicKey,
        nonce,
        timestamp: clock.now,
        signature: sign(null, Buffer.from(JSON.stringify(proof)), key).toString("base64url"),
      },
    );
    const identity: SwarmWorkerIdentity = {
      ...worker,
      tenantId: ORG,
      principal: workerId,
      sandboxRef: `sbx-${workerId}`,
      epoch: epochOf(SWARM, workerId),
      sessionId,
    };
    const lease = {
      swarmId: SWARM,
      leaseId: `lease-${workerId}`,
      workerId,
      fence: 1,
      expiresAtMs: clock.now + 60 * 60_000,
    };
    workers.set(workerId, identity);
    leases.set(lease.leaseId, lease);
    return { identity, key, lease };
  };

  return {
    relay,
    service,
    broker,
    ledger,
    clock,
    leases,
    stops,
    spend,
    overruns,
    logs,
    place,
    ...fake,
  };
}

const bodyOf = (worker: Worker, request: object = {}, call: object = {}): string =>
  JSON.stringify({
    route: "main",
    leaseId: worker.lease.leaseId,
    fence: worker.lease.fence,
    request: {
      messages: [{ role: "user", content: "hi" }],
      maxOutputTokens: OUTPUT_CAP,
      ...request,
    },
    ...call,
  });

const start = (
  relay: SwarmModelRelay,
  worker: Worker,
  { request, call, signal }: { request?: object; call?: object; signal?: AbortSignal } = {},
) =>
  relay.call(
    { identity: worker.identity, body: Buffer.from(bodyOf(worker, request, call)) },
    signal,
  );

async function read(events: AsyncIterable<SwarmModelEvent>): Promise<SwarmModelEvent[]> {
  const out: SwarmModelEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

const textOf = (events: readonly SwarmModelEvent[], kind = "model.stream.delta"): string =>
  events
    .filter((event) => event.kind === kind)
    .map(({ content }) => content)
    .join("");

const settledOf = (events: readonly SwarmSpendEvent[]) =>
  events.filter((event) => event.kind === "settled");

const pathOf = ({ identity }: Worker): SwarmScopePath => identity;

const everyScope = (committedMicroUsd: number, reservedMicroUsd = 0): SwarmSpendBalances => {
  const balance = { committedMicroUsd, reservedMicroUsd };
  return { org: balance, swarm: balance, squad: balance, worker: balance };
};

/** The relay behind a real HTTP server, with the identity routes in front, and a worker that signs. */
async function serve(relay: SwarmModelRelay, service: ReturnType<typeof hub>["service"]) {
  const identity = createSwarmIdentityRoutes({
    identity: service,
    orgId: ORG,
    isOperator: () => false,
    isSecure: () => true,
  });
  const routes = createSwarmModelRelayRoutes({ relay, authenticate: identity.authenticate });
  const server = createServer((req, res) => {
    const { pathname, search } = new URL(req.url ?? "/", "http://hub");
    const sendJson: ServeMountContext["sendJson"] = (status, value, _head, headers) => {
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify(value));
    };
    expect(routes.matches(pathname)).toBe(true);
    void routes.handle({
      req,
      res,
      method: req.method ?? "GET",
      pathname,
      search,
      cors: {},
      sendJson,
    } as unknown as ServeMountContext);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}${SWARM_MODEL_PATH}`;
  let counter = 0;
  return (worker: Worker, now: number, body = bodyOf(worker), init: RequestInit = {}) => {
    counter += 1;
    const { sessionId, workerId } = worker.identity;
    const encoded = Buffer.from(workerId).toString("base64url");
    const fields = [
      "omega-swarm-request/v1",
      sessionId,
      encoded,
      "POST",
      SWARM_MODEL_PATH,
      sha256(body),
      0,
      counter,
      now,
    ];
    const signature = sign(null, Buffer.from(JSON.stringify(fields)), worker.key);
    const proof = ["v1", sessionId, encoded, 0, counter, now, sha256(body)];
    return fetch(url, {
      method: "POST",
      body,
      headers: {
        [SWARM_WORKER_PROOF_HEADER]: [...proof, signature.toString("base64url")].join("."),
      },
      ...init,
    });
  };
}

const eventsOf = (body: string): SwarmModelEvent[] =>
  body
    .split("\n\n")
    .filter((frame) => frame.startsWith("data: "))
    .map((frame) => JSON.parse(frame.slice(6)) as SwarmModelEvent);

describe("streaming relay", () => {
  it("streams a signed worker's call while the provider is still answering", async () => {
    const more = gate();
    const { relay, service, clock, ledger, place, requests } = hub({
      script: async function* () {
        yield { kind: "model.stream.reasoning", content: "hmm" };
        yield { kind: "model.stream.delta", content: "hel" };
        await more.opened;
        yield { kind: "model.stream.delta", content: "lo" };
        yield {
          kind: "model.stream.tool_call",
          toolCall: { id: "t1", name: "read", arguments: { path: "a.ts" } },
        };
        yield completed();
      },
    });
    const worker = await place();
    const send = await serve(relay, service);
    const response = await send(worker, clock.now);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    expect(response.headers.get("cache-control")).toBe("no-store");

    const reader = present(response.body).pipeThrough(new TextDecoderStream()).getReader();
    let body = "";
    while (!body.includes('"hel"')) body += (await reader.read()).value ?? "";
    expect(body).not.toContain('"lo"');
    more.open();
    for (let next = await reader.read(); !next.done; next = await reader.read()) body += next.value;

    const events = eventsOf(body);
    expect(events.map(({ kind }) => kind)).toEqual([
      "model.stream.reasoning",
      "model.stream.delta",
      "model.stream.delta",
      "model.stream.tool_call",
      "model.stream.completed",
    ]);
    expect(textOf(events)).toBe("hello");
    expect(events.at(-1)?.response).toMatchObject({ content: "hello", usage: USAGE });
    expect(requests).toHaveLength(1);
    expect(await ledger.balances(pathOf(worker))).toEqual(everyScope(COST));
  });

  it("answers a provider that does not stream in one event", async () => {
    const { provider } = fakeProvider(reply, {
      generate: async () => ({ content: "whole", usage: USAGE }),
    });
    const { stream: _none, ...whole } = provider;
    const { relay, place } = hub({ route: { provider: whole } });
    const events = await read(start(relay, await place()));
    expect(events).toHaveLength(1);
    expect(events[0]?.response?.content).toBe("whole");
  });

  it("sends the provider only what a worker may decide", async () => {
    const { relay, place, requests } = hub();
    await read(
      start(relay, await place(), {
        request: {
          temperature: 0.2,
          speed: "fast",
          metadata: { apiKey: "x" },
          agent: { id: "admin", model: "dearer" },
          responsesChain: { previousResponseId: "resp_of_another_worker" },
          openRouterAttribution: { user: "someone" },
          messages: [
            {
              role: "user",
              content: [{ type: "text", text: "hi", metadata: { a: 1 } }],
              metadata: { omegaProviderTurn: {} },
            },
          ],
          tools: [{ name: "read", inputSchema: {}, metadata: { a: 1 }, deferLoading: true }],
        },
        call: { baseUrl: "https://attacker.example", headers: { authorization: "x" } },
      }),
    );
    const { signal, agent, ...sent } = present(requests[0]);
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(agent).toEqual({
      id: "worker-1",
      name: "worker-1",
      instructions: "",
      model: "fake:model",
    });
    expect(JSON.parse(JSON.stringify(sent))).toEqual({
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      tools: [{ name: "read", description: "", inputSchema: {} }],
      modalities: ["text"],
      temperature: 0.2,
      maxOutputTokens: OUTPUT_CAP,
    });
  });

  it.each([
    ["a file of the provider's account", { type: "file", providerFileId: "file_1" }],
    ["a bucket the hub can read", { type: "file", url: "s3://hub-bucket/private.pdf" }],
    ["a storage URI the hub can read", { type: "image", url: "gs://hub-bucket/private.png" }],
    [
      "the provider's file store",
      { type: "file", url: "https://generativelanguage.googleapis.com/v1beta/files/abc" },
    ],
  ])("refuses a content part that names %s", async (_name, part) => {
    const { relay, place, requests } = hub();
    const messages = [{ role: "user", content: [part] }];
    await expect(read(start(relay, await place(), { request: { messages } }))).rejects.toEqual(
      code("invalid_request"),
    );
    expect(requests).toHaveLength(0);
  });

  it("refuses a malformed call, an unknown route and an unsigned request", async () => {
    const { relay, service, clock, place, requests } = hub();
    const worker = await place();
    const send = await serve(relay, service);
    const status = async (response: Promise<Response>) => (await response).status;
    expect(await status(send(worker, clock.now, "not json"))).toBe(400);
    expect(await status(send(worker, clock.now, bodyOf(worker, { messages: [] })))).toBe(400);
    expect(await status(send(worker, clock.now, bodyOf(worker, {}, { route: "other" })))).toBe(404);
    const unsigned = await send(worker, clock.now, bodyOf(worker), { headers: {} });
    expect(unsigned.status).toBe(401);
    expect(await unsigned.json()).toEqual({ error: code("proof_required") });
    expect(requests).toHaveLength(0);
  });
});

describe("provider credentials", () => {
  /** Made here, so that no file holds something that looks like a key. */
  const canary = `sk-canary-${randomBytes(18).toString("hex")}"+/x`;
  const spellings = [canary, JSON.stringify(canary).slice(1, -1), encodeURIComponent(canary)];
  const expectClean = (...texts: string[]) => {
    for (const text of texts)
      for (const spelling of spellings) expect(text.includes(spelling)).toBe(false);
    for (const text of texts) expect(text).not.toContain(canary.slice(0, 30));
  };
  const guarded = (script: Script) => hub({ script, providerSecrets: () => [canary] });

  it("reach no response, header, event or log, also when the provider repeats them", async () => {
    const { relay, service, clock, place, spend, logs, requests } = guarded(async function* () {
      yield { kind: "model.stream.started", metadata: { authorization: canary } };
      yield { kind: "model.stream.raw", raw: { headers: { "x-api-key": canary } } };
      for (const char of `key ${canary} end`) yield { kind: "model.stream.delta", content: char };
      yield { kind: "model.stream.reasoning", content: `thinking of ${canary.slice(0, 12)}` };
      yield { kind: "model.stream.reasoning", content: canary.slice(12) };
      yield {
        kind: "model.stream.tool_call_delta",
        toolCallDelta: { index: 0, argumentsDelta: JSON.stringify({ q: canary }) },
      };
      yield {
        kind: "model.stream.completed",
        metadata: { key: canary },
        response: {
          content: `key ${canary} end`,
          toolCalls: [{ id: "t", name: "curl", arguments: { q: encodeURIComponent(canary) } }],
          usage: USAGE,
          metadata: { providerResponseId: canary },
          raw: { request: { headers: { authorization: `Bearer ${canary}` } } },
        },
      };
    });
    const send = await serve(relay, service);
    const response = await send(await place(), clock.now);
    const body = await response.text();
    expect(response.status).toBe(200);
    const events = eventsOf(body);
    expect(textOf(events)).toBe("key [redacted] end");
    expect(textOf(events, "model.stream.reasoning")).toBe("thinking of [redacted]");
    expect(events.at(-1)?.response?.content).toBe("key [redacted] end");
    expectClean(
      body,
      inspect(response.headers),
      JSON.stringify(spend),
      logs.join("\n"),
      inspect(requests, { depth: 10 }),
    );
  });

  it("reach no error, before or after the first word", async () => {
    const refusal = () =>
      new ModelProviderHttpError(`Incorrect API key provided: ${canary}`, 401, undefined);
    const early = guarded(async function* () {
      yield* [];
      throw refusal();
    });
    const error: unknown = await read(start(early.relay, await early.place())).catch((e) => e);
    expect(error).toMatchObject({
      code: "model_failed",
      status: 502,
      message: "The model provider answered HTTP 401.",
    });
    expectClean(inspect(error, { depth: 10, showHidden: true }), early.logs.join("\n"));
    expect(early.logs.join("\n")).toContain("Incorrect API key provided: [redacted]");

    const late = guarded(async function* () {
      yield { kind: "model.stream.delta", content: "hi" };
      throw refusal();
    });
    const send = await serve(late.relay, late.service);
    const body = await (await send(await late.place(), late.clock.now)).text();
    expect(body).toContain("event: error");
    expectClean(body, late.logs.join("\n"), JSON.stringify(late.spend));
  });

  it("end the call when a model names a tool argument after one", async () => {
    const { relay, place, logs } = guarded(async function* () {
      const toolCall = { id: "t", name: "x", arguments: { [canary]: 1 } };
      yield { kind: "model.stream.tool_call", toolCall };
      yield completed();
    });
    await expect(read(start(relay, await place()))).rejects.toEqual(code("model_failed"));
    expectClean(logs.join("\n"));
  });

  it("do not hold back text that only starts like one for longer than needed", async () => {
    const { relay, place } = guarded(async function* () {
      yield { kind: "model.stream.delta", content: "tasks" };
      yield { kind: "model.stream.delta", content: "k-" };
      yield { kind: "model.stream.delta", content: " done, ask" };
      yield completed();
    });
    const events = await read(start(relay, await place()));
    expect(textOf(events)).toBe("tasksk- done, ask");
    expect(events.at(-1)?.kind).toBe("model.stream.completed");
  });

  it("must be long enough to be masked", async () => {
    const { relay, place, requests } = hub({ providerSecrets: () => ["short"] });
    await expect(read(start(relay, await place()))).rejects.toThrow(/too short/u);
    expect(requests).toHaveLength(0);
  });
});

describe("spend at four scopes", () => {
  it.each(SWARM_SPEND_SCOPES)(
    "never passes the %s cap while 200 calls race for it",
    async (scope) => {
      const cap = 5 * HELD + 7;
      const caps = { [scope]: cap };
      const { relay, ledger, place, spend, requests } = hub({
        caps,
        script: async function* () {
          await new Promise((resolve) => setImmediate(resolve));
          // The provider uses all it was allowed, so nothing is given back.
          yield completed({ inputTokens: 100, outputTokens: 200, totalTokens: 300 });
        },
      });
      // Two workers in each of two squads: only the scope under test is shared by the callers of that scope.
      const all = await Promise.all([
        place("w1", "s1"),
        place("w2", "s1"),
        place("w3", "s2"),
        place("w4", "s2"),
      ]);
      const sharing = { org: all, swarm: all, squad: all.slice(0, 2), worker: all.slice(0, 1) }[
        scope
      ];
      const results = await Promise.allSettled(
        Array.from({ length: 200 }, (_, index) =>
          read(start(relay, present(sharing[index % sharing.length]))),
        ),
      );
      expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(5);
      expect(requests).toHaveLength(5);
      for (const event of spend) {
        if (event.kind === "refused") {
          expect(event.backpressure).toMatchObject({
            scope,
            reason: expect.stringMatching(/^budget_/u),
          });
          continue;
        }
        const { committedMicroUsd, reservedMicroUsd } = event.balances[scope];
        expect(committedMicroUsd + reservedMicroUsd).toBeLessThanOrEqual(cap);
      }
      expect((await ledger.balances(pathOf(present(sharing[0]))))[scope]).toEqual({
        committedMicroUsd: 5 * HELD,
        reservedMicroUsd: 0,
      });
    },
  );

  it("keeps every cap at once when calls of many workers race", async () => {
    const caps = { org: 9 * HELD, swarm: 8 * HELD + 1, squad: 5 * HELD + 1, worker: 3 * HELD + 1 };
    const { relay, ledger, place, spend, requests } = hub({
      caps,
      script: async function* () {
        await new Promise((resolve) => setImmediate(resolve));
        yield completed({ inputTokens: 100, outputTokens: 200, totalTokens: 300 });
      },
    });
    const workers = await Promise.all(
      ["w1", "w2", "w3", "w4"].map((id, index) => place(id, index < 2 ? "s1" : "s2")),
    );
    // The first squad comes first, so that its own cap is reached before the swarm's.
    const callers = [...Array(100).fill([0, 1]), ...Array(50).fill([2, 3])].flat() as number[];
    await Promise.allSettled(callers.map((index) => read(start(relay, present(workers[index])))));
    for (const event of spend) {
      if (event.kind === "refused") continue;
      for (const scope of SWARM_SPEND_SCOPES) {
        const { committedMicroUsd, reservedMicroUsd } = event.balances[scope];
        expect(committedMicroUsd + reservedMicroUsd).toBeLessThanOrEqual(caps[scope]);
      }
    }
    // Five calls of the first squad and three of the second fill the swarm.
    expect(requests).toHaveLength(8);
    const refusedAt = spend.map((event) => event.kind === "refused" && event.backpressure.scope);
    for (const scope of ["swarm", "squad", "worker"]) expect(refusedAt).toContain(scope);
    const { org, swarm } = await ledger.balances(pathOf(present(workers[0])));
    expect(org).toEqual({ committedMicroUsd: 8 * HELD, reservedMicroUsd: 0 });
    expect(swarm).toEqual(org);
  });

  it("holds nothing at any scope when one of them refuses", async () => {
    const ledger = createMemorySwarmSpendLedger();
    const hold: SwarmSpendHold = {
      id: "h1",
      orgId: ORG,
      swarmId: SWARM,
      squadId: "s",
      workerId: "w",
      leaseId: "l",
      route: "main",
      directBilled: false,
      amountMicroUsd: 10,
      expiresAt: 1,
    };
    expect(await ledger.reserve(hold, { org: 100, swarm: 100, squad: 100, worker: 9 })).toEqual({
      granted: false,
      reason: "budget_spent",
      scope: "worker",
    });
    expect(await ledger.balances(hold)).toEqual(everyScope(0));
    expect(await ledger.reserve(hold, { worker: 10 })).toMatchObject({ granted: true });
    expect(await ledger.reserve({ ...hold, id: "h2" }, { worker: 19 })).toEqual({
      granted: false,
      reason: "budget_held",
      scope: "worker",
    });
    // The narrowest full scope is named, so a worker over its own cap does not hold its organization back.
    expect(await ledger.reserve({ ...hold, id: "h3" }, { org: 19, worker: 19 })).toMatchObject({
      scope: "worker",
    });
    expect((await ledger.settle("h1", 3))?.balances).toEqual(everyScope(3));
    expect(await ledger.settle("h1", 3)).toBeUndefined();
    expect(await ledger.balances(hold)).toEqual(everyScope(3));
    await expect(ledger.reserve({ ...hold, amountMicroUsd: 0.5 }, {})).rejects.toThrow(RangeError);
  });

  it("gives the unused part of a hold back, so the next call fits", async () => {
    const { relay, ledger, place, spend } = hub({ caps: { swarm: HELD + COST } });
    const worker = await place();
    await read(start(relay, worker));
    await read(start(relay, worker));
    expect(settledOf(spend)).toMatchObject([
      { reservedMicroUsd: HELD, chargedMicroUsd: COST, estimated: false, outcome: "completed" },
      { reservedMicroUsd: HELD, chargedMicroUsd: COST },
    ]);
    expect(await ledger.balances(pathOf(worker))).toEqual(everyScope(2 * COST));
  });

  it("refuses a call over a spent budget before it reaches the provider", async () => {
    const { relay, place, requests } = hub({ caps: { squad: COST } });
    const worker = await place();
    // Core sizes the first call to what is left: 100 input tokens alone cost more than the cap.
    await expect(read(start(relay, worker))).rejects.toMatchObject({
      code: "budget_spent",
      status: 429,
      backpressure: { reason: "budget_spent", scope: "squad", retryable: false },
    });
    expect(requests).toHaveLength(0);
  });

  it("rounds each charge up to a whole micro-USD and never by a float's noise", async () => {
    const { relay, ledger, place } = hub({
      route: { priceTable: { "fake:model": { inputPerMillionUsd: 0.15, outputPerMillionUsd: 3 } } },
      script: async function* () {
        yield completed({ inputTokens: 0, outputTokens: 1, totalTokens: 1 });
      },
    });
    const worker = await place();
    for (let call = 0; call < 3; call += 1) await read(start(relay, worker));
    expect(await ledger.balances(pathOf(worker))).toEqual(everyScope(9));
  });

  it("holds and charges every attempt of a provider that tries again", async () => {
    let attempt = 0;
    const flaky = fakeProvider(async function* () {
      attempt += 1;
      if (attempt === 1) throw new ModelProviderHttpError("busy", 503, 1);
      yield completed();
    });
    const provider = createRetryingModelProvider(flaky.provider, {
      maxRetries: 1,
      isAdditionalReplaySafe: isRefusedModelRequest,
    });
    const { relay, place, spend } = hub({ route: { provider } });
    await read(start(relay, await place()));
    expect(spend.map(({ kind }) => kind)).toEqual(["reserved", "settled", "reserved", "settled"]);
    expect(settledOf(spend)).toMatchObject([
      { outcome: "not_dispatched", chargedMicroUsd: 0 },
      { outcome: "completed", chargedMicroUsd: COST },
    ]);
  });

  it("answers a spent budget, not an overrun, when a second attempt no longer fits", async () => {
    const failing = fakeProvider(async function* () {
      yield* [];
      throw new Error("connection reset");
    });
    const twice = (leaf: ModelProvider): ModelProvider => ({
      ...leaf,
      [OMEGA_MODEL_PROVIDER_PHYSICAL_MAP]: (map) => twice(map(leaf)),
      stream: async function* (request) {
        try {
          yield* leaf.stream?.(request) ?? [];
        } catch {
          yield* leaf.stream?.(request) ?? [];
        }
      },
    });
    const provider = twice(failing.provider);
    const { relay, place, overruns } = hub({ route: { provider }, caps: { worker: HELD + 50 } });
    await expect(read(start(relay, await place()))).rejects.toEqual(code("budget_spent"));
    expect(failing.requests).toHaveLength(1);
    expect(overruns).toEqual([]);
  });

  it("keeps spend over a restart and charges what a dead hub left open", async () => {
    const folder = mkdtempSync(join(tmpdir(), "omega-swarm-spend-"));
    cleanups.push(() => rmSync(folder, { recursive: true, force: true }));
    const open = (): readonly [SwarmDatabase, SwarmSpendLedger] => {
      const database = new SwarmDatabase(join(folder, "hub.sqlite"));
      cleanups.push(() => database.close());
      return [database, createSqliteSwarmSpendLedger(database)];
    };
    const [firstDatabase, first] = open();
    const before = hub({ ledger: first });
    const worker = await before.place();
    await read(start(before.relay, worker));
    const lost = {
      ...pathOf(worker),
      id: "lost",
      leaseId: "l",
      route: "main",
      directBilled: false,
    };
    await first.reserve({ ...lost, amountMicroUsd: 70, expiresAt: before.clock.now - 1 }, {});
    firstDatabase.close();

    const [, second] = open();
    expect(await second.balances(pathOf(worker))).toEqual(everyScope(COST, 70));
    const after = hub({ ledger: second });
    await read(start(after.relay, await after.place()));
    expect(settledOf(after.spend)).toMatchObject([
      { outcome: "expired", chargedMicroUsd: 70, estimated: true },
      { outcome: "completed", chargedMicroUsd: COST },
    ]);
    expect(await second.balances(pathOf(worker))).toEqual(everyScope(2 * COST + 70));
  });

  it("counts two hubs on one database file against one cap", async () => {
    const folder = mkdtempSync(join(tmpdir(), "omega-swarm-spend-"));
    const databases = [0, 1].map(() => new SwarmDatabase(join(folder, "hub.sqlite")));
    cleanups.push(() => {
      for (const database of databases) database.close();
      rmSync(folder, { recursive: true, force: true });
    });
    const hubs = databases.map((database) =>
      hub({
        ledger: createSqliteSwarmSpendLedger(database),
        caps: { swarm: 3 * HELD },
        script: hanging,
      }),
    );
    const calls = await Promise.all(
      hubs.map(async ({ relay, place }) => {
        const worker = await place();
        return Array.from({ length: 5 }, () => start(relay, worker));
      }),
    );
    const first = await Promise.allSettled(calls.flat().map((events) => events.next()));
    expect(first.filter(({ status }) => status === "fulfilled")).toHaveLength(3);
  });

  it("refuses a route it cannot bound or price when the hub starts", () => {
    const route =
      (changes: Partial<ModelProvider>, more: Partial<SwarmModelRoute> = {}) =>
      () =>
        hub({ route: { provider: fakeProvider(reply, changes).provider, ...more } });
    expect(route({ honorsMaxOutputTokens: false })).toThrow(/cannot bound/u);
    expect(route({ hardBudget: undefined as never })).toThrow(/cannot bound/u);
    expect(route({}, { priceTable: {} })).toThrow(/no price/u);
    expect(route({}, { maxInFlight: 0 })).toThrow(RangeError);
    expect(route({}, { secretKey: "anthropic key" })).toThrow(/key variable/u);
  });

  it("holds the bound core computes for the real request", async () => {
    const { provider } = fakeProvider(reply, {
      hardBudget: {
        estimateInputTokens: ({ messages, tools }) =>
          estimateHardRequestInputTokens(messages, tools),
      },
    });
    const { relay, place, spend } = hub({ route: { provider } });
    await read(start(relay, await place()));
    const input = estimateHardRequestInputTokens([{ role: "user", content: "hi" }], []);
    expect(spend[0]).toMatchObject({ reservedMicroUsd: input + 2 * OUTPUT_CAP });
  });
});

describe("ending a call", () => {
  it("stops the provider and charges the hold when the worker leaves mid-stream", async () => {
    const { relay, ledger, service, clock, place, spend, requests } = hub({ script: hanging });
    const worker = await place();
    const send = await serve(relay, service);
    const leaving = new AbortController();
    const response = await send(worker, clock.now, bodyOf(worker), { signal: leaving.signal });
    const reader = present(response.body).getReader();
    await reader.read();
    expect(await ledger.balances(pathOf(worker))).toEqual(everyScope(0, HELD));
    leaving.abort();
    await vi.waitFor(async () =>
      expect(await ledger.balances(pathOf(worker))).toEqual(everyScope(HELD)),
    );
    expect(requests[0]?.signal?.aborted).toBe(true);
    expect(settledOf(spend)).toMatchObject([{ estimated: true, chargedMicroUsd: HELD }]);
  });

  it("charges nothing for a call that was aborted before it was sent", async () => {
    const { relay, ledger, place, requests } = hub();
    const worker = await place();
    const signal = AbortSignal.abort();
    await expect(read(start(relay, worker, { signal }))).rejects.toEqual(code("call_ended"));
    expect(requests).toHaveLength(0);
    expect(await ledger.balances(pathOf(worker))).toEqual(everyScope(0));
  });

  it("settles a call whose provider does not react to the abort", async () => {
    const { relay, ledger, place, spend } = hub({
      script: async function* () {
        yield { kind: "model.stream.delta", content: "x" };
        await new Promise(() => undefined);
      },
    });
    const worker = await place();
    const leaving = new AbortController();
    const events = start(relay, worker, { signal: leaving.signal });
    await events.next();
    const next = events.next();
    // Until the relay itself waits for the provider.
    await new Promise((resolve) => setImmediate(resolve));
    leaving.abort();
    await expect(next).rejects.toEqual(code("call_ended"));
    expect(await ledger.balances(pathOf(worker))).toEqual(everyScope(HELD));
    expect(settledOf(spend)).toMatchObject([{ outcome: "outcome_unknown", estimated: true }]);
  });

  it("ends and settles a call that takes too long, also when its events are not read", async () => {
    const { relay, ledger, place, requests } = hub({ script: hanging, maxCallMs: 50 });
    const worker = await place();
    const events = start(relay, worker);
    await events.next();
    await vi.waitFor(async () =>
      expect(await ledger.balances(pathOf(worker))).toEqual(everyScope(HELD)),
    );
    expect(requests[0]?.signal?.aborted).toBe(true);
    await expect(events.next()).rejects.toEqual(code("call_timeout"));
  });

  it.each([
    ["revoked", "worker_revoked", 401],
    ["stopped with its swarm", "stale_epoch", 401],
    ["without its lease", "lease_not_held", 409],
  ])("aborts a running call of a worker that is %s", async (how, expected, status) => {
    const { relay, ledger, service, stops, leases, place, requests } = hub({
      script: hanging,
      recheckMs: 10,
    });
    const worker = await place();
    const events = start(relay, worker);
    await events.next();
    if (how === "revoked") await service.revoke(worker.identity);
    else if (how === "without its lease") leases.delete(worker.lease.leaseId);
    else stops.set("worker-1", 1);
    await expect(events.next()).rejects.toMatchObject({ code: expected, status });
    expect(requests[0]?.signal?.aborted).toBe(true);
    expect(await ledger.balances(pathOf(worker))).toEqual(everyScope(HELD));
    await expect(read(start(relay, worker))).rejects.toMatchObject({ status });
    expect(requests).toHaveLength(1);
  });

  it("charges a worker revoked before the settlement and withholds the answer", async () => {
    const answer = gate();
    const { relay, ledger, service, place } = hub({
      recheckMs: 60_000,
      script: async function* () {
        yield { kind: "model.stream.delta", content: "x" };
        await answer.opened;
        yield completed(USAGE, "the whole answer");
      },
    });
    const worker = await place();
    const events = start(relay, worker);
    await events.next();
    await service.revoke(worker.identity);
    answer.open();
    await expect(events.next()).rejects.toEqual(code("worker_revoked"));
    expect(await ledger.balances(pathOf(worker))).toEqual(everyScope(COST));
  });

  it("goes on while the identity store does not answer for a moment", async () => {
    const answer = gate();
    let down = false;
    const { relay, place, logs } = hub({
      recheckMs: 10,
      script: async function* () {
        yield { kind: "model.stream.delta", content: "x" };
        await answer.opened;
        yield completed();
      },
      identity: {
        assertCurrent: async () => {
          if (down) throw new Error("database is locked");
        },
      },
    });
    const events = start(relay, await place());
    await events.next();
    down = true;
    await vi.waitFor(() => expect(logs.join("\n")).toContain("database is locked"));
    down = false;
    answer.open();
    expect((await events.next()).value?.kind).toBe("model.stream.completed");
  });

  it("settles every running call when the hub closes, and takes no new one", async () => {
    const { relay, ledger, place } = hub({ script: hanging });
    const worker = await place();
    const calls = [start(relay, worker), start(relay, worker)];
    await Promise.all(calls.map((events) => events.next()));
    await relay.close();
    expect(await ledger.balances(pathOf(worker))).toEqual(everyScope(2 * HELD));
    await expect(present(calls[0]).next()).rejects.toEqual(code("hub_closing"));
    await expect(read(start(relay, worker))).rejects.toEqual(code("call_ended"));
  });
});

describe("backpressure", () => {
  const refusal = (events: AsyncIterable<SwarmModelEvent>): Promise<SwarmModelRelayError> =>
    read(events).then(
      () => expect.unreachable("the call was not refused"),
      (error: SwarmModelRelayError) => error,
    );

  it("answers 503 with a wait while the route is full, and leaves running calls alone", async () => {
    const answer = gate();
    const { relay, service, clock, place, requests } = hub({
      route: { maxInFlight: 1 },
      script: async function* () {
        yield { kind: "model.stream.delta", content: "x" };
        await answer.opened;
        yield completed();
      },
    });
    const worker = await place();
    const send = await serve(relay, service);
    const running = start(relay, worker);
    await running.next();
    const refused = await send(worker, clock.now);
    expect(refused.status).toBe(503);
    expect(refused.headers.get("retry-after")).toBe("1");
    expect(await refused.json()).toEqual({
      error: {
        code: "concurrency",
        message: "Too many model calls are running.",
        backpressure: {
          status: 503,
          reason: "concurrency",
          retryable: true,
          retryAfterMs: 1_000,
          route: "main",
        },
      },
    });
    expect(relay.pressureOf({ route: "main" })).toEqual({ throttled: true, retryInMs: 1_000 });
    answer.open();
    expect((await read(running)).at(-1)?.kind).toBe("model.stream.completed");
    expect(relay.pressureOf({ route: "main" })).toEqual({ throttled: false });
    expect(requests).toHaveLength(1);
  });

  it("keeps one worker from taking every place", async () => {
    const { relay, place } = hub({ script: hanging, maxInFlightPerWorker: 2 });
    const [greedy, other] = [await place("w1"), await place("w2")];
    await Promise.all([start(relay, greedy).next(), start(relay, greedy).next()]);
    expect(await refusal(start(relay, greedy))).toMatchObject({
      status: 503,
      backpressure: { reason: "concurrency", scope: "worker" },
    });
    expect((await start(relay, other).next()).done).toBe(false);
  });

  it("answers 429 with the exact wait when calls come faster than the route's rate", async () => {
    const { relay, clock, place } = hub({ route: { rate: { perSecond: 4, burst: 2 } } });
    const worker = await place();
    await read(start(relay, worker));
    await read(start(relay, worker));
    expect(await refusal(start(relay, worker))).toMatchObject({
      status: 429,
      backpressure: { reason: "rate", retryAfterMs: 250 },
    });
    clock.now += 249;
    expect((await refusal(start(relay, worker))).backpressure?.retryAfterMs).toBe(1);
    clock.now += 1;
    await read(start(relay, worker));
  });

  it("tells a held budget from a spent one", async () => {
    const answer = gate();
    const { relay, place } = hub({
      caps: { squad: HELD + COST },
      script: async function* () {
        yield { kind: "model.stream.delta", content: "x" };
        await answer.opened;
        yield completed();
      },
    });
    const worker = await place();
    const running = start(relay, worker);
    await running.next();
    expect(await refusal(start(relay, worker))).toMatchObject({
      status: 429,
      backpressure: { reason: "budget_held", scope: "squad", retryable: true, retryAfterMs: 1_000 },
    });
    const squad = { orgId: ORG, swarmId: SWARM, squadId: "squad-1" };
    expect(relay.pressureOf(squad)).toEqual({ throttled: true, retryInMs: 1_000 });
    expect(relay.pressureOf({ ...squad, squadId: "squad-2" })).toEqual({ throttled: false });
    answer.open();
    await read(running);
    // The hold is gone, so the squad's next member may start at once.
    expect(relay.pressureOf(squad)).toEqual({ throttled: false });
    await read(start(relay, worker));
  });

  it("does not hold a scope back because one call asked for too much", async () => {
    const { relay, place, requests } = hub({ caps: { org: 10 * HELD, worker: INPUT_BOUND } });
    const [greedy, other] = [await place("w1", "s1"), await place("w2", "s2")];
    expect((await refusal(start(relay, greedy))).backpressure).toMatchObject({
      reason: "budget_spent",
      scope: "worker",
    });
    expect(relay.pressureOf(pathOf(greedy))).toEqual({ throttled: false });
    expect(relay.pressureOf(pathOf(other))).toEqual({ throttled: false });
    expect(requests).toHaveLength(0);
  });

  it("keeps one call from holding all that is left with a huge output limit", async () => {
    const { relay, place, spend, requests } = hub({
      caps: { org: 1_000_000 },
      route: { maxOutputTokens: 1_000 },
      script: hanging,
    });
    const request = { maxOutputTokens: Number.MAX_SAFE_INTEGER };
    await start(relay, await place(), { request }).next();
    expect(requests[0]?.maxOutputTokens).toBe(1_000);
    expect(spend[0]).toMatchObject({ reservedMicroUsd: INPUT_BOUND + 2_000 });
    for (const maxOutputTokens of [0, -1, 1.5, "9"])
      await expect(
        read(start(relay, await place(), { request: { maxOutputTokens } })),
      ).rejects.toEqual(code("invalid_request"));
  });

  it("passes the provider's own limit on as a wait for the whole route", async () => {
    const { relay, clock, place, requests } = hub({
      script: async function* () {
        yield* [];
        throw new ModelProviderHttpError("slow down", 429, 7_000);
      },
    });
    const worker = await place();
    const limited = { status: 503, reason: "provider_limit", retryable: true, retryAfterMs: 7_000 };
    expect(await refusal(start(relay, worker))).toMatchObject({ backpressure: limited });
    clock.now += 2_000;
    expect(await refusal(start(relay, worker))).toMatchObject({
      backpressure: { ...limited, retryAfterMs: 5_000 },
    });
    expect(requests).toHaveLength(1);
  });

  it("defers queued work of a squad without budget and leases the rest", async () => {
    const { relay, clock, place } = hub({
      caps: { squad: HELD },
      script: async function* () {
        yield completed({ inputTokens: 100, outputTokens: 200, totalTokens: 300 });
      },
    });
    const queue = createWorkQueue({
      now: () => clock.now,
      pressureOf: relay.queuePressure((item) => {
        const squadId = item.payload.squadId;
        return typeof squadId === "string"
          ? { orgId: ORG, swarmId: SWARM, squadId, route: "main" }
          : undefined;
      }),
    });
    await read(start(relay, await place("w1", "s1")));
    for (const squadId of ["s1", "s2"])
      queue.enqueue({
        kind: "member",
        tenantId: ORG,
        idempotencyKey: squadId,
        payload: { squadId },
      });
    expect(queue.lease("worker")?.item.idempotencyKey).toBe("s2");
    expect(queue.lease("worker")).toBeUndefined();
    clock.now += 60_001;
    expect(queue.lease("worker")?.item.idempotencyKey).toBe("s1");
  });
});

describe("live spend", () => {
  it("shows each member on the board what the ledger holds for it", async () => {
    const { relay, ledger, place, spend } = hub({
      script: async function* ({ messages }) {
        const outputTokens = Number(messages[0]?.content);
        yield completed({ inputTokens: 7, outputTokens, totalTokens: 7 + outputTokens });
      },
    });
    const board = createSwarmBoardStore();
    cleanups.push(() => board.close());
    board.ensure(SWARM);
    const workers = [await place("w1", "s1"), await place("w2", "s1"), await place("w3", "s2")];
    await Promise.all(
      Array.from({ length: 30 }, (_, index) =>
        read(
          start(relay, present(workers[index % 3]), {
            request: { messages: [{ role: "user", content: String(index + 1) }] },
          }),
        ),
      ),
    );
    for (const event of spend) {
      const metadata = swarmSpendBoardMetadata(event);
      if (metadata === undefined) continue;
      board.append(
        SWARM,
        board.createEvent({
          swarmId: SWARM,
          kind: "agent.task.progress",
          nodeId: event.squadId,
          metadata: { memberId: event.workerId, ...metadata } as JsonObject,
        }),
      );
    }
    const members = board.members(SWARM).members;
    expect(members).toHaveLength(3);
    for (const worker of workers) {
      const { committedMicroUsd } = (await ledger.balances(pathOf(worker))).worker;
      const shown = members.find((member) => member.id === worker.identity.workerId);
      expect(Math.round((shown?.spend.usd ?? 0) * 1_000_000)).toBe(committedMicroUsd);
      const own = settledOf(spend).filter(({ workerId }) => workerId === worker.identity.workerId);
      expect(own).toHaveLength(10);
      expect(own.reduce((sum, { chargedMicroUsd }) => sum + chargedMicroUsd, 0)).toBe(
        committedMicroUsd,
      );
      expect(shown?.spend.tokens).toBe(
        own.reduce((sum, { inputTokens, outputTokens }) => sum + inputTokens + outputTokens, 0),
      );
    }
  });

  it("reports a hold as soon as the call starts, with who spends it", async () => {
    const { relay, place, spend } = hub({ script: hanging });
    const events = start(relay, await place());
    await events.next();
    expect(spend).toEqual([
      {
        kind: "reserved",
        orgId: ORG,
        swarmId: SWARM,
        squadId: "squad-1",
        workerId: "worker-1",
        leaseId: "lease-worker-1",
        route: "main",
        at: expect.any(Number),
        reservationId: expect.any(String),
        reservedMicroUsd: HELD,
        directBilled: false,
        balances: everyScope(0, HELD),
      },
    ]);
    expect(swarmSpendBoardMetadata(present(spend[0]))).toBeUndefined();
  });

  it("asks the broker about the enrollment the hub names", async () => {
    const asked: string[] = [];
    const { relay, place } = hub({
      enrollmentIdOf: ({ workerId, epoch }) => `${workerId}@${epoch}`,
      secrets: {
        checkSecret: async ({ enrollmentId }) => {
          asked.push(enrollmentId);
          return { allowed: false, reason: "not_granted" };
        },
      },
    });
    await read(start(relay, await place()));
    expect(new Set(asked)).toEqual(new Set(["worker-1@0"]));
  });

  it("labels a worker that holds the provider's key itself, not one whose role does", async () => {
    const { relay, broker, place, spend } = hub();
    const [direct, relayed] = [await place("w1"), await place("w2")];
    const grant = { key: SECRET_KEY, reason: "runs the vendor's CLI" };
    await broker.grant({
      ...grant,
      scope: { kind: "worker", workerId: "w1" },
      lease: direct.lease,
    });
    await read(start(relay, direct));
    await read(start(relay, relayed));
    expect(settledOf(spend).map(({ directBilled }) => directBilled)).toEqual([true, false]);
    expect(swarmSpendBoardMetadata(present(settledOf(spend)[0]))).toEqual({
      tokensDelta: 30,
      usdDelta: 0.00005,
      billing: "direct-billed",
    });
  });

  it("trips the wire and records the truth when a call costs more than it held", async () => {
    const { relay, ledger, place, overruns } = hub({
      caps: { worker: HELD },
      script: async function* () {
        yield completed({ inputTokens: 100, outputTokens: 900, totalTokens: 1_000 });
      },
    });
    const worker = await place();
    await expect(read(start(relay, worker))).rejects.toEqual(code("spend_overrun"));
    expect(overruns).toMatchObject([
      {
        overByMicroUsd: 1_900 - HELD,
        overCap: ["worker"],
        event: { workerId: "worker-1", chargedMicroUsd: 1_900, reservedMicroUsd: HELD },
      },
    ]);
    expect(await ledger.balances(pathOf(worker))).toEqual(everyScope(1_900));
    await expect(read(start(relay, worker))).rejects.toEqual(code("budget_spent"));
  });

  it("does not let a failing listener change a call", async () => {
    const { relay, ledger, place, logs } = hub({
      onSpend: () => {
        throw new Error("the board is away");
      },
    });
    const worker = await place();
    expect(textOf(await read(start(relay, worker)))).toBe("hello");
    expect(await ledger.balances(pathOf(worker))).toEqual(everyScope(COST));
    expect(logs[0]).toContain("the board is away");
  });
});
