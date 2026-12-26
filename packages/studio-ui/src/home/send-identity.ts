// A send belongs to an accepted client + server/project snapshot, never just the long-lived connection wrapper.
// No token is copied or persisted. Epoch also fails closed after a loss/reacceptance: info has no durable project UUID.
import type { StudioClient, StudioInfo } from "@omega/studio-protocol/client";
import type { StudioConnection } from "../connection/connection.js";

export interface SendIdentity {
  readonly api: StudioClient;
  readonly epoch: number;
  readonly project: string;
  readonly label: string;
}

function projectIdentity(info: StudioInfo | undefined): string {
  // Counts, load errors and worker status change within a project; they are not its identity.
  return JSON.stringify([info?.server, info?.project?.name, info?.project?.source,
    info?.store?.kind, info?.store?.location, info?.deployment ?? null]);
}

const captured = new WeakMap<StudioConnection, SendIdentity>();

export function captureSendIdentity(connection: StudioConnection): SendIdentity {
  const previous = captured.get(connection);
  if (previous !== undefined && previous.api === connection.api && previous.epoch === connection.epoch
    && (connection.info === undefined || previous.project === projectIdentity(connection.info))) return previous;
  const identity = { api: connection.api, epoch: connection.epoch, project: projectIdentity(connection.info), label: connection.info?.project?.name ?? "this project" };
  captured.set(connection, identity);
  return identity;
}

export function sendIdentityCurrent(connection: StudioConnection, identity: SendIdentity): boolean {
  return connection.gate.kind === "ready" && identity.api === connection.api && identity.epoch === connection.epoch
    && identity.project === projectIdentity(connection.info);
}
