// The connection as React state: one concern. Children read the connection, the gate and the epoch; the
// provider asks the server once on mount, which is the request that decides the first gate, and again whenever the
// browser says the network went (offline: the page says the connection is lost and keeps the view) or came back (the
// page asks the server again).

import { createContext, Fragment, useContext, useEffect, useMemo, useState, useSyncExternalStore, type ReactElement, type ReactNode } from "react";
import type { StudioConnection } from "./connection.js";
import type { GateState } from "./gate.js";

interface ConnectionValue {
  readonly connection: StudioConnection;
  readonly gate: GateState;
  /** Moves each time the server accepts the page's key; views refetch when it does. */
  readonly epoch: number;
  /** A printed link offered another key that waits for the person (connection.ts offerKey). */
  readonly offered?: boolean;
  readonly offerRefused?: number | undefined;
}

const ConnectionContext = createContext<ConnectionValue | undefined>(undefined);

export function ConnectionProvider({ connection, children }: { readonly connection: StudioConnection; readonly children: ReactNode }): ReactElement {
  const [state, setState] = useState<{ gate: GateState; epoch: number; people: number }>({ gate: connection.gate, epoch: connection.epoch, people: connection.people });
  useEffect(() => {
    const stop = connection.subscribe((gate, epoch) => setState({ gate, epoch, people: connection.people }));
    if (connection.hasKey === false) {
      if (connection.gate.kind === "checking" && typeof connection.requireKey === "function") {
        void connection.requireKey();
      }
    } else {
      void connection.probe();
    }
    const back = () => connection.networkBack();
    const gone = () => connection.networkGone();
    window.addEventListener("online", back);
    window.addEventListener("offline", gone);
    return () => { stop(); window.removeEventListener("online", back); window.removeEventListener("offline", gone); };
  }, [connection]);
  const offered = useSyncExternalStore(connection.subscribeOffer, () => connection.offer !== undefined, () => connection.offer !== undefined);
  const offerRefused = useSyncExternalStore(connection.subscribeOffer, () => connection.offerRefused, () => connection.offerRefused);
  // Each person's views get a connection of their own (connection.ts forPerson): it never sends under the next one's key.
  const own = useMemo(() => typeof connection.forPerson === "function" ? connection.forPerson() : connection, [connection, state.people]);
  return <ConnectionContext.Provider value={{ connection: own, gate: state.gate, epoch: state.epoch, offered, offerRefused }}>
    {/* Another person signed in on this page: every view starts anew, so nothing typed or read by the one before is on it. */}
    <Fragment key={state.people}>{children}</Fragment>
  </ConnectionContext.Provider>;
}

/** The connection when a provider is mounted, else undefined: for parts that also render on their own. */
export function useOptionalConnection(): ConnectionValue | undefined {
  return useContext(ConnectionContext);
}

export function useConnection(): ConnectionValue {
  const value = useContext(ConnectionContext);
  if (value === undefined) throw new Error("useConnection needs a ConnectionProvider");
  return value;
}

/**
 * Whether this page can act now: omega dev answered with this page's key. While it cannot (omega dev stopped, the key
 * is old), a view shows its content and no controls at all (STUDIO-10X §6.2 "Server stopped", calm rule 5: never a
 * greyed button). Home reads it; the workspace's parts (lanes U2, U3) are to read it the same way.
 */
export function useLive(): boolean {
  return useConnection().gate.kind === "ready";
}
