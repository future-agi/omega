// A send belongs to an accepted client + server/project snapshot, never just the long-lived connection wrapper.
// No token is copied or persisted. Epoch also fails closed after a loss/reacceptance: info has no durable project UUID.
import type { StudioClient, StudioInfo } from "@omega/studio-protocol/client";
import { accountOf } from "../connection/account.js";
import type { StudioConnection } from "../connection/connection.js";

export interface SendIdentity {
  readonly api: StudioClient;
  readonly epoch: number;
  readonly project: string;
  readonly label: string;
  /** The person the server answers for, by kind and id: nobody under omega dev. Undefined while it is not known. */
  readonly person: string | undefined;
}

/** Where the server names nobody, everybody is the same one, as before. */
const personOf = (info: StudioInfo | undefined): string | undefined => info === undefined ? undefined : accountOf("", info);

/** What one of them typed may be shown to the other: it is the same person. */
export const samePerson = (one: SendIdentity, other: SendIdentity): boolean => one.person !== undefined && one.person === other.person;

function projectIdentity(info: StudioInfo | undefined): string {
  // Counts, load errors and worker status change within a project; they are not its identity.
  return JSON.stringify([info?.server, info?.project?.name, info?.project?.source,
    info?.store?.kind, info?.store?.location, info?.deployment ?? null]);
}

const captured = new WeakMap<StudioConnection, SendIdentity>();

export function captureSendIdentity(connection: StudioConnection): SendIdentity {
  const previous = captured.get(connection);
  if (previous !== undefined && previous.api === connection.api && previous.epoch === connection.epoch
    && (connection.info === undefined || (previous.project === projectIdentity(connection.info) && previous.person === personOf(connection.info)))) return previous;
  // While a card asks for a key, or the new one is tried, nobody else is there yet: it is still the page of the person before.
  const identity = { api: connection.api, epoch: connection.epoch, project: projectIdentity(connection.info), label: connection.info?.project?.name ?? "this project", person: personOf(connection.info) ?? previous?.person };
  captured.set(connection, identity);
  return identity;
}

export function sendIdentityCurrent(connection: StudioConnection, identity: SendIdentity): boolean {
  return connection.gate.kind === "ready" && identity.api === connection.api && identity.epoch === connection.epoch
    && identity.project === projectIdentity(connection.info) && identity.person === personOf(connection.info);
}
