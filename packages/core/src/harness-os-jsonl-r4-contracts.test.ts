import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { describe, expect, it } from "vitest";
import { createAgentProcessRef } from "./harness-os-contracts.js";
import { InMemoryBrowserSessionProvider } from "./harness-os/agent-browser/in-memory-provider.js";
import type { BrowserSessionProvider } from "./harness-os/agent-browser/provider.js";
import { createAgentBrowserJsonlStateStore, createRecordingBrowserSessionProvider } from "./harness-os/agent-browser/state-store.js";
import { createMachineJsonlStore } from "./harness-os/machine/jsonl-store.js";
import type { MachineRecord } from "./harness-os/machine/types.js";

async function temporary(run: (root: string) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "omega-jsonl-r4-"));
  try { await run(root); } finally { rmSync(root, { recursive: true, force: true }); }
}
function capture(run: () => unknown): unknown {
  try { run(); return undefined; } catch (error) { return error; }
}
async function captureAsync(run: () => Promise<unknown>): Promise<unknown> {
  try { await run(); return undefined; } catch (error) { return error; }
}
function codeIs(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}
function isLatch(error: unknown): boolean {
  return error instanceof Error && error.message === "JSONL_STORE_INDETERMINATE";
}
function machine(machineId: string, terminated = false): MachineRecord {
  return {
    protocol: "omega-machine/v1", machineId, driverKind: "fixture", isolationClass: "process",
    templateId: "template", region: "local", state: terminated ? "terminated" : "bound",
    desiredState: terminated ? "terminated" : "ready", tenantId: "tenant", boundAtMs: 1,
    createdAtMs: 1, updatedAtMs: terminated ? 2 : 1, ownershipNonce: "fixture-nonce"
  };
}
function line(record: MachineRecord): string { return `${JSON.stringify(record)}\n`; }

// All file fixtures use real constructors and filesystem state, with no patched fs exports.
describe("machine JSONL strict boot contract", () => {
  it("JMR01 refuses an interior unreadable line between valid machine records", async () => {
    await temporary(async (root) => {
      const filePath = join(root, "machines.jsonl");
      const bytes = `${line(machine("first"))}not-json\n${line(machine("second"))}`;
      writeFileSync(filePath, bytes);
      expect(codeIs(capture(() => createMachineJsonlStore({ filePath })), "corrupt_state"), "unreadable interior history refuses boot").toBe(true);
      expect(readFileSync(filePath, "utf8") === bytes, "refusing interior corruption does not rewrite acknowledged history").toBe(true);
    });
  });

  it("JMR02 repairs only a torn final line and reopens with the acknowledged records", async () => {
    await temporary(async (root) => {
      const filePath = join(root, "machines.jsonl");
      const record = machine("first");
      const live = createMachineJsonlStore({ filePath });
      live.upsert(record); live.close?.();
      const acknowledged = readFileSync(filePath);
      appendFileSync(filePath, '{"protocol":');
      const reopened = createMachineJsonlStore({ filePath });
      try {
        expect(isDeepStrictEqual(reopened.list(), [record]), "torn-tail repair retains acknowledged machine state").toBe(true);
        expect(readFileSync(filePath).equals(acknowledged), "only the incomplete final fragment is removed").toBe(true);
      } finally { reopened.close?.(); }
    });
  });

  it("JMR03 opens a clean file without changing its records or bytes", async () => {
    await temporary(async (root) => {
      const filePath = join(root, "machines.jsonl");
      const records = [machine("first"), machine("second")];
      const bytes = records.map(line).join("");
      writeFileSync(filePath, bytes);
      const store = createMachineJsonlStore({ filePath });
      try {
        expect(isDeepStrictEqual(store.list(), records), "clean machine records are preserved exactly").toBe(true);
        expect(readFileSync(filePath, "utf8") === bytes, "clean boot does not rewrite the file").toBe(true);
      } finally { store.close?.(); }
    });
  });

  it("JMR04 completes an unterminated valid final record without gluing the next append", async () => {
    await temporary(async (root) => {
      const filePath = join(root, "machines.jsonl");
      const first = machine("first"), second = machine("second");
      writeFileSync(filePath, JSON.stringify(first));
      const store = createMachineJsonlStore({ filePath });
      try {
        expect(isDeepStrictEqual(store.list(), [first]), "a complete final record is retained on boot").toBe(true);
        expect(readFileSync(filePath, "utf8") === line(first), "repair completes only the missing newline").toBe(true);
        store.upsert(second);
        expect(readFileSync(filePath, "utf8") === line(first) + line(second), "the next record has an independent line boundary").toBe(true);
      } finally { store.close?.(); }
      const reopened = createMachineJsonlStore({ filePath });
      try { expect(isDeepStrictEqual(reopened.list(), [first, second]), "both independent records survive replay").toBe(true); }
      finally { reopened.close?.(); }
    });
  });

  it("JMR05 keeps acknowledged updates and other machines across repeated reopen", async () => {
    await temporary(async (root) => {
      const filePath = join(root, "machines.jsonl");
      const first = machine("first"), second = machine("second"), terminated = machine("first", true);
      const live = createMachineJsonlStore({ filePath });
      try { live.upsert(first); live.upsert(second); live.upsert(terminated); }
      finally { live.close?.(); }
      const acknowledged = readFileSync(filePath);
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const reopened = createMachineJsonlStore({ filePath });
        try {
          expect(isDeepStrictEqual(reopened.list(), [terminated, second]), "last-write-wins replay retains all acknowledged machines").toBe(true);
          expect(readFileSync(filePath).equals(acknowledged), "reopening preserves the full acknowledged log").toBe(true);
        } finally { reopened.close?.(); }
      }
    });
  });
});

