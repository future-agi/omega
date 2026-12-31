/**
 * The HTTP side of a remote society's controls: each verb is one POST to the swarm hub that owns the member leases.
 * Pass the result as `createSocietyTreeControl({ remote })`, so the TUI and Studio keys reach remote members.
 */

import { createHash, randomUUID } from "node:crypto";
import { pathSegment } from "./path-segment.js";
import { sameHostFetch } from "./same-host-fetch.js";
import type {
  SocietyRemoteControl,
  SocietyRemoteControlRequest,
  SocietyRemoteControlStatus,
} from "./society-tree.js";

/** What a control does. `hold` and `release` are for a whole swarm. */
export type SwarmHubControlAction =
  "pause" | "resume" | "stop" | "steer" | "retry" | "reassign" | "hold" | "release";
/** What a control names: one member, a squad, or the whole swarm. */
export type SwarmHubControlScope = "member" | "squad" | "swarm";

/** A control request understood by the hub, including squad controls. */
export interface SwarmHubControlRequest {
  readonly scope: SwarmHubControlScope;
  readonly action: SwarmHubControlAction;
  readonly memberId?: string;
  readonly squadId?: string;
  readonly nodeId?: string;
  readonly note?: string;
  readonly reason?: string;
  readonly labels?: Readonly<Record<string, string>>;
  /** Caller-supplied key. When omitted, the client derives one from the request. */
  readonly idempotencyKey?: string;
}

/** The hub's stored record of one control, chained by hash to the one before it. A steer note is kept only as its length and digest. */
export interface SwarmControlReceipt {
  readonly id: string;
  readonly seq: number;
  readonly swarmId: string;
  readonly action: SwarmHubControlAction;
  readonly actor: string;
  readonly scope: SwarmHubControlScope;
  readonly targetId?: string;
  readonly status: SocietyRemoteControlStatus;
  readonly members: readonly string[];
  readonly hash: string;
  readonly previousHash: string | null;
  readonly noteLength?: number;
  readonly noteSha256?: string;
  readonly reason?: string;
  readonly [key: string]: unknown;
}

/** The hub's answer to a control: how it was taken, whom it reached, its receipt and its board events. */
export interface SwarmControlResult {
  readonly swarmId?: string;
  readonly scope?: SwarmHubControlScope;
  readonly action?: SwarmHubControlAction;
  readonly status: SocietyRemoteControlStatus;
  readonly targetId?: string;
  readonly members?: readonly string[];
  readonly receipt?: SwarmControlReceipt;
  readonly events?: readonly unknown[];
  readonly [key: string]: unknown;
}

/** The status-compatible control seam plus the receipt-bearing methods used by boards and Studio. */
export interface SwarmHubControlClient extends SocietyRemoteControl {
  /** Sends one request and retains the hub's receipt and board events. */
  readonly controlWithReceipt: (request: SwarmHubControlRequest) => Promise<SwarmControlResult>;
  /** Reads the persisted, hash-chained control receipts after a reconnect or restart. */
  readonly receipts: () => Promise<readonly SwarmControlReceipt[]>;
  readonly pause: (
    memberId: string,
    options?: Omit<SwarmHubControlRequest, "scope" | "action" | "memberId">,
  ) => Promise<SwarmControlResult>;
  readonly resume: (
    memberId: string,
    options?: Omit<SwarmHubControlRequest, "scope" | "action" | "memberId">,
  ) => Promise<SwarmControlResult>;
  readonly stop: (
    memberId: string,
    options?: Omit<SwarmHubControlRequest, "scope" | "action" | "memberId">,
  ) => Promise<SwarmControlResult>;
  readonly steer: (
    memberId: string,
    note: string,
    options?: Omit<SwarmHubControlRequest, "scope" | "action" | "memberId" | "note">,
  ) => Promise<SwarmControlResult>;
  readonly pauseSquad: (
    squadId: string,
    options?: Omit<SwarmHubControlRequest, "scope" | "action" | "squadId">,
  ) => Promise<SwarmControlResult>;
  readonly resumeSquad: (
    squadId: string,
    options?: Omit<SwarmHubControlRequest, "scope" | "action" | "squadId">,
  ) => Promise<SwarmControlResult>;
  readonly stopSquad: (
    squadId: string,
    options?: Omit<SwarmHubControlRequest, "scope" | "action" | "squadId">,
  ) => Promise<SwarmControlResult>;
  readonly steerSquad: (
    squadId: string,
    note: string,
    options?: Omit<SwarmHubControlRequest, "scope" | "action" | "squadId" | "note">,
  ) => Promise<SwarmControlResult>;
  readonly hold: (reason?: string) => Promise<SwarmControlResult>;
  readonly release: (reason?: string) => Promise<SwarmControlResult>;
  readonly stopSwarm: (reason?: string) => Promise<SwarmControlResult>;
}

