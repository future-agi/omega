// A worker's side of joining a swarm. The worker makes its key in memory, spends the hub's one-use join token to enroll
// the public half, and signs every request after that. Neither the private key nor the join token is written anywhere.

import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  type KeyObject,
} from "node:crypto";
import type { JsonObject } from "@omega/core";
import { OmegaServerHttpError, swarmHubTarget } from "../omega-server-client.js";
import { fetchOmegaServerOrExplain } from "../omega-server-unreachable.js";
import { ownField } from "../own-fields.js";
import { localOnlyFetch } from "../same-host-fetch.js";

export const SWARM_WORKER_PROOF_HEADER = "x-omega-worker-proof";
const COMMAND = "omega worker --swarm";
/** The hub keeps this many counters for one worker. */
const MAX_LANES = 1_024;

/** Whether `token` is a one-use join token, not the token all workers of a swarm share. */
export function isSwarmJoinToken(token: string): boolean {
  return token.startsWith("omega-join.v1.");
}

const sha256 = (value: string | Uint8Array): string =>
  createHash("sha256").update(value).digest("base64url");
const signed = (fields: readonly (string | number)[], privateKey: KeyObject): string =>
  sign(null, Buffer.from(JSON.stringify(fields), "utf8"), privateKey).toString("base64url");

export interface SwarmEnrollmentRequest {
  readonly joinToken: string;
  readonly publicKey: string;
  readonly nonce: string;
  readonly timestamp: number;
  readonly signature: string;
}

/** Proves that the caller holds `privateKey`, for this one join token. */
export function signSwarmEnrollment(
  joinToken: string,
  privateKey: KeyObject,
  timestamp: number,
  nonce: string = randomBytes(16).toString("base64url"),
): SwarmEnrollmentRequest {
  const publicKey = String(createPublicKey(privateKey).export({ format: "jwk" }).x);
  const signature = signed(
    ["omega-swarm-enroll/v1", sha256(joinToken), publicKey, nonce, timestamp],
    privateKey,
  );
  return { joinToken, publicKey, nonce, timestamp, signature };
}

export interface SwarmRequestToSign {
  readonly sessionId: string;
  readonly workerId: string;
  readonly method: string;
  /** The hub's path with its query string, without the path a proxy serves the hub under. */
  readonly target: string;
  readonly body: string | Uint8Array;
  readonly lane: number;
  readonly counter: number;
  readonly timestamp: number;
}

/** The value of the {@link SWARM_WORKER_PROOF_HEADER} header for one request. */
export function signSwarmRequest(request: SwarmRequestToSign, privateKey: KeyObject): string {
  const { sessionId, method, target, lane, counter, timestamp } = request;
  const worker = Buffer.from(request.workerId, "utf8").toString("base64url");
  const digest = sha256(request.body);
  const signature = signed(
    ["omega-swarm-request/v1", sessionId, worker, method, target, digest, lane, counter, timestamp],
    privateKey,
  );
  return ["v1", sessionId, worker, lane, counter, timestamp, digest, signature].join(".");
}

export interface SwarmHubOptions {
  /** The hub's URL; it may end in `/swarm/v1/swarms/<id>`. Plain http is accepted only on loopback. */
  readonly hubUrl: string;
  readonly swarmId?: string;
  readonly fetchImpl?: typeof fetch;
}

async function post(
  hub: { readonly serverUrl: string; readonly swarmId: string },
  action: string,
  body: object,
  fetchImpl: typeof fetch,
  headers: Readonly<Record<string, string>> = {},
): Promise<JsonObject> {
  const pathname = `/swarm/v1/swarms/${encodeURIComponent(hub.swarmId)}/workers/${action}`;
  const response = await fetchOmegaServerOrExplain(fetchImpl, hub.serverUrl, pathname, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
    redirect: "error", // the body can hold a join token, which only this hub may see
  });
  const text = await response.text();
  if (!response.ok) throw new OmegaServerHttpError(pathname, response.status, text);
  try {
    return JSON.parse(text) as JsonObject;
  } catch {
    throw new Error(`Omega server ${pathname} did not return JSON.`);
  }
}

function field<T extends "string" | "number">(
  value: unknown,
  name: string,
  type: T,
): T extends "string" ? string : number {
  const found = ownField(value, name);
  if (typeof found !== type || found === "") throw new Error(`The swarm hub returned no ${name}.`);
  return found as T extends "string" ? string : number;
}

