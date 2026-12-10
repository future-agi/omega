// A2ATaskQueryInput and the push notification config inputs: what each task call sends. Each call
// prints the params the remote agent received.
import { A2AClientError, A2AHttpClient } from "@omega/core";

export async function main(client: A2AHttpClient, received: () => unknown) {
  const show = (label: string) => {
    console.log(`${label.padEnd(12)} ${JSON.stringify(received())}`);
  };
  await client.getTask({ taskId: "task-1", contextId: "ctx-task-1", historyLength: 1 }); // (1)
  show("get");
  await client.cancelTask({ taskId: "task-2", metadata: { reason: "trip cancelled" } }); // (2)
  show("cancel");

  const pushConfig = { id: "ops", url: "https://ops.example.com/a2a-push", token: "push-token" };
  await client.setPushNotificationConfig({
    taskId: "task-1",
    pushNotificationConfig: pushConfig // (3)
  });
  show("push set");
  await client.getPushNotificationConfig({ taskId: "task-1", pushNotificationConfigId: "ops" });
  show("push get");
  await client.listPushNotificationConfigs({ taskId: "task-1" });
  show("push list");
  try {
    await client.deletePushNotificationConfig({ taskId: "task-1" }); // (4)
  } catch (error) {
    if (!(error instanceof A2AClientError)) throw error;
    console.log(`push delete  ${error.message}`);
  }
  await client.deletePushNotificationConfig({ taskId: "task-1", pushNotificationConfigId: "ops" });
  show("push delete");
}
