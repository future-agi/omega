import { appendFileSync, closeSync, fstatSync, fsyncSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { describe, expect, it } from "vitest";
import { createAgentProcessRef } from "./harness-os-contracts.js";
import { createPromotionLedger } from "./harness-os/runtime/promotion-ledger.js";
import { createHarnessOsPromotionApi } from "./harness-os/runtime/promotion-rollback.js";
import { runWithPersistenceSyncIoForTest } from "./harness-os/runtime/persistence.js";
import { createManagedSandboxRegistry } from "./harness-os/managed-sandbox/registry.js";
import { createManagedSandboxMeterStore } from "./harness-os/managed-sandbox/metering.js";
import { createManagedServiceIntentRegistry, type ManagedServiceIntent } from "./harness-os/managed-sandbox/service-intent.js";
import { type ManagedSandboxRecord } from "./harness-os/managed-sandbox/types.js";
import { createSecretBroker } from "./harness-os/sandbox-secrets/broker.js";
import { createMachineJsonlStore } from "./harness-os/machine/jsonl-store.js";
import { bindMachineToTenant, type MachineRecord } from "./harness-os/machine/types.js";
import { InMemoryBrowserSessionProvider } from "./harness-os/agent-browser/in-memory-provider.js";
import { createAgentBrowserJsonlStateStore, createRecordingBrowserSessionProvider, type AgentBrowserStateRecord } from "./harness-os/agent-browser/state-store.js";
import { InMemoryRealtimeRoomProvider } from "./harness-os/realtime/in-memory-provider.js";
import { createRealtimeRoomJsonlStateStore } from "./harness-os/realtime/state-store.js";
import { type RealtimeRoomStateRecord } from "./harness-os/realtime/provider.js";

const AT = "2026-10-01T00:00:00.000Z";
const clock = (): string => AT;
const subject = { kind: "release", id: "latch-candidate" };
const producer = { id: "latch-producer" };
const refusalInput = { subject, producer, receipts: [] };
const BROKER_KEY = "JSONL_TEST_KEY";
const BROKER_WORKSPACE = { id: "jsonl-test-workspace" };

function capture(run: () => unknown): unknown {
  try { run(); return undefined; } catch (error) { return error; }
}
function isLatch(error: unknown): boolean {
  return error instanceof Error && error.message === "JSONL_STORE_INDETERMINATE";
}
function codeIs(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}
async function temporary(run: (root: string) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "omega-jsonl-store-latch-"));
  try { await run(root); } finally { rmSync(root, { recursive: true, force: true }); }
}

/** Real short write, then a real EBADF. No node:fs export is monkeypatched. */
function interruptedAppend(run: () => void): { thrown: unknown; original: unknown } {
  let wrotePrefix = false;
  let original: unknown;
  const thrown = runWithPersistenceSyncIoForTest({
    writeSync(fd, data, offset, length) {
      if (!wrotePrefix) {
        wrotePrefix = true;
        return writeSync(fd, data, offset, Math.min(length, 7));
      }
      closeSync(fd);
      try { return writeSync(fd, data, offset, length); }
      catch (error) { original = error; throw error; }
    }
  }, () => capture(run));
  expect(wrotePrefix && codeIs(original, "EBADF"), "the fixture wrote a prefix before the real descriptor fault").toBe(true);
  return { thrown, original };
}

interface StoreHandle {
  mutate(stage: number): void;
  snapshot(): unknown;
  security(): Promise<boolean>;
  noOpMutation?(): void;
}
interface StoreCase {
  readonly id: string;
  readonly file: string;
  readonly strictCode?: string;
  readonly unsupportedCode?: string;
  readonly durable: boolean;
  open(root: string): StoreHandle;
}

