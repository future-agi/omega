import { closeSync, fstatSync, fsyncSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createAgentProcessRef } from "./harness-os-contracts.js";
import { createSecretBroker } from "./harness-os/sandbox-secrets/broker.js";
import { runWithPersistenceSyncIoForTest } from "./harness-os/runtime/persistence.js";
import { InMemoryBrowserSessionProvider } from "./harness-os/agent-browser/in-memory-provider.js";
import { createAgentBrowserJsonlStateStore, createRecordingBrowserSessionProvider, type AgentBrowserStateRecord } from "./harness-os/agent-browser/state-store.js";

function capture(run: () => unknown): unknown {
  try { run(); return undefined; } catch (error) { return error; }
}
function isLatch(error: unknown): boolean {
  return error instanceof Error && error.message === "JSONL_STORE_INDETERMINATE";
}

it("JAF01 acknowledged broker revoke waits for file fsync and stays revoked on fresh enforcement", async () => {
  const root = mkdtempSync(join(tmpdir(), "omega-jsonl-revoke-ack-"));
  const file = join(root, "broker.jsonl");
  try {
    let sourceReads = 0;
    const open = () => createSecretBroker({ ledgerPath: file, idFactory: () => "fixture-grant", source: { get: () => { sourceReads += 1; return "nonsecret-fixture"; } } });
    const broker = open();
    const grant = broker.grant({ key: "JSONL_FIXTURE_KEY", scope: { kind: "workspace", workspaceId: "fixture-workspace" }, reason: "fixture" });
    const order: string[] = [];
    runWithPersistenceSyncIoForTest({ fsyncSync(fd) { fsyncSync(fd); order.push(fstatSync(fd).isFile() ? "file" : "directory"); } }, () => {
      expect(broker.revoke(grant.id), "the real revoke is acknowledged").toBe(true);
      order.push("ack");
    });
    expect(order.length === 2 && order[0] === "file" && order[1] === "ack", "file fsync completes before revoke acknowledgment on an existing ledger").toBe(true);
    const result = await open().resolveInjection({ id: "fixture-workspace" }, ["JSONL_FIXTURE_KEY"]);
    expect(result.injected.length === 0 && result.denied[0]?.reason === "revoked" && sourceReads === 0, "fresh enforcement never consults the source for an acknowledged revoked grant").toBe(true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it("JAF02 at-least-once broker revoke after real fsync failure cannot authorize on the failed instance", async () => {
  const root = mkdtempSync(join(tmpdir(), "omega-jsonl-revoke-fault-"));
  const file = join(root, "broker.jsonl");
  try {
    let sourceReads = 0;
    const open = () => createSecretBroker({ ledgerPath: file, idFactory: () => "fixture-grant", source: { get: () => { sourceReads += 1; return "nonsecret-fixture"; } } });
    const broker = open();
    broker.grant({ key: "JSONL_FIXTURE_KEY", scope: { kind: "workspace", workspaceId: "fixture-workspace" }, reason: "fixture" });
    let original: unknown;
    const error = runWithPersistenceSyncIoForTest({ fsyncSync(fd) { closeSync(fd); try { fsyncSync(fd); } catch (failure) { original = failure; throw failure; } } }, () => capture(() => broker.revoke("fixture-grant")));
    expect(original instanceof Error && error === original, "a real descriptor failure is propagated without wrapping").toBe(true);
    expect(broker.listGrants().length === 1, "the unacknowledged revoke is not published to the live grant view").toBe(true);
    const beforeRetry = readFileSync(file);
    expect(isLatch(capture(() => broker.revoke("fixture-grant"))), "same-instance revoke retry is fenced").toBe(true);
    let refused: unknown;
    try { await broker.resolveInjection({ id: "fixture-workspace" }, ["JSONL_FIXTURE_KEY"]); } catch (failure) { refused = failure; }
    expect(isLatch(refused) && sourceReads === 0, "a stale live grant cannot reach the source after an indeterminate append").toBe(true);
    expect(readFileSync(file).equals(beforeRetry), "neither retry nor injection modifies the indeterminate file").toBe(true);
    const result = await open().resolveInjection({ id: "fixture-workspace" }, ["JSONL_FIXTURE_KEY"]);
    expect(result.injected.length === 0 && result.denied[0]?.reason === "revoked" && sourceReads === 0, "fresh reconstruction enforces the complete unacknowledged revoke").toBe(true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it("JAF03 browser cannot reconcile an unacknowledged complete append into same-instance success", async () => {
  const root = mkdtempSync(join(tmpdir(), "omega-jsonl-browser-fence-"));
  const file = join(root, "browser.jsonl");
  try {
    const store = createAgentBrowserJsonlStateStore({ filePath: file });
    let fault = false;
    let original: unknown;
    // The real store is retained, including its optional mutation fence. Only the
    // existing persistence test seam changes descriptor state during append.
    const decorated = new Proxy(store, {
      get(target, property, receiver) {
        if (property !== "append") return Reflect.get(target, property, receiver);
        return (record: AgentBrowserStateRecord): void => {
          if (!fault) { target.append(record); return; }
          runWithPersistenceSyncIoForTest({ closeSync(fd) { closeSync(fd); try { closeSync(fd); } catch (error) { original = error; throw error; } } }, () => target.append(record));
        };
      }
    });
    const provider = createRecordingBrowserSessionProvider({ inner: new InMemoryBrowserSessionProvider(), stateStore: decorated });
    const session = await provider.openSession({ sessionId: "fixture-browser", agentRef: createAgentProcessRef({ id: "fixture-agent", kind: "agent" }) });
    fault = true;
    let thrown: unknown;
    try { await provider.act(session.id, { action: "read", sensitive: true }); } catch (error) { thrown = error; }
    fault = false;
    expect(original instanceof Error && thrown === original, "the real close failure follows a complete browser append and is propagated").toBe(true);
    expect(store.load().length === 2, "read access remains available for complete unacknowledged evidence").toBe(true);
    const bytes = readFileSync(file);
    let retried: unknown;
    try { await provider.act(session.id, { action: "read", sensitive: true }); } catch (error) { retried = error; }
    expect(isLatch(retried), "the recording wrapper cannot reconcile around the JSONL mutation fence").toBe(true);
    expect(readFileSync(file).equals(bytes), "the provider retry leaves durable history untouched").toBe(true);
    const reopened = createRecordingBrowserSessionProvider({ inner: new InMemoryBrowserSessionProvider(), stateStore: createAgentBrowserJsonlStateStore({ filePath: file }) });
    const restored = await reopened.getSession(session.id);
    expect(restored.summary.approvalsBlocked === 1 && restored.summary.approvalsGranted === 0, "fresh replay preserves the complete denial without fabricating authorization").toBe(true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
