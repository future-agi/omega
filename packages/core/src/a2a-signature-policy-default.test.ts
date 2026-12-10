import { generateKeyPairSync, sign as cryptoSign, type KeyObject } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  A2AClientError,
  A2AHttpClient,
  createA2AAgentCardJwsSigningInput,
  verifyA2AAgentCardSignatures,
  verifyA2AAgentCardSignaturesWithTrustProviders,
  type A2AAgentCardSignaturePolicyInput,
  type A2AClientRequestOptions,
  type JsonObject
} from "./index.js";

/**
 * Lead ruling 125, the library enforces: a signature policy that gives a key or key set sends nothing until the Agent
 * Card has been fetched and its signature verified, for every client call; a client given only endpointUrl fetches the
 * endpoint's well-known card first; mode "inspect" stays an explicit opt-in that sends after a failed check, records it
 * on the result and emits a process warning; with no key or key set nothing changes.
 */

const rsa = () => generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = (key: KeyObject): string => key.export({ type: "spki", format: "pem" }).toString();
const publisher = rsa();
const attacker = rsa();
const KID = "pub-1";
const ORIGIN = "https://agent.example";
const ENDPOINT = `${ORIGIN}/a2a`;
const CARD_URL = `${ORIGIN}/.well-known/agent-card.json`;
const LEGACY_CARD_URL = `${ORIGIN}/.well-known/agent.json`;
const KEYS_URL = "https://keys.publisher.example/jwks.json";
const CARD: JsonObject = {
  name: "Travel desk", description: "Books trips", url: ENDPOINT, version: "1.0.0", protocolVersion: "0.3.0",
  capabilities: { streaming: true }, defaultInputModes: ["text"], defaultOutputModes: ["text"], skills: []
};

function signed(privateKey: KeyObject, header: JsonObject = {}, card: JsonObject = CARD): JsonObject {
  const input = createA2AAgentCardJwsSigningInput(card, { alg: "RS256", kid: KID, ...header });
  const signature = cryptoSign("RSA-SHA256", Buffer.from(input, "utf8"), privateKey).toString("base64url");
  return { ...card, signatures: [{ protected: input.split(".")[0]!, signature }] };
}
const GOOD = signed(publisher.privateKey);
const BAD = signed(attacker.privateKey);
/** A card that declares bearer security, so an enforcing auth policy refuses a call that carries no bearer credential. */
const BEARER_CARD: JsonObject = { ...CARD, securitySchemes: { bearer: { type: "http", scheme: "bearer" } }, security: [{ bearer: [] }] };
const JWKS = { keys: [{ ...(publisher.publicKey.export({ format: "jwk" }) as unknown as JsonObject), kid: KID, alg: "RS256" }] };

const REJECTED = "A2A Agent Card signature policy rejected card: ";
const MISMATCH = `${REJECTED}A2A Agent Card signature for kid ${KID} did not verify.`;
const UNSIGNED = `${REJECTED}A2A Agent Card signature is required, but the card does not include signatures.`;
/** The refusal of an endpoint-only client whose well-known card could not be fetched, up to the fetch's own reason. */
const endpointCardFetchFailed = (origin: string): string =>
  "A2A signaturePolicy gives a key or key set, so the Agent Card is checked before anything is sent; with no agentCardUrl or agentCard, " +
  `it was fetched from endpointUrl's well-known card URL, ${origin}/.well-known/agent-card.json (and ${origin}/.well-known/agent.json ` +
  "after a 404), and the fetch failed: ";

interface Peer {
  readonly fetch: typeof fetch;
  readonly requests: string[];
  /** The JSON-RPC methods the endpoint received: each is a call that was sent. */
  sent(): string[];
}

