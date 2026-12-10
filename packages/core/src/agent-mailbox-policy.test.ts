// F-L07-06: the agent mailbox session policy is enforced by both built-in stores, not just recorded.
// Each case runs against the in-memory store and the file store, through the public `@omega/core` surface.
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AgentMailboxGuardError,
  FileAgentMailboxStore,
  InMemoryAgentMailboxStore,
  createAgentMailboxDelivery,
  createAgentMailboxSession,
  type AgentMailboxSession,
  type AgentMailboxSessionPolicy,
  type AgentMailboxStore,
  type AgentMessageIntent
} from "./index.js";

const lead = { id: "agent:lead", kind: "agent" as const };
const worker = { id: "agent:worker", kind: "agent" as const };
const at = (time: string) => `2026-09-25T${time}:00.000Z`;

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const stores: ReadonlyArray<readonly [string, () => Promise<AgentMailboxStore>]> = [
  ["in-memory", async () => new InMemoryAgentMailboxStore()],
  ["file", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-mailbox-policy-"));
    dirs.push(dir);
    return new FileAgentMailboxStore(path.join(dir, "mailboxes.json"));
  }]
];

async function open(store: AgentMailboxStore, policy: AgentMailboxSessionPolicy) {
  return store.saveSession({
    objective: "Fix the flaky upload test",
    participants: [{ endpoint: lead, role: "main" }, { endpoint: worker, role: "worker" }],
    createdAt: at("09:00"),
    policy
  });
}

function send(store: AgentMailboxStore, sessionId: string, id: string, options: { intent?: AgentMessageIntent; requiresAck?: boolean; time?: string } = {}) {
  const time = options.time ?? at("09:00");
  return store.appendDelivery({
    id,
    sessionId,
    createdAt: time,
    ...(options.requiresAck !== undefined ? { requiresAck: options.requiresAck } : {}),
    message: { id: `msg-${id}`, timestamp: time, from: lead, to: worker, intent: options.intent ?? "delegation", content: id }
  });
}

async function guardError(promise: Promise<unknown>): Promise<AgentMailboxGuardError> {
  const caught = await promise.then(() => undefined, (error: unknown) => error);
  expect(caught).toBeInstanceOf(AgentMailboxGuardError);
  return caught as AgentMailboxGuardError;
}

