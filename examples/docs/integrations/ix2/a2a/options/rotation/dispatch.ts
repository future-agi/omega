// Dispatch an alert delivery plan: a dry run by default, then for real, with the webhook's HTTP
// call replaced so nothing leaves the process, and every attempt kept in a store.
import {
  InMemoryA2AAgentCardTrustProviderRotationAlertDispatchStore as DispatchStore,
  dispatchA2AAgentCardTrustProviderRotationAlertDeliveryPlan as dispatch,
  type A2AAgentCardTrustProviderRotationAlertDeliveryPlan as Plan,
  type A2AAgentCardTrustProviderRotationAlertHttpRequest as AlertRequest
} from "@omega/core";

export async function main(plan: Plan) {
  const dry = await dispatch(plan, { dispatchedAt: "2026-09-22T09:06:00.000Z" }); // (1)
  console.log(`dry run: ${dry.records.map((record) => record.status).join(", ")}`);

  const posted: AlertRequest[] = [];
  const store = new DispatchStore();
  const sent = await dispatch(plan, {
    dryRun: false, // (2)
    dispatchedAt: "2026-09-22T09:07:00.000Z",
    httpPost: async (request) => { // (3)
      posted.push(request);
      return { ok: true, status: 202 };
    },
    store // (4)
  });
  for (const record of sent.records) {
    console.log(`${record.sinkId.padEnd(12)} ${record.status} via ${record.transport}`);
  }
  const headers = posted[0]?.headers ?? {};
  console.log(`webhook: ${posted.length} POSTs, severity ${headers["x-omega-alert-severity"]}, ` +
    `x-team ${headers["x-team"]}`);
  console.log(`stored dispatches: ${(await store.listDispatches()).length}`);
  return { sent, posted };
}