export interface SwarmPlacement {
  readonly workerId: string;
  readonly squadId: string;
  readonly role: string;
  readonly sandboxRef: string;
  readonly ttlMs?: number;
}

/** Asks the hub for the join token of a worker about to be placed. Needs the operator's credential, never a worker's. */
export async function requestSwarmJoinToken(
  options: SwarmHubOptions & { readonly operatorToken: string; readonly placement: SwarmPlacement },
): Promise<{ readonly joinToken: string; readonly expiresAt: number }> {
  const hub = swarmHubTarget("omega swarm", options.hubUrl, options.swarmId);
  const send = localOnlyFetch(options.fetchImpl ?? fetch, "A remote Omega server");
  const issued = await post(hub, "join-tokens", options.placement, send, {
    authorization: `Bearer ${options.operatorToken}`,
  });
  return {
    joinToken: field(issued, "joinToken", "string"),
    expiresAt: field(issued, "expiresAt", "number"),
  };
}

/** An enrolled worker. Its private key stays inside. */
export interface SwarmWorkerCredential {
  readonly serverUrl: string;
  readonly swarmId: string;
  readonly workerId: string;
  /** When the hub ends the session unless it is renewed, in ms since the epoch. */
  readonly expiresAt: number;
  /** A `fetch` that signs what it sends to the hub, for `createSwarmHubClient({ fetchImpl })`. */
  readonly fetch: typeof fetch;
  renew(): Promise<void>;
}

/** Spends the join token. It is good for one try that reaches the hub, so a lost answer needs a new token. */
export async function enrollSwarmWorker(
  options: SwarmHubOptions & { readonly joinToken: string; readonly now?: () => number },
): Promise<SwarmWorkerCredential> {
  const hub = swarmHubTarget(COMMAND, options.hubUrl, options.swarmId);
  const send = localOnlyFetch(options.fetchImpl ?? fetch, "A remote Omega server");
  const now = options.now ?? Date.now;
  const { privateKey } = generateKeyPairSync("ed25519");
  const enrolled = await post(
    hub,
    "enroll",
    signSwarmEnrollment(options.joinToken, privateKey, now()),
    send,
  );
  const sessionId = field(enrolled, "sessionId", "string");
  const workerId = field(ownField(enrolled, "worker"), "workerId", "string");
  let expiresAt = field(enrolled, "expiresAt", "number");
  // One request at a time in each lane: requests sent together can arrive in any order, and a lane's counter only grows.
  const counters: number[] = [];
  const free: number[] = [];

  const signedFetch: typeof fetch = async (input, init = {}) => {
    const url = String(input);
    if (input instanceof Request || !url.startsWith(`${hub.serverUrl}/`))
      throw new Error(`${COMMAND} signs only requests to its own hub.`);
    const body = init.body ?? "";
    if (typeof body !== "string" && !(body instanceof Uint8Array))
      throw new Error(`${COMMAND} signs only text or bytes.`);
    const { pathname, search } = new URL(url);
    const target = `${pathname.slice(new URL(hub.serverUrl).pathname.replace(/\/$/u, "").length)}${search}`;
    if (free.length === 0 && counters.length === MAX_LANES)
      throw new Error(`${COMMAND} has too many requests in flight.`);
    const lane = free.pop() ?? counters.push(0) - 1;
    try {
      const headers = new Headers(init.headers);
      headers.delete("authorization"); // the signature is the credential
      const method = (init.method ?? "GET").toUpperCase();
      const counter = ++counters[lane]!;
      const request = { sessionId, workerId, method, target, body, lane, counter };
      headers.set(
        SWARM_WORKER_PROOF_HEADER,
        signSwarmRequest({ ...request, timestamp: now() }, privateKey),
      );
      // A redirect would carry the proof to a path it does not cover.
      return await send(url, { ...init, method, headers, redirect: "error" });
    } finally {
      free.push(lane);
    }
  };

  return {
    ...hub,
    workerId,
    get expiresAt() {
      return expiresAt;
    },
    fetch: signedFetch,
    async renew() {
      expiresAt = field(await post(hub, "renew", {}, signedFetch), "expiresAt", "number");
    },
  };
}
