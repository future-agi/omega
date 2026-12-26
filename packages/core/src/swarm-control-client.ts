/**
 * The HTTP side of a remote society's controls: each verb is one POST to the swarm hub that owns the member leases.
 * Pass the result as `createSocietyTreeControl({ remote })`, so the TUI and Studio keys reach remote members.
 */

import { pathSegment } from "./path-segment.js";
import { sameHostFetch } from "./same-host-fetch.js";
import type {
  SocietyRemoteControl,
  SocietyRemoteControlRequest,
  SocietyRemoteControlStatus,
} from "./society-tree.js";

/** Which swarm to control, on which hub, and the credential for it. */
export interface SwarmHubControlOptions {
  /** The `omega serve` origin that mounts `/swarm/v1`. */
  readonly serverUrl: string;
  readonly swarmId: string;
  /** An operator credential: the serve token, never a worker's swarm token. */
  readonly token: string;
  readonly fetchImpl?: typeof fetch;
}

const STATUSES = new Set<SocietyRemoteControlStatus>(["delivered", "queued", "not_running"]);

/** The hub path of one control verb. */
export function swarmControlPath(swarmId: string, request: SocietyRemoteControlRequest): string {
  const swarm = `/swarm/v1/swarms/${pathSegment(swarmId, "swarmId")}`;
  if (request.scope === "swarm") return `${swarm}/${request.action}`;
  if (request.memberId === undefined) throw new TypeError("A member control needs a memberId.");
  return `${swarm}/members/${pathSegment(request.memberId, "memberId")}/${request.action}`;
}

/** Sends a society's stop, pause and steer calls to the hub that runs its members. */
export function createSwarmHubControl(options: SwarmHubControlOptions): SocietyRemoteControl {
  const fetchImpl = sameHostFetch(options.fetchImpl ?? fetch, { what: "A remote Omega server" });
  return {
    async control(request) {
      const url = new URL(swarmControlPath(options.swarmId, request), options.serverUrl);
      const response = await fetchImpl(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${options.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          ...(request.nodeId === undefined ? {} : { nodeId: request.nodeId }),
          ...(request.note === undefined ? {} : { note: request.note }),
          ...(request.reason === undefined ? {} : { reason: request.reason }),
        }),
      });
      if (!response.ok)
        throw new Error(`The swarm hub refused ${request.action} (HTTP ${response.status}).`);
      const body = (await response.json()) as { readonly status?: unknown };
      const status = Object.hasOwn(body, "status") ? body.status : undefined;
      return STATUSES.has(status as SocietyRemoteControlStatus)
        ? (status as SocietyRemoteControlStatus)
        : "not_running";
    },
  };
}