/** Which swarm to control, on which hub, and the credential for it. */
export interface SwarmHubControlOptions {
  /** The `omega serve` origin that mounts `/swarm/v1`. */
  readonly serverUrl: string;
  readonly swarmId: string;
  /** An operator credential: the serve token, never a worker's swarm token. */
  readonly token: string;
  readonly fetchImpl?: typeof fetch;
}

/** A hub that does not answer must not hold back the next control for longer. */
const CALL_TIMEOUT_MS = 30_000;
const STATUSES = new Set<SocietyRemoteControlStatus>(["delivered", "queued", "not_running"]);

/** The hub path of one control verb. */
export function swarmControlPath(
  swarmId: string,
  request: SocietyRemoteControlRequest | SwarmHubControlRequest,
): string {
  const swarm = `/swarm/v1/swarms/${pathSegment(swarmId, "swarmId")}`;
  if (request.scope === "swarm") return `${swarm}/${request.action}`;
  if (request.scope === "squad") {
    const squadId = (request as SwarmHubControlRequest).squadId;
    if (squadId === undefined) throw new TypeError("A squad control needs a squadId.");
    return `${swarm}/squads/${pathSegment(squadId, "squadId")}/${request.action}`;
  }
  if (request.memberId === undefined) throw new TypeError("A member control needs a memberId.");
  return `${swarm}/members/${pathSegment(request.memberId, "memberId")}/${request.action}`;
}

function asHubRequest(request: SocietyRemoteControlRequest): SwarmHubControlRequest {
  return request as SwarmHubControlRequest;
}

function receiptMatches(request: SwarmHubControlRequest, receipt: SwarmControlReceipt): boolean {
  const targetId =
    request.scope === "member"
      ? request.memberId
      : request.scope === "squad"
        ? request.squadId
        : undefined;
  const targetMatches =
    request.scope === "swarm" ||
    receipt.targetId === targetId ||
    receipt.members.some((member) => member === targetId || member.endsWith(`/${targetId}`));
  const nodeMatches =
    request.nodeId === undefined ||
    receipt.members.some((member) =>
      member.includes(`/${request.nodeId}/${request.memberId ?? ""}`),
    );
  const noteMatches =
    request.note === undefined ||
    (receipt.noteLength === request.note.length &&
      receipt.noteSha256 ===
        `sha256:${createHash("sha256").update(request.note, "utf8").digest("hex")}`);
  return (
    receipt.action === request.action &&
    receipt.scope === request.scope &&
    targetMatches &&
    nodeMatches &&
    noteMatches &&
    (request.reason === undefined || receipt.reason === request.reason) &&
    (request.note === undefined || receipt.noteLength === request.note.length)
  );
}

