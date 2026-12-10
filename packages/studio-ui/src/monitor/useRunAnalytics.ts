// Reads run analytics for the Monitor's current query and says where that read is: loading (with the last answer kept,
// so the sheet can dim it rather than blank it), ready, or failed with words that tell the reader what to change.
// Like the Schedules panel, an answer only counts for the connection, epoch and query it was asked for: when the query
// changes, the key is renewed or the sheet closes first, the late answer is dropped. Retry asks the server again.
import { useEffect, useRef, useState } from "react";
import type { StudioRunAnalytics } from "@omega/studio-protocol";
import { useConnection } from "../connection/ConnectionProvider.js";
import type { MonitorBucket, MonitorQuery } from "./monitor-model.js";

export type MonitorLoad =
  | { readonly kind: "loading"; readonly query: MonitorQuery; readonly previous?: StudioRunAnalytics }
  | { readonly kind: "ready"; readonly query: MonitorQuery; readonly data: StudioRunAnalytics }
  | ({ readonly kind: "error"; readonly query: MonitorQuery } & MonitorFailure);

interface MonitorFailure { readonly message: string; readonly detail?: string; readonly status?: number }

/**
 * Plain words for a failed read; a 400 names the field the server refused, so the reader is told which control to change.
 * A 403 is told apart by its code, not its prose. Studio's own guard refuses a Host or Origin that is not this server
 * (host_forbidden, origin_forbidden: studio http/local-guard.ts). Every other 403 here comes from the deployment's
 * authorization in omega serve, sent as {error: {code: "forbidden", message: reason}} with no details; among them the
 * refusal of run analytics without a runs:read filter or a getRunAnalytics handler (agent-server SERVE_RUN_ANALYTICS_REASON).
 */
function failureWords(error: unknown, bucket: MonitorBucket): MonitorFailure {
  const own = (key: string): unknown => typeof error === "object" && error !== null && Object.hasOwn(error, key)
    ? (error as Record<string, unknown>)[key] : undefined;
  const status = own("status"), code = own("code"), details = own("details");
  const field = typeof details === "object" && details !== null && Object.hasOwn(details, "field") ? (details as { field: unknown }).field : undefined;
  if (status === 400 && field === "bucket") return { message: bucket === "5m"
    ? "This range has too many 5-minute buckets. Choose Hour or a shorter range."
    : bucket === "hour" ? "This range has too many hourly buckets. Choose Day or a shorter range."
    : "This range has too many daily buckets. Choose a shorter range." };
  if (status === 400 && (field === "since" || field === "until")) return { message: "The range must start before it ends, between the years 0000 and 9999. Choose another range." };
  if (status === 400 && field === "by") return { message: "Monitor cannot group by that. Choose Entry, Model or Status." };
  if (status === 400 && field === "zone") return { message: "The server did not accept your time zone. Choose UTC." };
  if (status === 401) return { message: "This page's key is not accepted. Open Studio again from the link omega dev printed." };
  if (status === 403 && (code === "host_forbidden" || code === "origin_forbidden")) return { status, message: "Studio refused this page's address. Open Studio from the link omega dev printed." };
  if (status === 403) return {
    status, message: "You don't have access to run analytics on this deployment. Ask its owner to allow it.",
    detail: "In the deployment's authorization, give runs:read a filter or add a getRunAnalytics handler."
  };
  const message = "Monitor could not read run analytics.", serverMessage = own("message");
  const detail = typeof serverMessage === "string" ? serverMessage.trim() : "";
  if (typeof status === "number") return { status, message, detail: `Server answered ${status}${detail ? `: ${detail}` : "."}` };
  return { message, ...(detail ? { detail } : {}) };
}

export function useRunAnalytics(query: MonitorQuery): { readonly load: MonitorLoad; readonly retry: () => void } {
  const { connection, epoch } = useConnection();
  const [reads, setReads] = useState(0);
  const { since, until, bucket, by, zone } = query;
  // One read per query, epoch and Retry press; replaying the effect (StrictMode) observes the same read.
  const stamp = JSON.stringify([since, until, bucket, by, zone, epoch, reads]);
  const [answer, setAnswer] = useState<{ readonly stamp: string; readonly connection: object; readonly load: MonitorLoad } | null>(null);
  const [last, setLast] = useState<StudioRunAnalytics | undefined>(undefined);
  const asked = useRef<{ readonly stamp: string; readonly connection: object; readonly request: Promise<StudioRunAnalytics> } | null>(null);
  useEffect(() => {
    let live = true;
    const started = connection.epoch;
    const asking: MonitorQuery = { since, until, bucket, by, zone };
    if (asked.current === null || asked.current.stamp !== stamp || asked.current.connection !== connection) {
      const params = { since, until, bucket, by, ...(zone === undefined ? {} : { zone }) };
      asked.current = { stamp, connection, request: connection.call((client) => client.getRunAnalytics(params)) };
    }
    const still = () => live && connection.epoch === started;
    void asked.current.request.then((data) => {
      if (!still()) return;
      setAnswer({ stamp, connection, load: { kind: "ready", query: asking, data } });
      setLast(data);
    }, (error: unknown) => {
      if (still()) setAnswer({ stamp, connection, load: { kind: "error", query: asking, ...failureWords(error, bucket) } });
    });
    return () => { live = false; };
  }, [connection, stamp]);
  const load: MonitorLoad = answer !== null && answer.stamp === stamp && answer.connection === connection ? answer.load
    : last === undefined ? { kind: "loading", query } : { kind: "loading", query, previous: last };
  return { load, retry: () => setReads((count) => count + 1) };
}