describe.each(stores)("agent mailbox session policy is enforced (%s store)", (_name, makeStore) => {
  it("maxPendingDeliveries: refuses a delivery past the limit, counting only queued deliveries", async () => {
    const store = await makeStore();
    const session = await open(store, { maxPendingDeliveries: 1 });
    const first = await send(store, session.id, "task-1");
    const error = await guardError(send(store, session.id, "task-2"));
    expect(error.code).toBe("agent_mailbox_pending_limit");
    expect(error.details).toMatchObject({ sessionId: session.id, maxPendingDeliveries: 1, pending: 1 });
    expect(error.message).toContain("maxPendingDeliveries 1");
    expect((await store.listDeliveries({ sessionId: session.id })).map((d) => d.id)).toEqual(["task-1"]);
    // Re-appending the stored delivery is idempotent, not a second pending one.
    await expect(store.appendDelivery(first)).resolves.toMatchObject({ id: "task-1" });
    // A claimed delivery is no longer queued: the next one fits.
    await store.claimNextDelivery({ sessionId: session.id }, worker, { now: at("09:01") });
    await expect(send(store, session.id, "task-2")).resolves.toMatchObject({ id: "task-2", status: "queued" });
  });

  it("allowedIntentKinds: refuses a delivery whose intent is not listed", async () => {
    const store = await makeStore();
    const session = await open(store, { allowedIntentKinds: ["status"] });
    const error = await guardError(send(store, session.id, "task-1", { intent: "delegation" }));
    expect(error.code).toBe("agent_mailbox_intent_not_allowed");
    expect(error.details).toMatchObject({ sessionId: session.id, intent: "delegation", allowedIntentKinds: ["status"] });
    await expect(send(store, session.id, "status-1", { intent: "status" })).resolves.toMatchObject({ id: "status-1" });
    expect((await store.listDeliveries({ sessionId: session.id })).map((d) => d.id)).toEqual(["status-1"]);
  });

  it("defaultClaimLeaseMs: a claim without leaseMs holds for the policy's lease; an explicit leaseMs still wins", async () => {
    const store = await makeStore();
    const session = await open(store, { defaultClaimLeaseMs: 60_000 });
    await send(store, session.id, "task-1");
    await send(store, session.id, "task-2");
    const first = await store.claimNextDelivery({ sessionId: session.id }, worker, { now: at("09:01") });
    expect(first?.claimExpiresAt).toBe(at("09:02"));
    const second = await store.claimNextDelivery({ sessionId: session.id }, worker, { now: at("09:01"), leaseMs: 120_000 });
    expect(second?.claimExpiresAt).toBe(at("09:03"));
  });

  it("maxDeliveryAttempts: an expired claim at the limit is dead-lettered as failed, never handed out again", async () => {
    const store = await makeStore();
    const session = await open(store, { maxDeliveryAttempts: 1, defaultClaimLeaseMs: 60_000 });
    await send(store, session.id, "task-1");
    const first = await store.claimNextDelivery({ sessionId: session.id }, worker, { now: at("09:01") });
    expect(first).toMatchObject({ id: "task-1", attempts: 1 });
    const again = await store.claimNextDelivery({ sessionId: session.id }, worker, { now: at("09:05") });
    expect(again).toBeUndefined();
    const dead = await store.getDelivery("task-1");
    expect(dead).toMatchObject({
      status: "failed",
      attempts: 1,
      metadata: { deadLetter: { reason: "max_delivery_attempts", attempts: 1, maxDeliveryAttempts: 1, at: at("09:05"), lastClaimedBy: "agent:worker" } }
    });
    expect((await store.snapshot(session.id)).summary.failedCount).toBe(1);
  });

  it("requireAcknowledgement: closing or archiving waits for every owed acknowledgement; pausing does not", async () => {
    const store = await makeStore();
    const session = await open(store, { requireAcknowledgement: true });
    await send(store, session.id, "task-1");
    await send(store, session.id, "note-1", { requiresAck: false });
    const error = await guardError(store.closeSession(session.id, { updatedAt: at("09:02") }));
    expect(error.code).toBe("agent_mailbox_acknowledgements_owed");
    expect(error.details).toMatchObject({ sessionId: session.id, owed: ["task-1"] });
    await guardError(store.closeSession(session.id, { status: "archived", updatedAt: at("09:02") }));
    expect((await store.getSession(session.id))?.status).toBe("open");
    await expect(store.closeSession(session.id, { status: "paused", updatedAt: at("09:02") })).resolves.toMatchObject({ status: "paused" });
    const claimed = await store.claimNextDelivery({ sessionId: session.id, toId: worker.id }, worker, { now: at("09:03") });
    await store.acknowledgeDelivery(claimed!.id, { by: worker, status: "handled", at: at("09:04") });
    await expect(store.closeSession(session.id, { updatedAt: at("09:05") })).resolves.toMatchObject({ status: "closed" });
  });

  it("without requireAcknowledgement a session closes with deliveries unacknowledged", async () => {
    const store = await makeStore();
    const session = await open(store, { maxPendingDeliveries: 5 });
    await send(store, session.id, "task-1");
    await expect(store.closeSession(session.id, { updatedAt: at("09:02") })).resolves.toMatchObject({ status: "closed" });
  });
});

describe("agent mailbox session policy values", () => {
  it("refuses a policy value no store could enforce", () => {
    const input = { objective: "x", participants: [{ endpoint: lead, role: "main" as const }] };
    for (const policy of [
      { maxPendingDeliveries: -1 },
      { maxPendingDeliveries: 1.5 },
      { defaultClaimLeaseMs: 0 },
      { defaultClaimLeaseMs: Number.NaN },
      { maxDeliveryAttempts: 0 }
    ] satisfies AgentMailboxSessionPolicy[]) {
      expect(() => createAgentMailboxSession({ ...input, policy })).toThrow(RangeError);
    }
    expect(createAgentMailboxSession({ ...input, policy: { maxPendingDeliveries: 0, defaultClaimLeaseMs: 1, maxDeliveryAttempts: 1 } }).policy)
      .toEqual({ maxPendingDeliveries: 0, defaultClaimLeaseMs: 1, maxDeliveryAttempts: 1 });
  });
});

