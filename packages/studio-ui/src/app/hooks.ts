// Small browser hooks: a media query, and a request that reloads when its inputs (or the connection) change.

import { useEffect, useState } from "react";
import { StudioClientError, type StudioClient } from "@omega/studio-protocol/client";
import { useConnection } from "../connection/ConnectionProvider.js";

/**
 * Whether the window matches `query`, asked again on the list's change and on a window resize, each time from a fresh
 * list: in WebKit at 390 px, after a resize from 1440, the page kept two columns while a fresh (min-width: 1280px)
 * read said false.
 */
export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const list = window.matchMedia(query);
    const follow = () => setMatches(window.matchMedia(query).matches);
    follow();
    list.addEventListener("change", follow);
    window.addEventListener?.("resize", follow);
    return () => {
      list.removeEventListener("change", follow);
      window.removeEventListener?.("resize", follow);
    };
  }, [query]);
  return matches;
}

/** Phone width: a layout breakpoint only. It never removes or disables an action. */
export const NARROW_QUERY = "(max-width: 599px)";

export type Loaded<T> =
  | { readonly state: "loading" }
  | { readonly state: "ready"; readonly value: T }
  | { readonly state: "failed"; readonly message: string; readonly status?: number; readonly code?: string };

/** Loads `request` for a defined `key` once the connection is ready, again when either key changes. */
export function useLoad<T>(key: string | undefined, request: (api: StudioClient) => Promise<T>): Loaded<T> {
  const { connection, epoch, gate } = useConnection();
  const [loaded, setLoaded] = useState<Loaded<T>>({ state: "loading" });
  const ready = gate.kind === "ready";
  useEffect(() => {
    if (!ready || key === undefined) return;
    let live = true;
    connection.call(request).then(
      (value) => { if (live) setLoaded({ state: "ready", value }); },
      (error: unknown) => {
        if (!live) return;
        const message = error instanceof Error ? error.message : String(error);
        const status = error instanceof StudioClientError ? error.status
          : typeof error === "object" && error !== null && typeof (error as { status?: unknown }).status === "number"
            ? (error as { status: number }).status
            : undefined;
        const code = error instanceof StudioClientError ? error.code
          : typeof error === "object" && error !== null && typeof (error as { code?: unknown }).code === "string"
            ? (error as { code: string }).code
            : undefined;
        setLoaded({
          state: "failed",
          message,
          ...(status !== undefined ? { status } : {}),
          ...(code !== undefined ? { code } : {})
        });
      }
    );
    return () => { live = false; };
    // `request` is recreated each render; `key` names what it reads.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connection, key, epoch, ready]);
  return loaded;
}
