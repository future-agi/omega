// Push notifications: ask the remote agent to POST a task's updates to your webhook, then check each
// delivery before acting on it.
import { A2AHttpClient, verifyA2APushNotification, type JsonObject } from "@omega/core";

export async function main(client: A2AHttpClient, webhookToken = process.env.FX_PUSH_TOKEN!) {
  await client.setPushNotificationConfig({
    taskId: "task-1",
    pushNotificationConfig: {
      id: "ops",
      url: "https://ops.example.com/a2a-push", // (1)
      token: webhookToken
    }
  });
  const listed = await client.listPushNotificationConfigs({ taskId: "task-1" });
  console.log(`registered: ${(listed.result as unknown[]).length} config for task-1`);

  const seen = new Set<string>(); // (2)
  const receive = (headers: Record<string, string>, payload: JsonObject) => {
    const report = verifyA2APushNotification({
      payload,
      headers,
      configs: [{ id: "ops", taskId: "task-1", token: webhookToken }], // (3)
      seenDeliveryIds: seen
    });
    if (report.ok && report.deliveryId !== undefined) seen.add(report.deliveryId);
    const issues = [...new Set(report.issues.map((issue) => issue.code))].join(", ") || "none";
    return `${report.recommendedStatus} ok=${report.ok} (${issues})`; // (4)
  };

  const completed = { task: { kind: "task", id: "task-1", status: { state: "completed" } } };
  const good = { "X-A2A-Push-Token": webhookToken, "X-A2A-Delivery-Id": "delivery-1" };
  console.log(`delivery:     ${receive(good, completed)}`);
  console.log(`same again:   ${receive(good, completed)}`);
  const guessed = { "X-A2A-Push-Token": "guessed", "X-A2A-Delivery-Id": "delivery-2" };
  console.log(`wrong token:  ${receive(guessed, completed)}`);
  const other = { task: { kind: "task", id: "task-9", status: { state: "completed" } } };
  console.log(`other task:   ${receive({ ...good, "X-A2A-Delivery-Id": "delivery-3" }, other)}`);
}
