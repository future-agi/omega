import { useEffect, useState, useSyncExternalStore, type ReactElement } from "react";
import type { StudioRunEventView, StudioRunPolicyView } from "@omega/studio-protocol/client";
import { When } from "../app/when-words.js";
import { useConnection } from "../connection/ConnectionProvider.js";
import { readRun } from "./run-name.js";

function own<T extends object, K extends keyof T>(value: T | undefined, key: K): T[K] | undefined {
  return value !== undefined && Object.hasOwn(value, key) ? value[key] : undefined;
}
type Evidence = { readonly state: "loading" } | { readonly state: "failed" } |
  { readonly state: "ready"; readonly policy: StudioRunPolicyView | undefined; readonly readAt: string };

export function RunEventsPanel(props: { readonly runId: string }): ReactElement | null {
  const runId = own(props, "runId");
  const { connection, epoch, gate } = useConnection();
  const ready = own(gate, "kind") === "ready";
  const api = useSyncExternalStore(connection.subscribeIdentity, () => connection.api, () => connection.api);
  const [loaded, setLoaded] = useState<{
    runId: string; connection: typeof connection; api: typeof api; epoch: number; evidence: Evidence;
  }>();
  useEffect(() => {
    if (runId === undefined || !ready || connection.api !== api) return;
    let live = true;
    const save = (evidence: Evidence) => {
      // A key can change before React cleans up this read, without changing the ready gate or epoch.
      if (live && connection.api === api) setLoaded({ runId, connection, api, epoch, evidence });
    };
    save({ state: "loading" });
    readRun(connection, runId, epoch).then(
      (result) => save({ state: "ready", policy: own(result, "policy"), readAt: new Date().toISOString() }),
      () => save({ state: "failed" })
    );
    return () => { live = false; };
  }, [connection, api, epoch, ready, runId]);
  if (runId === undefined) return null;
  // Fence rendering too: evidence belongs to this exact run and connection, not the surrounding conversation.
  const evidence: Evidence = ready && loaded?.runId === runId && loaded.connection === connection && loaded.epoch === epoch
    && loaded.api === api && api === connection.api ? loaded.evidence : { state: "loading" };
  const policy = evidence.state === "ready" ? evidence.policy : undefined;
  const held = own(policy, "runEventsHeld"), notices = own(policy, "runEvents") ?? [];
  return (
    <section aria-label="Run notifications">
      <h3>Run notifications</h3>
      <p className="muted">Notification evidence records endpoint acceptance, not downstream delivery.</p>
      {evidence.state === "loading" && <p role="status">Loading run notifications…</p>}
      {evidence.state === "failed" && <p className="problem" role="alert">Could not load run notifications. Reopen the run record to read again.</p>}
      {evidence.state === "ready" && <>
        <p className="muted">Last read: <When at={evidence.readAt} />. Reopen the run record for a new read.</p>
        {held !== undefined && <p><strong>Held</strong> · {held}</p>}
        {held === undefined && notices.length === 0 && <p>No notification evidence available for this run.</p>}
        {notices.length > 0 && <ol className="receipts">
          {notices.map((notice, index) => (
            <li className="receipt" key={own(notice, "noticeId") ?? index}>
              <p>Attempt {own(notice, "attempt") ?? "unavailable"} · {own(notice, "event") ?? "Event unavailable"}</p>
              <p><strong>{stateLabel(own(notice, "state"))}</strong></p>
              {own(notice, "code") != null && <p>Last refusal or failure: {own(notice, "code")}</p>}
              {own(notice, "webhookStatus") != null && <p>Webhook routing: {own(notice, "webhookStatus")}</p>}
            </li>
          ))}
        </ol>}
      </>}
    </section>
  );
}

function stateLabel(state: StudioRunEventView["state"] | undefined): string {
  switch (state) {
    case "pending": return "Pending — awaiting endpoint acceptance";
    case "rejected": return "Rejected — notification refused";
    case "expired": return "Expired — no longer pending";
    case "sent": return "Sent — accepted by the run-events endpoint";
    default: return "State unavailable";
  }
}