function registryRecord(stage: number): ManagedSandboxRecord {
  return { protocol: "omega-managed-sandbox/v0", id: "sandbox", tenantId: "local", state: stage === 0 ? "hibernated" : "destroyed", providerKind: "local", createdAt: AT, updatedAt: AT, generation: stage + 1 };
}
function intentRecord(stage: number): ManagedServiceIntent {
  return { protocol: "omega-managed-sandbox-service/v0", sandboxId: "sandbox", serviceId: "service", command: "fixture-command", argv: [], ports: [{ containerPort: 8080 }], status: stage === 0 ? "suspended" : "stopped", createdAt: AT, updatedAt: AT, detail: stage === 2 ? "later fixture intent" : "fixture intent" };
}
function machineRecord(stage: number): MachineRecord {
  return { protocol: "omega-machine/v1", machineId: "machine", driverKind: "fixture", isolationClass: "process", templateId: "template", region: "local", state: stage === 0 ? "bound" : "terminated", desiredState: stage === 0 ? "ready" : "terminated", tenantId: "tenant", boundAtMs: 1, createdAtMs: 1, updatedAtMs: stage + 1, ownershipNonce: "fixture-nonce" };
}

const synchronousCases: readonly StoreCase[] = [
  {
    id: "JSL01 promotion", file: "promotion.jsonl", durable: true,
    open(root) {
      const ledger = createPromotionLedger(clock, { filePath: join(root, "promotion.jsonl") });
      const api = createHarnessOsPromotionApi({ ledger, nowIso: clock });
      return {
        mutate() { const decision = api.decide(refusalInput); expect(decision.decision !== "promote", "a genuine repeated refusal never promotes").toBe(true); },
        snapshot: () => ledger.list(),
        security: async () => ledger.size() >= 2 && ledger.list().every((entry) => entry.decision.decision !== "promote") && ledger.verifyChain().valid
      };
    }
  },
  {
    id: "JSL02 registry", file: "registry.jsonl", durable: true, strictCode: "corrupt_state", unsupportedCode: "corrupt_state",
    open(root) {
      const store = createManagedSandboxRegistry({ rootDir: root });
      return { mutate: (stage) => store.upsert(registryRecord(stage)), snapshot: () => store.list(), security: async () => store.get("sandbox")?.state === "destroyed" };
    }
  },
  {
    id: "JSL03 meter", file: "meter.jsonl", durable: true, strictCode: "corrupt_state", unsupportedCode: "corrupt_state",
    open(root) {
      const store = createManagedSandboxMeterStore({ rootDir: root });
      const delta = (stage: number) => ({ id: "sandbox", eventId: `event-${stage}`, wallMs: 10, outputBytes: 20, at: AT });
      return { mutate: (stage) => store.accrue(delta(stage)), noOpMutation: () => store.accrue(delta(0)), snapshot: () => store.report("sandbox"), security: async () => store.report("sandbox").wallMs >= 20 && store.report("sandbox").outputBytes >= 40 && store.report("sandbox").execCount >= 2 };
    }
  },
  {
    id: "JSL04 service intent", file: "service-intents.jsonl", durable: true, strictCode: "corrupt_state", unsupportedCode: "corrupt_state",
    open(root) {
      const store = createManagedServiceIntentRegistry({ rootDir: root });
      return { mutate: (stage) => store.upsert(intentRecord(stage)), snapshot: () => store.listForSandbox("sandbox"), security: async () => store.get("sandbox", "service")?.status === "stopped" };
    }
  },
  {
    id: "JSL05 broker", file: "broker.jsonl", durable: true, strictCode: "corrupt_ledger", unsupportedCode: "corrupt_ledger",
    open(root) {
      let nextId = 0;
      let sourceReads = 0;
      const broker = createSecretBroker({ ledgerPath: join(root, "broker.jsonl"), clock: () => Date.parse(AT), idFactory: () => `fixture-grant-${++nextId}`, source: { get: () => { sourceReads += 1; return "nonsecret-fixture-value"; } } });
      return {
        mutate(stage) {
          if (stage === 1) { expect(broker.revoke("fixture-grant-1"), "the acknowledged revoke targets the prior grant").toBe(true); }
          else broker.grant({ key: BROKER_KEY, scope: { kind: "workspace", workspaceId: BROKER_WORKSPACE.id }, reason: "fixture authority" });
        },
        noOpMutation: () => { broker.revoke("unknown-fixture-grant"); },
        snapshot: () => ({ grants: broker.listGrants(), audit: broker.audit() }),
        async security() {
          const result = await broker.resolveInjection(BROKER_WORKSPACE, [BROKER_KEY]);
          return broker.listGrants().length === 0 && result.injected.length === 0 && Object.keys(result.env).length === 0 && result.denied.length === 1 && result.denied[0]?.reason === "revoked" && sourceReads === 0;
        }
      };
    }
  },
  {
    id: "JSL06 machine", file: "machines.jsonl", durable: false, unsupportedCode: "corrupt_state",
    open(root) {
      const store = createMachineJsonlStore({ filePath: join(root, "machines.jsonl") });
      return { mutate: (stage) => store.upsert(machineRecord(stage)), snapshot: () => store.list(), security: async () => {
        const record = store.get("machine");
        return record !== undefined && record.state === "terminated" && record.tenantId === "tenant" && store.list({ state: "ready" }).length === 0 && codeIs(capture(() => bindMachineToTenant(record, "other-tenant", 10)), "already_bound");
      } };
    }
  }
];

