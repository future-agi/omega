/**
 * `omega society run --swarm <hub-url>`: the planner's side of a `/swarm/v1` hub, over HTTP. It opens the swarm, hands
 * each member to the hub and reads the results back.
 *
 * A hub that restarts, or a network that drops, is waited for: an enqueue is repeated (the hub keeps one item per
 * member) and a missed read is made again from the same place, until the run's own time limit or budget ends the wait.
 */
import { setTimeout as sleep } from "node:timers/promises";
import {
  createSwarmHubControl,
  createSwarmHubDispatchClient,
  createSwarmRelayPort,
  type JsonObject,
  LocalOnlyError,
  localOnlyFetch,
  type SwarmControlResult,
  type SwarmDispatchHubClient,
  type SwarmHubControlClient,
  type SwarmHubResult,
} from "@omega/core";
import { maskServerPostBody, OmegaServerHttpError } from "../omega-server-client.js";
import { pathSegment } from "../path-segment.js";
import { SseDecoder } from "../permission-watch.js";

export interface SwarmPlannerTarget {
  readonly serverUrl: string;
  readonly swarmId: string;
  /** The hub's serve credential: it opens the swarm, enqueues and stops members, and reads results. */
  readonly operatorToken: string;
  /** The swarm's own token, which its workers join with. */
  readonly swarmToken: string;
}

/** The dispatch and control seams made available by one `--swarm` connection. */
export interface SwarmHubConnection extends SwarmDispatchHubClient {
  /** Status-compatible adapter for `createSocietyTreeControl({ remote: control })`. */
  readonly control: SwarmHubControlClient;
  /** Alias used by board and Studio callers that want direct pause/resume/stop/steer methods. */
  readonly controller: SwarmHubController;
  /** Explicit alias for callers that name the remote control plane. */
  readonly swarmControl: SwarmHubControlClient;
}

export type SwarmHubController = Pick<SwarmHubControlClient, "pause" | "resume" | "stop" | "steer">;
export type SwarmHubControlResult = SwarmControlResult;

/** Creates the control adapter for a run without opening or mutating the swarm. */
export function createSwarmHubController(
  target: SwarmPlannerTarget,
  { fetchImpl }: { readonly fetchImpl?: typeof fetch } = {},
): SwarmHubControlClient {
  return createSwarmHubControl({
    serverUrl: target.serverUrl,
    swarmId: target.swarmId,
    token: target.operatorToken,
    ...(fetchImpl === undefined ? {} : { fetchImpl }),
  });
}

const CALL_TIMEOUT_MS = 30_000;
/** Calls to the hub at once: a wide society does not open a socket per member. */
const CALLS_AT_ONCE = 32;
const RESULT_POLL_MS = 500;
/** A cancel is worth repeating only this long: the run has already stopped. */
const CANCEL_MS = 10_000;

/** Whether the same call may succeed later: the hub was not reached, is starting, or does not hold its shards yet. */
function transient(error: unknown): boolean {
  if (error instanceof LocalOnlyError) return false;
  if (!(error instanceof OmegaServerHttpError)) return true;
  return (
    error.status >= 500 || error.status === 429 || error.responseText.includes("shard_not_owned")
  );
}

/** Open the swarm on the hub and return the client the society's members go through. Fails at once if it cannot. */
export async function connectSwarmHub(
  target: SwarmPlannerTarget,
  { fetchImpl, retryMs = 1_000 }: { fetchImpl?: typeof fetch; retryMs?: number } = {},
): Promise<SwarmHubConnection> {
  const send = localOnlyFetch(fetchImpl ?? fetch, "A remote Omega server");
  const swarms = "/swarm/v1/swarms";
  const swarm = `${swarms}/${pathSegment(target.swarmId)}`;
  const lanes: Promise<unknown>[] = Array.from({ length: CALLS_AT_ONCE }, () => Promise.resolve());
  let calls = 0;
  let modelAway: string | undefined;

  const call = (pathname: string, token: string, body?: JsonObject): Promise<string> => {
    const lane = calls++ % CALLS_AT_ONCE;
    const answer = lanes[lane]!.then(async () => {
      const response = await send(`${target.serverUrl}${pathname}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
      });
      const text = await response.text();
      if (!response.ok) throw new OmegaServerHttpError(pathname, response.status, text);
      return text;
    });
    lanes[lane] = answer.catch(() => undefined);
    return answer;
  };
  /** Repeat a safe call through a hub's absence, until `signal` aborts or `forMs` is over. */
  const persist = async (
    attempt: () => Promise<string>,
    { signal, forMs = Number.POSITIVE_INFINITY }: { signal?: AbortSignal; forMs?: number },
  ): Promise<string> => {
    const deadline = Date.now() + forMs;
    for (;;) {
      signal?.throwIfAborted();
      try {
        return await attempt();
      } catch (error) {
        if (!transient(error) || Date.now() >= deadline) throw error;
      }
      await sleep(retryMs, undefined, signal === undefined ? {} : { signal }).catch(
        () => undefined,
      );
    }
  };

  try {
    await call(swarms, target.operatorToken, { swarmId: target.swarmId, token: target.swarmToken });
  } catch (error) {
    if (error instanceof LocalOnlyError) throw error;
    if (error instanceof OmegaServerHttpError)
      throw new Error(
        error.status === 401
          ? `the swarm hub at ${target.serverUrl} refused the credential in OMEGA_SERVER_API_KEY (401).`
          : `the swarm hub at ${target.serverUrl} did not open swarm ${target.swarmId} (HTTP ${error.status}).`,
      );
    throw new Error(`no swarm hub answered at ${target.serverUrl}.`);
  }

  const client = createSwarmHubDispatchClient(
    {
      async enqueue({ swarmId: _swarm, signal, ...item }) {
        const pathname = `${swarm}/enqueue`;
        const body = maskServerPostBody(pathname, item as unknown as JsonObject, [
          target.operatorToken,
          target.swarmToken,
        ]);
        const text = await persist(
          () => call(pathname, target.operatorToken, body),
          signal === undefined ? {} : { signal },
        );
        return JSON.parse(text) as unknown;
      },
      async results(_swarm, after = -1) {
        let text: string;
        try {
          text = await call(`${swarm}/results?after=${after}`, target.operatorToken);
        } catch (error) {
          if (transient(error)) return [];
          throw error;
        }
        const events = new SseDecoder().push(text);
        const away = events.find((event) => event.event === "model-away");
        modelAway =
          away === undefined ? undefined : (JSON.parse(away.data) as { error: string }).error;
        return events
          .filter((event) => event.event === "result")
          .map((event) => JSON.parse(event.data) as SwarmHubResult);
      },
      cancel: (_swarm, idempotencyKey) =>
        persist(
          () =>
            call(`${swarm}/members/${pathSegment(idempotencyKey)}/stop`, target.operatorToken, {
              reason: "the planner stopped waiting",
            }),
          { forMs: CANCEL_MS },
        ),
      ...createSwarmRelayPort(async (_swarm, path, body) => {
        const pathname = `${swarm}${path}`;
        const secrets = [target.operatorToken, target.swarmToken];
        const masked = body === undefined ? undefined : maskServerPostBody(pathname, body, secrets);
        return JSON.parse(await call(pathname, target.operatorToken, masked)) as unknown;
      }),
    },
    { pollMs: RESULT_POLL_MS },
  );
  const control = createSwarmHubController(target, {
    ...(fetchImpl === undefined ? {} : { fetchImpl }),
  });
  return {
    ...client,
    modelAway: () => modelAway,
    control,
    controller: control,
    swarmControl: control,
  };
}
