// A2AAgentCardTrustProviderRotationAlertDispatchFilter: find stored dispatches of rotation alerts.
// Every field except planId and limit is checked against the dispatch's delivery records.
import type {
  A2AAgentCardTrustProviderRotationAlertDispatchFilter as Filter,
  A2AAgentCardTrustProviderRotationAlertDispatchStore as Store
} from "@omega/core";

export async function main(store: Store) {
  const find = async (label: string, filter: Filter) => {
    const found = await store.listDispatches(filter);
    const names = found.map((dispatch) =>
      `${dispatch.records[0]?.peerId} ${dispatch.dispatchedAt.slice(11, 16)}` +
      (dispatch.dryRun ? " (dry run)" : ""));
    console.log(`${label.padEnd(30)} ${names.join(", ") || "none"}`);
    return found;
  };
  const all = await find("no filter", {}); // (1)
  const first = all[0]!;
  await find("planId", { planId: first.planId });
  await find("deliveryId", { deliveryId: first.records[0]!.deliveryId }); // (2)
  await find("peerId hotel-desk", { peerId: "hotel-desk" });
  await find("releaseId fx-2026.09", { releaseId: "fx-2026.09" });
  await find("agentId travel-desk", { agentId: "travel-desk" });
  await find("production, dry_run", { environment: "production", status: "dry_run" });
  await find("status delivered", { status: "delivered" }); // (3)
  await find("on-call, failed", { sinkId: "on-call", status: "failed" });
  await find("audit-log, failed", { sinkId: "audit-log", status: "failed" }); // (4)
  await find("key changed, info", { alertCode: "verification_key_changed", severity: "info" });
  await find("limit 1", { limit: 1 }); // (5)
  await find("limit 0", { limit: 0 }); // (6)
  return all;
}