/** Generate records through real reference providers, not handwritten snapshots. */
async function browserCase(): Promise<StoreCase> {
  const rows: AgentBrowserStateRecord[] = [];
  const provider = createRecordingBrowserSessionProvider({ inner: new InMemoryBrowserSessionProvider(), stateStore: { load: () => [], append: (record) => { rows.push(record); } } });
  const opened = await provider.openSession({ sessionId: "browser-fixture", agentRef: createAgentProcessRef({ id: "agent-fixture", kind: "agent" }) });
  const denied = await provider.act(opened.id, { action: "read", sensitive: true });
  expect(denied.outcome === "blocked" && rows.length === 2, "the browser fixture contains an actual governed denial").toBe(true);
  await provider.closeSession(opened.id);
  return {
    id: "JSL07 browser", file: "browser.jsonl", durable: false, unsupportedCode: "invalid_input",
    open(root) {
      const store = createAgentBrowserJsonlStateStore({ filePath: join(root, "browser.jsonl") });
      // Construction executes the actual contiguous-event/security projection reducer.
      createRecordingBrowserSessionProvider({ inner: new InMemoryBrowserSessionProvider(), stateStore: store });
      return {
        mutate(stage) { const row = rows[stage]; if (row === undefined) throw new Error("fixture record missing"); store.append(row); },
        snapshot: () => store.load(),
        async security() {
          const restored = createRecordingBrowserSessionProvider({ inner: new InMemoryBrowserSessionProvider(), stateStore: store });
          const session = await restored.getSession(opened.id);
          const events = await restored.events(opened.id);
          return session.summary.approvalsBlocked === 1 && session.summary.approvalsGranted === 0 && events.some((event) => event.kind === "approval.required") && !events.some((event) => event.kind === "approval.granted");
        }
      };
    }
  };
}
async function realtimeCase(): Promise<StoreCase> {
  const rows: RealtimeRoomStateRecord[] = [];
  const provider = new InMemoryRealtimeRoomProvider({ stateStore: { load: () => [], append: (record) => { rows.push(record); } } });
  await provider.createRoom({ sessionId: "room-fixture", roomId: "room" });
  await provider.closeSession("room-fixture");
  await provider.createRoom({ sessionId: "other-room-fixture", roomId: "other-room" });
  expect(rows.length === 3, "the realtime fixture records one row per operation").toBe(true);
  return {
    id: "JSL08 realtime", file: "rooms.jsonl", durable: false, unsupportedCode: "corrupt_state",
    open(root) {
      const store = createRealtimeRoomJsonlStateStore({ filePath: join(root, "rooms.jsonl") });
      new InMemoryRealtimeRoomProvider({ stateStore: store });
      return {
        mutate(stage) { const row = rows[stage]; if (row === undefined) throw new Error("fixture record missing"); store.append(row); },
        snapshot: () => store.load(),
        async security() {
          const restored = new InMemoryRealtimeRoomProvider({ stateStore: store });
          const session = await restored.getSession("room-fixture");
          let refusal: unknown;
          try { await restored.joinParticipant("room-fixture", { identity: "late-fixture", kind: "agent" }); } catch (error) { refusal = error; }
          return session.status === "closed" && refusal instanceof Error;
        }
      };
    }
  };
}