/** A stand-in agent: the card (or a 404) at the well-known URLs, the key set at KEYS_URL, and a JSON-RPC endpoint. */
function peer(card: JsonObject | undefined): Peer {
  const requests: string[] = [];
  const methods: string[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    requests.push(`${init?.method ?? "GET"} ${url}`);
    if (url === CARD_URL || url === LEGACY_CARD_URL) return card === undefined ? new Response("no card", { status: 404 }) : Response.json(card);
    if (url === KEYS_URL) return Response.json(JWKS);
    const rpc = JSON.parse(String(init?.body ?? "{}")) as { id?: unknown; method?: string };
    methods.push(rpc.method ?? "");
    const result = rpc.method === "GetExtendedAgentCard"
      ? CARD
      : rpc.method?.startsWith("tasks/pushNotificationConfig/")
        ? { taskId: "task-1", pushNotificationConfig: { id: "primary", url: "https://client.example/push" } }
        : rpc.method?.startsWith("tasks/")
          ? { kind: "task", id: "task-1", contextId: "ctx-1", status: { state: "working" } }
          : { kind: "message", role: "agent", messageId: "m-2", parts: [{ kind: "text", text: "booked" }] };
    const body = JSON.stringify({ jsonrpc: "2.0", id: rpc.id ?? 1, result });
    if (init?.headers !== undefined && new Headers(init.headers).get("accept") === "text/event-stream") {
      return new Response(`data: ${body}\n\n`, { headers: { "content-type": "text/event-stream" } });
    }
    return new Response(body, { headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { fetch: fetchImpl, requests, sent: () => methods };
}

/** Every client call that sends something to the agent. */
const CALLS: ReadonlyArray<[string, (client: A2AHttpClient, options?: A2AClientRequestOptions) => Promise<unknown>]> = [
  ["sendMessage", (client, options) => client.sendMessage({ content: "book a flight" }, options)],
  ["streamMessage", (client, options) => client.streamMessage({ content: "book a flight" }, options)],
  ["getTask", (client, options) => client.getTask({ taskId: "task-1" }, options)],
  ["cancelTask", (client, options) => client.cancelTask({ taskId: "task-1" }, options)],
  ["resubscribeTask", (client, options) => client.resubscribeTask({ taskId: "task-1" }, options)],
  ["setPushNotificationConfig", (client, options) => client.setPushNotificationConfig({ taskId: "task-1", pushNotificationConfig: { url: "https://client.example/push" } }, options)],
  ["getPushNotificationConfig", (client, options) => client.getPushNotificationConfig({ taskId: "task-1", pushNotificationConfigId: "primary" }, options)],
  ["listPushNotificationConfigs", (client, options) => client.listPushNotificationConfigs({ taskId: "task-1" }, options)],
  ["deletePushNotificationConfig", (client, options) => client.deletePushNotificationConfig({ taskId: "task-1", pushNotificationConfigId: "primary" }, options)],
  ["fetchExtendedAgentCard", (client, options) => client.fetchExtendedAgentCard({}, options)]
];

/** Each way to give a key or key set, with no mode. */
const KEYS: ReadonlyArray<[string, () => A2AAgentCardSignaturePolicyInput]> = [
  ["trustedKeys", () => ({ trustedKeys: { [KID]: pem(publisher.publicKey) } })],
  ["keyStore", () => ({ keyStore: [{ kid: KID, key: pem(publisher.publicKey), kind: "public_key" as const }] })],
  ["trustProviders", () => ({ trustProviders: [{ id: "publisher", jwks: JWKS }] })],
  ["allowSignatureJku with an allowed origin", () => ({ allowSignatureJku: true, allowedSignatureJkuOrigins: ["https://keys.publisher.example"] })]
];

async function refusal(run: Promise<unknown>): Promise<A2AClientError> {
  const error = await run.then(() => undefined, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(A2AClientError);
  return error as A2AClientError;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a signature policy with a key or key set and no mode enforces", () => {
  it.each(KEYS)("%s: every client call refuses a card that fails or has no signature, naming the kid and the reason, and sends nothing", async (_label, policy) => {
    const jku = _label.startsWith("allowSignatureJku");
    for (const [card, message] of [[jku ? signed(attacker.privateKey, { jku: KEYS_URL }) : BAD, MISMATCH], [CARD, UNSIGNED]] as const) {
      for (const [, call] of CALLS) {
        for (const where of ["client", "call"] as const) {
          const agent = peer(card);
          const client = new A2AHttpClient({ agentCardUrl: CARD_URL, fetch: agent.fetch, ...(where === "client" ? { signaturePolicy: policy() } : {}) });
          const error = await refusal(call(client, where === "call" ? { signaturePolicy: policy() } : undefined));
          expect(error.message).toBe(message);
          expect(error.details.signature).toMatchObject({ mode: "enforce", ok: false, required: true });
          expect(agent.sent()).toEqual([]);
        }
      }
    }
  });

  it.each(KEYS)("%s: a card that verifies is sent to, with the report on the result (mode enforce)", async (label, policy) => {
    const card = label.startsWith("allowSignatureJku") ? signed(publisher.privateKey, { jku: KEYS_URL }) : GOOD;
    const agent = peer(card);
    const client = new A2AHttpClient({ agentCardUrl: CARD_URL, fetch: agent.fetch, signaturePolicy: policy() });
    const result = await client.sendMessage({ content: "book a flight" });
    expect(result.agentCardSignature).toMatchObject({ mode: "enforce", ok: true, verifiedKid: KID });
    expect(agent.sent()).toEqual(["message/send"]);
  });

  it("the verify functions read the same default: with a key or key set, the report's mode is enforce and a signature is required", async () => {
    const options = { trustedKeys: { [KID]: pem(publisher.publicKey) } };
    expect(verifyA2AAgentCardSignatures(GOOD, options)).toMatchObject({ mode: "enforce", required: true, ok: true });
    expect(verifyA2AAgentCardSignatures(CARD, options)).toMatchObject({ mode: "enforce", required: true, ok: false, issues: [{ code: "signature_required" }] });
    const online = await verifyA2AAgentCardSignaturesWithTrustProviders(GOOD, { trustProviders: [{ id: "publisher", jwks: JWKS }] });
    expect(online).toMatchObject({ mode: "enforce", required: true, ok: true });
    // An explicit mode wins: inspect requires no signature unless requireSignature says so.
    expect(verifyA2AAgentCardSignatures(CARD, { ...options, mode: "inspect" })).toMatchObject({ mode: "inspect", required: false, ok: true });
  });
});

describe("a client given only endpointUrl, with a key or key set, fetches and checks the endpoint's well-known card before the first send", () => {
  const policy = { trustedKeys: { [KID]: pem(publisher.publicKey) } };

  it("a card that verifies: the card is fetched first, then the call is sent; later calls check the card again without fetching it", async () => {
    const agent = peer(GOOD);
    const client = new A2AHttpClient({ endpointUrl: ENDPOINT, fetch: agent.fetch, signaturePolicy: policy });
    const result = await client.sendMessage({ content: "book a flight" });
    expect(result.agentCardSignature).toMatchObject({ mode: "enforce", ok: true, verifiedKid: KID });
    await client.getTask({ taskId: "task-1" });
    expect(agent.requests).toEqual([`GET ${CARD_URL}`, `POST ${ENDPOINT}`, `POST ${ENDPOINT}`]);
    expect((await new A2AHttpClient({ endpointUrl: ENDPOINT, fetch: peer(GOOD).fetch, signaturePolicy: policy }).fetchAgentCard()).signature)
      .toMatchObject({ ok: true, verifiedKid: KID });
  });

  it("a card that fails, or none, is refused with the reason, before anything is sent", async () => {
    const forged = peer(BAD);
    expect((await refusal(new A2AHttpClient({ endpointUrl: ENDPOINT, fetch: forged.fetch, signaturePolicy: policy }).sendMessage({ content: "x" }))).message)
      .toBe(MISMATCH);
    expect(forged.requests).toEqual([`GET ${CARD_URL}`]);
    const none = peer(undefined);
    const queryToken = ["caller", "query", "token"].join("-");
    const tokenEndpoint = `${ENDPOINT}?token=${queryToken}`;
    const error = await refusal(new A2AHttpClient({ endpointUrl: tokenEndpoint, fetch: none.fetch }).sendMessage({ content: "x" }, { signaturePolicy: policy }));
    expect(error.message).toBe(`${endpointCardFetchFailed(ORIGIN)}A2A agent card fetch failed with HTTP 404.`);
    expect(error.details.status).toBe(404);
    expect(error.message).not.toContain(queryToken);
    expect(none.requests).toEqual([`GET ${CARD_URL}`, `GET ${LEGACY_CARD_URL}`]);
  });

  it("under mode inspect a failed fetch of that card is refused with the same text, which states no rule of enforce, before anything is sent", async () => {
    const none = peer(undefined);
    const inspect = { mode: "inspect" as const, ...policy };
    const error = await refusal(new A2AHttpClient({ endpointUrl: ENDPOINT, fetch: none.fetch, signaturePolicy: inspect }).sendMessage({ content: "x" }));
    expect(error.message).toBe(`${endpointCardFetchFailed(ORIGIN)}A2A agent card fetch failed with HTTP 404.`);
    expect(none.requests).toEqual([`GET ${CARD_URL}`, `GET ${LEGACY_CARD_URL}`]);
    expect(none.sent()).toEqual([]);
  });

  it("the refusal never carries endpointUrl's userinfo or query: a URL the fetch's own reason quotes has them redacted", async () => {
    const password = ["userinfo", "pass", "word"].join("-");
    const queryToken = ["caller", "query", "token"].join("-");
    // A stand-in fetch whose error quotes the URL it was given and the endpoint's address, as a wrapping fetch might.
    const quoted = `http://u:${password}@127.0.0.1:9/a2a?token=${queryToken}`;
    const quoting = (async (input: string | URL | Request) => {
      throw new TypeError(`cannot fetch ${String(input)} for ${quoted}`);
    }) as typeof fetch;
    const stated = await refusal(new A2AHttpClient({ endpointUrl: quoted, fetch: quoting, signaturePolicy: policy }).sendMessage({ content: "x" }));
    expect(stated.message).toBe(
      `${endpointCardFetchFailed("http://127.0.0.1:9")}cannot fetch http://<redacted>@127.0.0.1:9/.well-known/agent-card.json ` +
        "for http://<redacted>@127.0.0.1:9/a2a?<redacted>"
    );
    // Node's own fetch refuses such a URL before it sends, and its reason quotes the URL with the userinfo.
    const seen: string[] = [];
    const server = createServer((request, response) => {
      seen.push(`${request.method} ${request.url}`);
      response.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const port = (server.address() as AddressInfo).port;
      const endpointUrl = `http://u:${password}@127.0.0.1:${port}/a2a?token=${queryToken}`;
      const error = await refusal(new A2AHttpClient({ endpointUrl, signaturePolicy: policy }).sendMessage({ content: "x" }));
      expect(error.message.startsWith(endpointCardFetchFailed(`http://127.0.0.1:${port}`))).toBe(true);
      expect(error.message).not.toContain(password);
      expect(error.message).not.toContain(queryToken);
      expect(error.message).not.toContain("//u:");
      expect(seen).toEqual([]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("the redaction takes the userinfo to the last @ before the first /, ? or #, and redacts a scheme-relative //user:password@host URL too (the polish-2 check's LOW-1)", async () => {
    // A password with a raw "@" in it, as a caller's own fetch might quote the URL text it was given; WHATWG ends the userinfo at the last "@".
    const tail = ["ss", "tail"].join("-");
    const password = ["p", tail].join("@");
    const queryToken = ["caller", "query", "token"].join("-");
    const rows: Array<readonly [quoted: string, stated: string]> = [
      [`http://u:${password}@agent.example/a2a`, "http://<redacted>@agent.example/a2a"],
      [`//u:${password}@agent.example/a2a`, "//<redacted>@agent.example/a2a"],
      [`//u:${password}@agent.example/a2a?token=${queryToken}#frag`, "//<redacted>@agent.example/a2a?<redacted>#<redacted>"],
      [`"//u:${password}@agent.example/a2a"`, '"//<redacted>@agent.example/a2a"'],
      [`(HTTPS://u:${password}@[::1]:9/a2a)`, "(HTTPS://<redacted>@[::1]:9/a2a)"],
      // Controls: no userinfo, an address after the URL, and a path's own "//" are left as they are.
      ["http://agent.example, ops@agent.example", "http://agent.example, ops@agent.example"],
      ["http://agent.example/a2a//v1 for ops@agent.example", "http://agent.example/a2a//v1 for ops@agent.example"]
    ];
    for (const [quoted, stated] of rows) {
      const quoting = (async (input: string | URL | Request) => {
        throw new TypeError(`cannot fetch ${String(input)} for ${quoted}`);
      }) as typeof fetch;
      const error = await refusal(new A2AHttpClient({ endpointUrl: ENDPOINT, fetch: quoting, signaturePolicy: policy }).sendMessage({ content: "x" }));
      expect.soft(error.message).toBe(`${endpointCardFetchFailed(ORIGIN)}cannot fetch ${CARD_URL} for ${stated}`);
      expect.soft(error.message).not.toContain(tail);
      expect.soft(error.message).not.toContain(queryToken);
    }
  });
});

describe("mode inspect is an explicit opt-in: it sends after a failed check, records it on the result and warns", () => {
  const inspect = { mode: "inspect" as const, trustedKeys: { [KID]: pem(publisher.publicKey) } };
  const warning = (operation: string) =>
    `A2A ${operation} is sent although the Agent Card's signature check failed, because signaturePolicy mode is "inspect": ` +
    `A2A Agent Card signature for kid ${KID} did not verify. The report is on the result as agentCardSignature; ` +
    "under mode \"enforce\", the default with a key or key set, such a card is refused before anything is sent.";

  it("a card that fails: the call is sent, agentCardSignature records the failure, and one process warning names the call, the kid and the reason", async () => {
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    const agent = peer(BAD);
    const client = new A2AHttpClient({ agentCardUrl: CARD_URL, fetch: agent.fetch, signaturePolicy: inspect });
    const result = await client.sendMessage({ content: "book a flight" });
    expect(result.agentCardSignature).toMatchObject({ mode: "inspect", ok: false, issues: [{ code: "signature_mismatch", kid: KID }] });
    const extended = await client.fetchExtendedAgentCard();
    expect(extended.agentCardSignature).toMatchObject({ mode: "inspect", ok: false });
    expect(agent.sent()).toEqual(["message/send", "GetExtendedAgentCard"]);
    expect(warn.mock.calls).toEqual([
      [warning("message/send"), { code: "OMEGA_A2A_SIGNATURE_INSPECT_SENT" }],
      [warning("GetExtendedAgentCard"), { code: "OMEGA_A2A_SIGNATURE_INSPECT_SENT" }]
    ]);
  });

  it("a call the auth policy refuses after a failed check sends nothing and warns nothing; the same call, sent with its credential, warns once", async () => {
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    const bearer = peer(signed(attacker.privateKey, {}, BEARER_CARD));
    const client = new A2AHttpClient({ agentCardUrl: CARD_URL, fetch: bearer.fetch, authPolicy: "enforce", signaturePolicy: inspect });
    expect((await refusal(client.sendMessage({ content: "book a flight" }))).message)
      .toBe("A2A auth policy rejected message/send: A2A message/send credentials do not satisfy any Agent Card security requirement.");
    const plain = peer(BAD);
    const push = new A2AHttpClient({ agentCardUrl: CARD_URL, fetch: plain.fetch, signaturePolicy: inspect });
    const requireAuthentication = { authPolicy: { mode: "enforce" as const, requireAuthentication: true } };
    expect((await refusal(push.deletePushNotificationConfig({ taskId: "task-1", pushNotificationConfigId: "primary" }, requireAuthentication))).message)
      .toBe(
        "A2A auth policy rejected tasks/pushNotificationConfig/delete: A2A tasks/pushNotificationConfig/delete requires authentication, " +
          "but the Agent Card declares no non-anonymous security requirement."
      );
    expect(bearer.sent()).toEqual([]);
    expect(plain.sent()).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
    const authorization = ["Bearer", ["fx", "token"].join("-")].join(" ");
    await client.sendMessage({ content: "book a flight" }, { headers: { Authorization: authorization } });
    expect(bearer.sent()).toEqual(["message/send"]);
    expect(warn.mock.calls).toEqual([[warning("message/send"), { code: "OMEGA_A2A_SIGNATURE_INSPECT_SENT" }]]);
  });

  it("with only endpointUrl it checks the well-known card too; a card that verifies, or an unsigned one (not required under inspect), sends with no warning", async () => {
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    const forged = peer(BAD);
    expect((await new A2AHttpClient({ endpointUrl: ENDPOINT, fetch: forged.fetch, signaturePolicy: inspect }).sendMessage({ content: "x" })).agentCardSignature)
      .toMatchObject({ ok: false });
    expect(forged.requests).toEqual([`GET ${CARD_URL}`, `POST ${ENDPOINT}`]);
    expect(warn).toHaveBeenCalledTimes(1);
    for (const card of [GOOD, CARD]) {
      const agent = peer(card);
      expect((await new A2AHttpClient({ agentCardUrl: CARD_URL, fetch: agent.fetch, signaturePolicy: inspect }).sendMessage({ content: "x" })).agentCardSignature)
        .toMatchObject({ mode: "inspect", ok: true });
    }
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe("with no key or key set, nothing changes", () => {
  it("a client given only endpointUrl sends without fetching a card, under no policy, inspect or enforce, and warns about nothing", async () => {
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    // As the mode TSDoc says: with no key or key set such a client has no card to check, so even enforce sends unchecked.
    const enforce = [{ mode: "enforce" as const }, { mode: "enforce" as const, requireSignature: true }];
    for (const signaturePolicy of [undefined, "inspect", "enforce", ...enforce, { mode: "inspect" as const }, { trustedKeys: {} }, { keyStore: [] }] as const) {
      const agent = peer(BAD);
      const result = await new A2AHttpClient({ endpointUrl: ENDPOINT, fetch: agent.fetch, ...(signaturePolicy !== undefined ? { signaturePolicy } : {}) })
        .sendMessage({ content: "x" });
      expect(agent.requests).toEqual([`POST ${ENDPOINT}`]);
      expect(result.agentCardSignature).toBeUndefined();
    }
    await expect(new A2AHttpClient({ endpointUrl: ENDPOINT, fetch: peer(GOOD).fetch }).fetchAgentCard())
      .rejects.toThrow("A2A agentCardUrl or agentCard is required before discovery.");
    expect(warn).not.toHaveBeenCalled();
  });

  it("with a card: no policy checks nothing, an options object without a key is inspect, and a failed inspect check sends with no warning", async () => {
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    const unchecked = peer(BAD);
    expect((await new A2AHttpClient({ agentCardUrl: CARD_URL, fetch: unchecked.fetch }).sendMessage({ content: "x" })).agentCardSignature).toBeUndefined();
    expect(unchecked.sent()).toEqual(["message/send"]);
    for (const signaturePolicy of [{}, { mode: "inspect" as const }, "inspect" as const]) {
      const agent = peer(GOOD);
      const result = await new A2AHttpClient({ agentCardUrl: CARD_URL, fetch: agent.fetch, signaturePolicy }).sendMessage({ content: "x" });
      expect(result.agentCardSignature).toMatchObject({ mode: "inspect", ok: false, issues: [{ code: "key_missing", kid: KID }] });
      expect(agent.sent()).toEqual(["message/send"]);
    }
    expect(verifyA2AAgentCardSignatures(CARD, {})).toMatchObject({ mode: "inspect", required: false, ok: true });
    expect(warn).not.toHaveBeenCalled();
  });

  it("mode off with a key checks nothing and fetches no card for an endpoint-only client", async () => {
    const agent = peer(BAD);
    await new A2AHttpClient({ endpointUrl: ENDPOINT, fetch: agent.fetch, signaturePolicy: { mode: "off", trustedKeys: { [KID]: pem(publisher.publicKey) } } })
      .sendMessage({ content: "x" });
    expect(agent.requests).toEqual([`POST ${ENDPOINT}`]);
  });
});

describe("configuration messages name a key's type as its specification writes it (R1-core-a2a-c verify LOW-4)", () => {
  it("a DSA public key, with the right article", () => {
    const dsa = generateKeyPairSync("dsa", { modulusLength: 2048, divisorLength: 256 });
    expect(() => verifyA2AAgentCardSignatures(GOOD, { trustedKeys: { "k-dsa": pem(dsa.publicKey) } }))
      .toThrow("Trusted Agent Card signature key k-dsa is a DSA public key, which verifies no algorithm Omega supports (RS256 and PS256 need an RSA key, ES256 a P-256 key); it verifies nothing.");
  });
});