/** Sends a society's controls to the hub that runs its members. */
export function createSwarmHubControl(options: SwarmHubControlOptions): SwarmHubControlClient {
  const fetchImpl = sameHostFetch(options.fetchImpl ?? fetch, { what: "A remote Omega server" });
  /** Controls by the key their caller chose, for this client only. One without a key is always sent: a second hold after a release is new. */
  const chosenCalls = new Map<string, Promise<SwarmControlResult>>();
  let last: Promise<unknown> = Promise.resolve();
  const receipts = async (): Promise<readonly SwarmControlReceipt[]> => {
    const url = new URL(
      `/swarm/v1/swarms/${pathSegment(options.swarmId, "swarmId")}/receipts`,
      options.serverUrl,
    );
    const read = (): Promise<Response> =>
      fetchImpl(url, {
        method: "GET",
        headers: { authorization: `Bearer ${options.token}` },
        signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
      });
    // A hub that restarted leaves its old connection behind, which fails the first request. Reading twice is harmless.
    const response = await read().catch((error: unknown) => {
      if (error instanceof TypeError) return read();
      throw error;
    });
    if (!response.ok)
      throw new Error(`The swarm hub refused to read receipts (HTTP ${response.status}).`);
    const body = (await response.json()) as { readonly receipts?: unknown };
    return Array.isArray(body.receipts) ? (body.receipts as SwarmControlReceipt[]) : [];
  };
  const send = async (
    request: SwarmHubControlRequest,
    key: string,
  ): Promise<SwarmControlResult> => {
    const url = new URL(swarmControlPath(options.swarmId, request), options.serverUrl);
    // Only a receipt newer than these can be this control's own: an older equal one was another control.
    const before = await receipts().then(
      (stored) => stored.reduce((last, { seq }) => Math.max(last, seq), 0),
      () => undefined,
    );
    const verify = async (): Promise<SwarmControlResult | undefined> => {
      if (before === undefined) return undefined;
      const found = (await receipts()).find(
        (receipt) => receipt.seq > before && receiptMatches(request, receipt),
      );
      return found === undefined
        ? undefined
        : {
            status: found.status,
            scope: found.scope,
            action: found.action,
            receipt: found,
            events: [],
            ...(found.targetId === undefined ? {} : { targetId: found.targetId }),
          };
    };
    let refusal: Error | undefined;
    try {
      const response = await fetchImpl(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${options.token}`,
          "content-type": "application/json",
          "idempotency-key": key,
        },
        signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
        body: JSON.stringify({
          ...(request.nodeId === undefined ? {} : { nodeId: request.nodeId }),
          ...(request.note === undefined ? {} : { note: request.note }),
          ...(request.reason === undefined ? {} : { reason: request.reason }),
          ...(request.labels === undefined ? {} : { labels: request.labels }),
        }),
      });
      if (!response.ok) {
        const refused = new Error(
          `The swarm hub refused ${request.action} (HTTP ${response.status}).`,
        );
        if (response.status < 500) refusal = refused;
        throw refused;
      }
      const body = (await response.json()) as Record<string, unknown>;
      const status = Object.hasOwn(body, "status") ? body.status : undefined;
      return {
        ...body,
        status: STATUSES.has(status as SocietyRemoteControlStatus)
          ? (status as SocietyRemoteControlStatus)
          : "not_running",
      };
    } catch (error) {
      if (refusal !== undefined) throw refusal;
      // The POST may have reached the hub before the connection dropped: then its receipt is there.
      try {
        const verified = await verify();
        if (verified !== undefined) return verified;
      } catch {
        // Preserve the original transport or HTTP error when verification is unavailable.
      }
      throw error;
    }
  };
  const controlWithReceipt = (request: SwarmHubControlRequest): Promise<SwarmControlResult> => {
    const chosen = request.idempotencyKey?.trim() ? request.idempotencyKey : undefined;
    const known = chosen === undefined ? undefined : chosenCalls.get(chosen);
    if (known !== undefined) return known;
    // One after the other: each reads the receipts first, and a release must not pass the hold before it.
    const call = last.then(() => send(request, chosen ?? randomUUID()));
    last = call.catch(() => undefined);
    if (chosen !== undefined) {
      chosenCalls.set(chosen, call);
      call.catch(() => chosenCalls.delete(chosen));
    }
    return call;
  };
  return {
    async control(request) {
      return (await controlWithReceipt(asHubRequest(request))).status;
    },
    controlWithReceipt,
    receipts,
    pause: (memberId, extra = {}) =>
      controlWithReceipt({ ...extra, scope: "member", action: "pause", memberId }),
    resume: (memberId, extra = {}) =>
      controlWithReceipt({ ...extra, scope: "member", action: "resume", memberId }),
    stop: (memberId, extra = {}) =>
      controlWithReceipt({ ...extra, scope: "member", action: "stop", memberId }),
    steer: (memberId, note, extra = {}) =>
      controlWithReceipt({ ...extra, scope: "member", action: "steer", memberId, note }),
    pauseSquad: (squadId, extra = {}) =>
      controlWithReceipt({ ...extra, scope: "squad", action: "pause", squadId }),
    resumeSquad: (squadId, extra = {}) =>
      controlWithReceipt({ ...extra, scope: "squad", action: "resume", squadId }),
    stopSquad: (squadId, extra = {}) =>
      controlWithReceipt({ ...extra, scope: "squad", action: "stop", squadId }),
    steerSquad: (squadId, note, extra = {}) =>
      controlWithReceipt({ ...extra, scope: "squad", action: "steer", squadId, note }),
    hold: (reason) =>
      controlWithReceipt({
        scope: "swarm",
        action: "hold",
        ...(reason === undefined ? {} : { reason }),
      }),
    release: (reason) =>
      controlWithReceipt({
        scope: "swarm",
        action: "release",
        ...(reason === undefined ? {} : { reason }),
      }),
    stopSwarm: (reason) =>
      controlWithReceipt({
        scope: "swarm",
        action: "stop",
        ...(reason === undefined ? {} : { reason }),
      }),
  };
}
