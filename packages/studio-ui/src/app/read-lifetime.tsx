// A display owner survives rereads, not retargeting. Its retained data is never read authority.
import { createContext, useContext, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useConnection } from "../connection/ConnectionProvider.js";
import type { Loaded } from "./hooks.js";
import { projectOwnerFor } from "./project-owner.js";

/** An epoch/generation is a read incarnation, not a new editor. A different connection/API/project/entity is. */
export function useDisplayOwner(entity: string): number {
  const { connection } = useConnection();
  const project = projectOwnerFor(connection);
  const [owner, setOwner] = useState({ connection, project, entity, serial: 0 });
  if (owner.connection !== connection || owner.entity !== entity || owner.project !== project) {
    const next = { connection, project, entity, serial: owner.serial + 1 };
    setOwner(next);
    return next.serial;
  }
  return owner.serial;
}

/** Opt-in display cache for state-owning consumers. The caller must keep using `read.state` for admission. */
export function useReadDisplay<T>(owner: number, read: Loaded<T>): T | undefined {
  const held = useRef<{ readonly owner: number; readonly value: T }>();
  // Remember only a committed display. This cache never schedules a render: a caller may legitimately
  // project a fresh ready object each render, and that must not create a render-phase update loop.
  useLayoutEffect(() => {
    if (read.state === "ready") held.current = { owner, value: read.value };
    else if (held.current?.owner !== owner) held.current = undefined;
  }, [owner, read]);
  return read.state === "ready" ? read.value : held.current?.owner === owner ? held.current.value : undefined;
}

export interface ActionAuthority {
  /** Render-time availability, for controls. */
  readonly enabled: boolean;
  /** Event/async-boundary admission. Old callbacks cannot borrow a later ready incarnation. */
  current(): boolean;
}
const UNSCOPED: ActionAuthority = { enabled: true, current: () => true };
export const ActionScope = createContext<ActionAuthority>(UNSCOPED);
export function useActionAuthority(): ActionAuthority { return useContext(ActionScope); }

/** Compose independent ancestor/current-read fences without destroying any descendant state owner. */
export function useActionScope(enabled: boolean, identity?: unknown): ActionAuthority {
  const parent = useActionAuthority();
  const { connection, epoch, gate } = useConnection();
  const api = connection.api;
  const project = projectOwnerFor(connection);
  const ready = gate.kind === "ready" && enabled && parent.enabled;
  const authority = useMemo(() => {
    const lease = { active: false };
    return { lease, enabled: ready, current: () => lease.active && ready && parent.current()
      && connection.api === api && (connection.epoch ?? epoch) === epoch && (connection.gate?.kind ?? gate.kind) === "ready"
      && projectOwnerFor(connection) === project };
  }, [connection, api, epoch, gate.kind, project, ready, parent, identity]);
  useLayoutEffect(() => {
    authority.lease.active = true;
    return () => { authority.lease.active = false; };
  }, [authority]);
  return authority;
}

/** Custody of an already dispatched operation is not permission to start another one. Same-owner
 * rereads do not abandon its result. Retargeting, API/epoch/gate changes and unmount still do. */
export function useCompletionScope(identity: unknown) {
  const { connection, epoch, gate } = useConnection();
  const api = connection.api;
  const project = projectOwnerFor(connection);
  const scope = useMemo(() => {
    const lease = { active: false, pending: false };
    return { lease, current: () => lease.active && gate.kind === "ready" && connection.api === api
      && (connection.epoch ?? epoch) === epoch && (connection.gate?.kind ?? gate.kind) === "ready"
      && projectOwnerFor(connection) === project };
  }, [connection, api, epoch, gate.kind, project, identity]);
  useLayoutEffect(() => { scope.lease.active = true; return () => { scope.lease.active = false; }; }, [scope]);
  return scope;
}

/** A modal owns global shortcuts even when focus has fallen onto the body. Hidden retained dialogs do not. */
export function visibleModal(): boolean {
  return [...document.querySelectorAll<HTMLElement>('[aria-modal="true"]')].some((element) =>
    element.closest("[hidden], [inert]") === null && element.getClientRects().length > 0);
}
