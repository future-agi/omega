// The four record filters: every field narrows the list, fields combine with AND, `tag` and `tags`
// must all be present, and `limit` keeps the newest records. seed.ts fills the store.
import { seededRegistry } from "./seed.ts";

function show<T>(label: string, records: readonly T[], name: (record: T) => string) {
  console.log(`${label.padEnd(32)} ${records.map(name).join(", ") || "none"}`);
}
const version = (record: { manifest: { id: string; version?: string } }) =>
  `${record.manifest.id}@${record.manifest.version ?? "1"}`;
const checked = (record: { adapterId: string; status: string; checkedAt: string }) =>
  `${record.adapterId} ${record.status} ${record.checkedAt.slice(5, 10)}`;
const decided = (record: { adapterId: string; status: string }) =>
  `${record.adapterId} ${record.status}`;
const invoked = (record: { invocation: { id: string } }) => record.invocation.id;

export async function main() {
  const registry = await seededRegistry();
  const summarizer = "incident-summarizer";

  const manifests = (filter: Parameters<typeof registry.listManifests>[0]) =>
    registry.listManifests(filter);
  show("manifests, adapterId", await manifests({ adapterId: summarizer }), version);
  show("  and limit 1", await manifests({ adapterId: summarizer, limit: 1 }), version); // (1)
  show("  kind workflow_runtime", await manifests({ kind: "workflow_runtime" }), version);
  show("  webhook, agent_run", await manifests({
    runtimeProtocol: "webhook", // (2)
    capability: "agent_run"
  }), version);
  show("  source admit", await manifests({ source: "admit" }), version);
  show("  tag sre", await manifests({ tag: "sre" }), version);
  show("  adapterId Incident Summarizer", await manifests({
    adapterId: "Incident Summarizer" // (3)
  }), version);
  show("  limit 0", await manifests({ limit: 0 }), version);

  show("readiness, ready false", await registry.listReadiness({ ready: false }), checked);
  show("  review_required from cli", await registry.listReadiness({
    status: "review_required",
    source: "cli"
  }), checked);

  show("lifecycle, status retired", await registry.listLifecycle({ status: "retired" }), decided);
  show("  tags q3-review, release-flow", await registry.listLifecycle({
    tags: ["q3-review", "release-flow"] // (4)
  }), decided);

  const calls = (filter: Parameters<typeof registry.listInvocations>[0]) =>
    registry.listInvocations(filter);
  show("invocations, parent run-1", await calls({ parentInvocationId: "run-1" }), invoked);
  show("  root run-1", await calls({ rootInvocationId: "run-1" }), invoked); // (5)
  show("  childInvocationRef run-1.a", await calls({ childInvocationRef: "run-1.a" }), invoked);
  show("  tool_call, failed", await calls({ operation: "tool_call", status: "failed" }), invoked);
  show("  invocationId run-1.b", await calls({ invocationId: "run-1.b" }), invoked); // (6)
  return registry;
}

if (process.argv[1] === import.meta.filename) await main();
