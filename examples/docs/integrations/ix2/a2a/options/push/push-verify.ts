// A2APushNotificationVerificationInput: the checks a push delivery must pass before you act on it.
import { verifyA2APushNotification, type A2APushNotificationVerificationInput } from "@omega/core";

const task = { kind: "task", id: "task-1", contextId: "ctx-1", status: { state: "completed" } };
const basic = Buffer.from("ops:s3cret").toString("base64");
const ops = { headers: { Authorization: "Bearer push-token" }, configs: [{ id: "ops", taskId: "task-1", token: "push-token" }] };

export function main() {
  const cases: [string, A2APushNotificationVerificationInput][] = [
    ["token", { payload: { task }, ...ops }], // (1)
    ["auth scheme", {
      payload: { statusUpdate: { taskId: "task-1", status: { state: "working" } } },
      headers: { Authorization: `Basic ${basic}` }, // (2)
      configs: [{ taskId: "task-1", authentication: { scheme: "Basic", credentials: basic } }]
    }],
    ["wrong context", {
      payload: { task },
      configs: [{ taskId: "task-1", contextId: "ctx-2", token: "push-token" }] // (3)
    }],
    ["expected ids only", { payload: { task }, expectedTaskIds: ["task-7"] }], // (4)
    ["no credentials", { payload: { task } }], // (5)
    ["scheme, no secret", {
      payload: { task },
      headers: { Authorization: "Bearer anything" },
      configs: [{ taskId: "task-1", authentication: { scheme: "Bearer" } }] // (6)
    }],
    ["opted out", { payload: { task }, requireAuthentication: false }], // (7)
    ["replayed", {
      payload: { task, deliveryId: "delivery-1" }, // (8)
      ...ops,
      seenDeliveryIds: ["delivery-1"]
    }],
    ["two payloads", { payload: { task, message: { kind: "message", taskId: "task-1" } }, ...ops }]
  ];
  for (const [label, input] of cases) {
    const report = verifyA2APushNotification(input);
    const issues = [...new Set(report.issues.map((issue) => issue.code))].join(", ") || "none";
    const kind = report.payloadKind ?? "-";
    const auth = report.authenticated ? "auth yes" : "auth no "; // (9)
    console.log(`${label.padEnd(18)} ${report.recommendedStatus} ${auth} ${kind.padEnd(12)} ${issues}`);
  }

  const traced = verifyA2APushNotification({
    payload: { task },
    ...ops,
    traceId: "trip-42", // (10)
    local: { id: "travel-desk", name: "Travel desk" },
    metadata: { receiver: "ops-webhook" }
  });
  const trace = traced.interactionTrace;
  console.log(`trace ${trace?.id}: ${trace?.events.map((event) => event.kind).join(", ")}`);
}

if (process.argv[1] === import.meta.filename) main();