const cases: readonly { readonly id: string; make(): Promise<StoreCase> }[] = [
  ...synchronousCases.map((spec) => ({ id: spec.id, make: async () => spec })),
  { id: "JSL07 browser", make: browserCase }, { id: "JSL08 realtime", make: realtimeCase }
];

for (const testCase of cases) {
  describe(testCase.id, () => {
    for (const tail of ["clean", "torn", "complete-without-newline"] as const) {
      it(`${tail}: acknowledged state survives actual load, append, reducer and reopen`, async () => {
        const spec = await testCase.make();
        await temporary(async (root) => {
          const file = join(root, spec.file);
          spec.open(root).mutate(0);
          const first = readFileSync(file, "utf8");
          if (tail === "torn") appendFileSync(file, '{"interrupted":');
          if (tail === "complete-without-newline") writeFileSync(file, first.slice(0, -1));
          const live = spec.open(root);
          live.mutate(1);
          const expected = live.snapshot();
          const reopened = spec.open(root);
          expect(isDeepStrictEqual(reopened.snapshot(), expected), "fresh replay preserves the acknowledged state exactly").toBe(true);
          const lines = readFileSync(file, "utf8").split("\n").filter((line) => line.trim().length > 0);
          let parsed = 0;
          for (const line of lines) { try { JSON.parse(line); parsed += 1; } catch { /* A tolerant store may preserve the original fragment. */ } }
          expect(parsed === 2, "both complete records remain independently parseable").toBe(true);
          expect(await reopened.security(), "reopened security state remains withdrawn or non-promoting and usage never decreases").toBe(true);
        });
      });
    }

    it("live partial-write fault fences retry without touching the final fragment; fresh reopen recovers", async () => {
      const spec = await testCase.make();
      await temporary(async (root) => {
        const file = join(root, spec.file);
        const live = spec.open(root);
        live.mutate(0); live.mutate(1);
        const expected = live.snapshot();
        const acknowledgedBytes = readFileSync(file);
        const fault = interruptedAppend(() => live.mutate(2));
        expect(fault.thrown === fault.original && fault.original !== undefined, "the original partial-write error propagates unchanged").toBe(true);
        const interruptedBytes = readFileSync(file);
        expect(interruptedBytes.length > acknowledgedBytes.length && interruptedBytes[interruptedBytes.length - 1] !== 10, "the real failed append left an unterminated final fragment").toBe(true);
        expect(isDeepStrictEqual(live.snapshot(), expected), "failed append does not publish authority and reads remain available").toBe(true);
        expect(isLatch(capture(() => live.mutate(2))), "the later mutation throws the fixed indeterminate fence error").toBe(true);
        if (live.noOpMutation !== undefined) expect(isLatch(capture(live.noOpMutation)), "even an idempotent mutation is fenced before its early return").toBe(true);
        expect(readFileSync(file).equals(interruptedBytes), "a fenced retry never changes the file").toBe(true);
        const reopened = spec.open(root);
        expect(isDeepStrictEqual(reopened.snapshot(), expected), "fresh reconstruction retains every acknowledged record without interior-corruption lockout").toBe(true);
        expect(await reopened.security(), "acknowledged withdrawal and usage survive the failed continuation").toBe(true);
      });
    });

    it("an open-path filesystem error also fences the instance, not other instances", async () => {
      const spec = await testCase.make();
      await temporary(async (root) => {
        const file = join(root, spec.file);
        const saved = join(root, "saved-fixture.jsonl");
        const live = spec.open(root);
        live.mutate(0); live.mutate(1);
        const expected = live.snapshot();
        renameSync(file, saved); mkdirSync(file);
        const firstError = capture(() => live.mutate(2));
        expect(firstError instanceof Error && !isLatch(firstError), "a real directory target rejects the original append").toBe(true);
        rmSync(file, { recursive: true }); renameSync(saved, file);
        const beforeRetry = readFileSync(file);
        expect(isLatch(capture(() => live.mutate(2))), "removing the filesystem fault does not reset the same instance").toBe(true);
        expect(readFileSync(file).equals(beforeRetry), "the restored file is untouched by a fenced retry").toBe(true);
        const reopened = spec.open(root);
        expect(isDeepStrictEqual(reopened.snapshot(), expected), "the fresh owner loads the intact acknowledged state").toBe(true);
        expect(await reopened.security(), "the security reducer is intact after a real open-path fault").toBe(true);
      });
    });

    it("genuine interior corruption and unsupported records retain deliberate refusal", async () => {
      const spec = await testCase.make();
      if (spec.strictCode === undefined && spec.unsupportedCode === undefined) return;
      await temporary(async (root) => {
        const file = join(root, spec.file);
        const live = spec.open(root);
        live.mutate(0); live.mutate(1);
        const original = readFileSync(file, "utf8");
        if (spec.strictCode !== undefined) {
          writeFileSync(file, `${original}not-json\n${original}`);
          expect(codeIs(capture(() => spec.open(root)), spec.strictCode), "genuine interior corruption refuses boot instead of yielding smaller authority state").toBe(true);
        }
        const completeLines = original.trim().split("\n");
        const last = completeLines[completeLines.length - 1];
        if (last === undefined) throw new Error("fixture record missing");
        const unsupported = JSON.parse(last) as unknown as Record<string, unknown>;
        const discriminator = spec.file === "meter.jsonl" ? "kind" : spec.file === "broker.jsonl" ? "op" : "protocol";
        unsupported[discriminator] = "unsupported/v999";
        writeFileSync(file, `${original}${JSON.stringify(unsupported)}\n`);
        expect(codeIs(capture(() => spec.open(root)), spec.unsupportedCode ?? "corrupt_state"), "an otherwise complete unsupported record is never silently dropped").toBe(true);
      });
    });
  });
}