/** The store's fingerprint of a session: SHA-256 over its identity fields, keys sorted. */
function sessionFingerprint(session: AgentMailboxSession): string {
  const stable = (value: unknown): string => Array.isArray(value)
    ? `[${value.map(stable).join(",")}]`
    : typeof value === "object" && value !== null
      ? `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stable((value as Record<string, unknown>)[key])}`).join(",")}}`
      : JSON.stringify(value);
  const identity = { objective: session.objective, participants: session.participants, policy: session.policy, createdAt: session.createdAt };
  return createHash("sha256").update(stable(identity)).digest("hex");
}

/**
 * A session object holding `policy` as stored, with a fingerprint that matches it: what a hand-built object, or a
 * store file written before `createAgentMailboxSession` checked ranges (e32fc375 stored `maxDeliveryAttempts: 0`),
 * holds.
 */
function storedSession(policy: Record<string, unknown>): AgentMailboxSession {
  const valid = createAgentMailboxSession({
    id: "ambs-stored",
    objective: "Fix the flaky upload test",
    participants: [{ endpoint: lead, role: "main" }, { endpoint: worker, role: "worker" }],
    createdAt: at("09:00"),
    policy: { maxDeliveryAttempts: 1 }
  });
  expect(sessionFingerprint(valid)).toBe(valid.fingerprint);
  const stored = { ...valid, policy: policy as AgentMailboxSessionPolicy };
  return { ...stored, fingerprint: sessionFingerprint(stored) };
}

async function rejection(promise: Promise<unknown>): Promise<Error> {
  const caught = await promise.then(() => undefined, (error: unknown) => error);
  expect(caught).toBeInstanceOf(RangeError);
  return caught as Error;
}

describe("a stored policy number out of range is refused on load, never used", () => {
  const cases: ReadonlyArray<readonly [Record<string, unknown>, string]> = [
    [{ maxDeliveryAttempts: 0 }, "maxDeliveryAttempts must be an integer of at least 1, got 0"],
    [{ defaultClaimLeaseMs: 0 }, "defaultClaimLeaseMs must be an integer of at least 1, got 0"],
    [{ maxPendingDeliveries: -1 }, "maxPendingDeliveries must be an integer of at least 0, got -1"],
    [{ maxDeliveryAttempts: 1.5 }, "maxDeliveryAttempts must be an integer of at least 1, got 1.5"],
    [{ maxDeliveryAttempts: "3" }, 'maxDeliveryAttempts must be an integer of at least 1, got "3"']
  ];

  for (const [policy, reason] of cases) {
    it(`saveSession refuses a session object whose policy has ${JSON.stringify(policy)} (in-memory store)`, async () => {
      const store = new InMemoryAgentMailboxStore();
      const error = await rejection(store.saveSession(storedSession(policy)));
      expect(error.message).toBe(`Agent mailbox session ambs-stored was refused on load: its stored policy ${reason}.`);
      expect(await store.getSession("ambs-stored")).toBeUndefined();
    });
  }

  it("FileAgentMailboxStore refuses a store file whose session has maxDeliveryAttempts 0 on every read, and leaves the file as it was", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-mailbox-policy-stored-"));
    dirs.push(dir);
    const file = path.join(dir, "mailboxes.json");
    const delivery = createAgentMailboxDelivery({
      id: "task-1",
      sessionId: "ambs-stored",
      createdAt: at("09:00"),
      message: { id: "msg-task-1", timestamp: at("09:00"), from: lead, to: worker, intent: "delegation", content: "task-1" }
    });
    const text = `${JSON.stringify({ version: 1, sessions: [storedSession({ maxDeliveryAttempts: 0 })], deliveries: [delivery] }, null, 2)}\n`;
    await writeFile(file, text, "utf8");
    const store = new FileAgentMailboxStore(file);
    const reason = "Agent mailbox session ambs-stored was refused on load: its stored policy maxDeliveryAttempts must be an integer of at least 1, got 0.";
    expect((await rejection(store.getSession("ambs-stored"))).message).toBe(reason);
    // Used, maxDeliveryAttempts 0 would dead-letter task-1 on its first claim.
    expect((await rejection(store.claimNextDelivery({ sessionId: "ambs-stored" }, worker, { now: at("09:01") }))).message).toBe(reason);
    expect((await rejection(store.listSessions())).message).toBe(reason);
    expect(await readFile(file, "utf8")).toBe(text);
  });

  // The remedy the docs, the CHANGELOG and the changeset give: editing the number is not enough, because the policy is
  // part of the session's fingerprint; removing the session and its deliveries loads the file again.
  it("editing the stored number fails the fingerprint check; removing the session and its deliveries loads the file again", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-mailbox-policy-remedy-"));
    dirs.push(dir);
    const file = path.join(dir, "mailboxes.json");
    const other = createAgentMailboxSession({ id: "ambs-other", objective: "Review the release notes", participants: [{ endpoint: lead, role: "main" }], createdAt: at("09:00") });
    const delivery = createAgentMailboxDelivery({
      id: "task-1",
      sessionId: "ambs-stored",
      createdAt: at("09:00"),
      message: { id: "msg-task-1", timestamp: at("09:00"), from: lead, to: worker, intent: "delegation", content: "task-1" }
    });
    const write = (sessions: readonly AgentMailboxSession[], deliveries: readonly unknown[]) =>
      writeFile(file, `${JSON.stringify({ version: 1, sessions, deliveries }, null, 2)}\n`, "utf8");
    const store = new FileAgentMailboxStore(file);
    const stored = storedSession({ maxDeliveryAttempts: 0 });
    await write([stored, other], [delivery]);
    // One refused session makes every call on the file throw, even a call about another session.
    expect((await rejection(store.getSession("ambs-other"))).message)
      .toBe("Agent mailbox session ambs-stored was refused on load: its stored policy maxDeliveryAttempts must be an integer of at least 1, got 0.");
    await write([{ ...stored, policy: { maxDeliveryAttempts: 1 } }, other], [delivery]);
    await expect(store.getSession("ambs-other")).rejects.toThrow(new Error("Agent mailbox session fingerprint mismatch for ambs-stored."));
    await write([other], []);
    expect((await store.listSessions()).map((session) => session.id)).toEqual(["ambs-other"]);
  });
});


// F7-R2: an inherited pause cannot make the default close bypass owed acknowledgements.
describe.each(stores)("F7-R2 mailbox close status (%s)", (_name, makeStore) => {
  it.each(["value", "accessor"] as const)("ignores Object.prototype.status (%s)", async (mode) => {
    const store = await makeStore();
    const session = await open(store, { requireAcknowledgement: true });
    await send(store, session.id, "f7-task");
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, "status");
    let reads = 0;
    let caught: unknown;
    try {
      Object.defineProperty(Object.prototype, "status", mode === "value"
        ? { configurable: true, writable: true, value: "paused" }
        : { configurable: true, get: () => { reads += 1; return "paused"; } });
      caught = await store.closeSession(session.id, { updatedAt: at("09:02") }).then(() => undefined, (error: unknown) => error);
    } finally {
      if (previous === undefined) Reflect.deleteProperty(Object.prototype, "status");
      else Object.defineProperty(Object.prototype, "status", previous);
    }
    expect(caught).toBeInstanceOf(AgentMailboxGuardError);
    expect((caught as AgentMailboxGuardError).code).toBe("agent_mailbox_acknowledgements_owed");
    expect((await store.getSession(session.id))?.status).toBe("open");
    expect(reads).toBe(0);
    await expect(store.closeSession(session.id, { status: "paused", updatedAt: at("09:03") })).resolves.toMatchObject({ status: "paused" });
  });
});