function withoutTakeover(): BrowserSessionProvider {
  const inner = new InMemoryBrowserSessionProvider();
  // Deliberately omit both optional capabilities; do not mutate provider prototypes.
  return {
    protocol: inner.protocol,
    openSession: (input) => inner.openSession(input),
    navigate: (id, input) => inner.navigate(id, input),
    act: (id, input) => inner.act(id, input),
    screenshot: (id, options) => inner.screenshot(id, options),
    readDom: (id, options) => inner.readDom(id, options),
    closeSession: (id, options) => inner.closeSession(id, options),
    getSession: (id) => inner.getSession(id),
    events: (id) => inner.events(id)
  };
}

it("JBR01 fences unsupported takeovers before capability checks after a real append error", async () => {
  await temporary(async (root) => {
    const filePath = join(root, "sessions.jsonl"), saved = join(root, "saved.jsonl");
    const stateStore = createAgentBrowserJsonlStateStore({ filePath });
    const provider = createRecordingBrowserSessionProvider({ inner: withoutTakeover(), stateStore });
    const input = { sessionId: "browser-fixture", agentRef: createAgentProcessRef({ id: "agent-fixture", kind: "agent" }) };
    const session = await provider.openSession(input);
    const takeovers = [
      () => provider.startTakeover!(session.id, { actor: "fixture-operator" }),
      () => provider.endTakeover!(session.id)
    ];
    for (const call of takeovers) {
      expect(codeIs(await captureAsync(call), "invalid_input"), "healthy unsupported takeover retains its capability error").toBe(true);
    }
    const acknowledged = readFileSync(filePath);
    renameSync(filePath, saved); mkdirSync(filePath);
    // Queue the unsupported calls behind the mutation that will fail: the fence is
    // checked inside serialization, not just before waiting for the prior operation.
    const failed = captureAsync(() => provider.act(session.id, { action: "read" }));
    const queued = takeovers.map(captureAsync);
    expect((await failed) instanceof Error, "a directory target causes a real append failure").toBe(true);
    for (const result of queued) {
      expect(isLatch(await result), "queued unsupported takeover sees the append fence before capability validation").toBe(true);
    }
    rmSync(filePath, { recursive: true }); renameSync(saved, filePath);
    for (const call of takeovers) {
      expect(isLatch(await captureAsync(call)), "unsupported takeover on the failed instance reports the fixed indeterminate error").toBe(true);
    }
    // Every explicit mutation entry, including invalid inputs, must prefer the fence.
    const mutations = [
      () => provider.openSession(input),
      () => provider.navigate("", { url: "" }),
      () => provider.act("", { action: "read" }),
      () => provider.screenshot(""),
      () => provider.readDom(""),
      () => provider.closeSession("")
    ];
    for (const call of mutations) {
      expect(isLatch(await captureAsync(call)), "every recording mutation checks the fence before validation").toBe(true);
    }
    expect(readFileSync(filePath).equals(acknowledged), "no fenced mutation changes the restored acknowledged log").toBe(true);
    const fresh = createRecordingBrowserSessionProvider({ inner: withoutTakeover(), stateStore: createAgentBrowserJsonlStateStore({ filePath }) });
    expect(codeIs(await captureAsync(() => fresh.startTakeover!(session.id, { actor: "fixture-operator" })), "invalid_input"), "a fresh healthy wrapper retains unsupported-capability semantics").toBe(true);
  });
});