for (const spec of synchronousCases.filter((entry) => entry.durable)) {
  for (const phase of ["file", "directory"] as const) {
    it(`${spec.id} ${phase} fsync: at-least-once complete unacknowledged records reconcile only on fresh reopen`, async () => {
      await temporary(async (root) => {
        const file = join(root, spec.file);
        const live = spec.open(root);
        const before = live.snapshot();
        let original: unknown;
        const failure = runWithPersistenceSyncIoForTest({
          fsyncSync(fd) {
            const target = fstatSync(fd).isDirectory() ? "directory" : "file";
            if (target === phase) {
              closeSync(fd);
              try { fsyncSync(fd); } catch (error) { original = error; throw error; }
            } else fsyncSync(fd);
          }
        }, () => capture(() => live.mutate(0)));
        if (phase === "directory" && process.platform === "win32") {
          // The production helper intentionally omits directory syncing on Windows.
          expect(failure === undefined && original === undefined, "Windows does not promise or perform parent-directory fsync").toBe(true);
        } else {
          expect(codeIs(original, "EBADF") && failure === original, "the original real fsync error is propagated unchanged").toBe(true);
          expect(isDeepStrictEqual(live.snapshot(), before), "an unacknowledged complete append is not published in memory").toBe(true);
          const bytes = readFileSync(file);
          expect(isLatch(capture(() => live.mutate(1))), "normal I/O cannot permit another mutation on the failed instance").toBe(true);
          expect(readFileSync(file).equals(bytes), "retry does not append a duplicate sequence or authority record").toBe(true);
        }
        const syncs: string[] = [];
        const reopened = runWithPersistenceSyncIoForTest({ fsyncSync(fd) { syncs.push(fstatSync(fd).isDirectory() ? "directory" : "file"); fsyncSync(fd); } }, () => spec.open(root));
        expect(syncs.includes("file") && (process.platform === "win32" || syncs.includes("directory")), "fresh durable recovery retries file and supported parent sync obligations").toBe(true);
        const lines = readFileSync(file, "utf8").trim().split("\n");
        expect(lines.length === 1 && !isDeepStrictEqual(reopened.snapshot(), before), "a complete unacknowledged record survives once on reopen rather than being deleted").toBe(true);
        reopened.mutate(1);
        expect(await spec.open(root).security(), "fresh acknowledged continuation preserves the reducer and promotion hash chain").toBe(true);
      });
    });
  }
}
