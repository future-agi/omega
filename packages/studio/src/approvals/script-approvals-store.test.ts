// The script approval store: one first-wins decision, expiry finalized on read, a withdrawn record that stays withdrawn,
// `allowed` per caller, a hashed nonce, and one value-free audit event per final transition. Plain unit tests with an
// injected clock; no server and no script runs here.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { ApprovalActor, ScriptApprovalRegisterRequest } from "@omega/studio-protocol";
import {
  ScriptApprovalStore, scriptApprovalMayApprove, scriptApprovalNonceMatches, scriptApprovalRecord, scriptApprovalWaitResult, SCRIPT_APPROVAL_STORE_LIMIT,
  studioScriptApprovals
} from "./script-approvals.js";

const NONCE = "n".repeat(43);
const SHA = createHash("sha256").update("return 1 + 1", "utf8").digest("hex");
const request = (overrides: Partial<ScriptApprovalRegisterRequest> = {}): ScriptApprovalRegisterRequest => ({
  sessionId: "session-1", sessionNonce: NONCE, subjectSha256: SHA, ttlMs: 60_000,
  subject: { label: "Orchestration script · 12 bytes · 1 line", bytes: 12, lines: 1, text: "return 1 + 1" }, ...overrides
});
const ALICE = { id: "alice", actor: { kind: "user", display: "Alice", id: "user:alice" } satisfies ApprovalActor };
const BOB = { id: "bob", actor: { kind: "user", display: "Bob", id: "user:bob" } satisfies ApprovalActor };
const decision = (who: typeof ALICE, kind: "approve" | "deny", surface: "console" | "terminal" = "console") => ({
  decision: kind, ...(kind === "deny" ? { reason: "not this one" } : {}), actorId: who.id, actor: who.actor, surface
});
function fixture() {
  const clock = { ms: Date.parse("2026-11-30T10:00:00.000Z") };
  const store = new ScriptApprovalStore(() => new Date(clock.ms));
  return { clock, store };
}

describe("registering", () => {
  it("makes an osa- id, keeps the owner, and stores the nonce as its hash", () => {
    const { store } = fixture();
    const entry = store.register(ALICE, request());
    expect(entry.id).toMatch(/^osa-[a-z2-7]{16}$/);
    expect(entry.ownerId).toBe("alice");
    expect(JSON.stringify(entry)).not.toContain(NONCE);
    expect(scriptApprovalNonceMatches(entry, NONCE)).toBe(true);
    expect(scriptApprovalNonceMatches(entry, "m".repeat(43))).toBe(false);
  });
  it("drops the oldest final record at the limit, and refuses when every record waits", () => {
    const { store } = fixture();
    const owner = (index: number) => ({ id: `owner-${index % 40}`, actor: ALICE.actor });
    const first = store.register(owner(0), request());
    for (let index = 1; index < SCRIPT_APPROVAL_STORE_LIMIT; index += 1) store.register(owner(index), request());
    const second = store.list()[1]!;
    store.decide(second.id, decision(ALICE, "approve"));
    store.register(owner(3), request());
    expect(store.get(second.id)).toBeUndefined();
    expect(store.get(first.id)?.status).toBe("pending");
    expect(() => store.register(owner(4), request())).toThrow(expect.objectContaining({ status: 400 }));
    expect(store.get(first.id)?.status).toBe("pending");
    expect(store.audit().map(({ kind }) => kind)).toEqual(["approved"]);
  });
});

describe("the record each caller reads", () => {
  it("offers approve and deny to the owner, deny alone to another caller, and deny alone to everyone when the text is withheld", () => {
    const { store } = fixture();
    const entry = store.register(ALICE, request());
    expect(scriptApprovalRecord(entry, "alice", false).allowed).toEqual(["approve", "deny"]);
    expect(scriptApprovalRecord(entry, "bob", false).allowed).toEqual(["deny"]);
    expect(scriptApprovalRecord(entry, undefined, false).allowed).toEqual(["deny"]);
    expect(scriptApprovalRecord(entry, "bob", true).allowed).toEqual(["approve", "deny"]);
    const withheld = store.register(ALICE, request({ subject: { label: "Orchestration script · 99999 bytes · 9 lines", bytes: 99999, lines: 9, textWithheld: "too_large" } }));
    for (const who of ["alice", "bob"]) expect(scriptApprovalRecord(withheld, who, true).allowed).toEqual(["deny"]);
    expect(scriptApprovalMayApprove(withheld, "alice", true)).toBe(false);
  });
  it("is the orchestration-script record: sha, size, masked text, high risk, deny stops the run, no nonce", () => {
    const { store } = fixture();
    const record = scriptApprovalRecord(store.register(ALICE, request({ threadId: "thread-1" })), "alice", false);
    expect(record).toMatchObject({
      schema: "omega.approval/v1", runId: "session-1", threadId: "thread-1", kind: "orchestration-script", source: "chat", risk: "high", status: "pending",
      onDeny: "stop_run", whoMayDecide: { roles: ["runs:update"] }, subjectSha256: SHA,
      title: `Run the orchestration script (sha256 ${SHA.slice(0, 12)})`,
      subject: { label: "Orchestration script · 12 bytes · 1 line", bytes: 12, lines: 1, text: "return 1 + 1", script: { sha256: SHA, bytes: 12, lines: 1 } },
      times: { requestedAt: "2026-11-30T10:00:00.000Z", expiresAt: "2026-11-30T10:01:00.000Z" }
    });
    expect(JSON.stringify(record)).not.toContain(NONCE);
    expect(record.resolution).toBeUndefined();
  });
});

describe("the first decision wins", () => {
  it("settles once; the same decision again is a duplicate and a different one is a conflict that keeps the first", () => {
    const { store } = fixture();
    const { id } = store.register(ALICE, request());
    expect(store.decide(id, decision(ALICE, "approve", "terminal")).kind).toBe("decided");
    expect(store.decide(id, decision(BOB, "approve")).kind).toBe("duplicate");
    const conflict = store.decide(id, decision(BOB, "deny"));
    expect(conflict.kind).toBe("conflict");
    const held = store.get(id)!;
    expect(held.resolution).toMatchObject({ decision: "approve", surface: "terminal", actorId: "alice" });
    expect(scriptApprovalRecord(held, "alice", false).resolution).toMatchObject({ decision: "approve", surface: "terminal", actor: { display: "Alice", id: "user:alice" } });
  });
  it("answers a decide on an unknown id as missing", () => {
    expect(fixture().store.decide("osa-aaaaaaaaaaaaaaaa", decision(ALICE, "deny")).kind).toBe("missing");
  });
  it("wakes a wait as soon as the record is decided, and a wait for a final record answers at once", async () => {
    const { store } = fixture();
    const entry = store.register(ALICE, request());
    const waiting = store.settled(entry, 20_000);
    store.decide(entry.id, decision(ALICE, "deny"));
    await waiting;
    expect(scriptApprovalWaitResult(entry, NONCE)).toMatchObject({ approvalId: entry.id, sessionNonce: NONCE, subjectSha256: SHA, status: "resolved", resolution: { decision: "deny" } });
    await store.settled(entry, 20_000);
  });
  it("ends a wait when its signal aborts", async () => {
    const { store } = fixture();
    const entry = store.register(ALICE, request());
    const controller = new AbortController();
    const waiting = store.settled(entry, 20_000, controller.signal);
    controller.abort();
    await waiting;
    expect(entry.status).toBe("pending");
  });
});

describe("withdrawn and expired are final", () => {
  it("keeps a withdrawn record withdrawn: a later decide is refused, and a second withdraw changes nothing", () => {
    const { store } = fixture();
    const { id } = store.register(ALICE, request());
    expect(store.withdraw(id, "disconnected")?.withdrawn).toEqual({ reason: "disconnected" });
    expect(store.decide(id, decision(ALICE, "approve")).kind).toBe("withdrawn");
    expect(store.withdraw(id, "chat_ended")?.withdrawn).toEqual({ reason: "disconnected" });
    expect(store.get(id)?.status).toBe("withdrawn");
  });
  it("leaves a decided record as it is when the chat withdraws it", () => {
    const { store } = fixture();
    const { id } = store.register(ALICE, request());
    store.decide(id, decision(ALICE, "approve"));
    expect(store.withdraw(id, "chat_ended")?.status).toBe("resolved");
  });
  it("finalizes a record past its expiry on read as withdrawn, reason expired, and refuses a decide", () => {
    const { clock, store } = fixture();
    const { id } = store.register(ALICE, request({ ttlMs: 1000 }));
    clock.ms += 999;
    expect(store.get(id)?.status).toBe("pending");
    clock.ms += 1;
    expect(store.get(id)).toMatchObject({ status: "withdrawn", withdrawn: { reason: "expired" } });
    expect(store.decide(id, decision(ALICE, "approve")).kind).toBe("expired");
  });
  it("refuses a decide that arrives after the expiry even when nothing read the record first", () => {
    const { clock, store } = fixture();
    const { id } = store.register(ALICE, request({ ttlMs: 1000 }));
    clock.ms += 5000;
    expect(store.decide(id, decision(ALICE, "approve")).kind).toBe("expired");
    expect(store.audit().map((event) => event.kind)).toEqual(["expired"]);
  });
});

describe("the audit trail", () => {
  it("holds one value-free event per final transition, with the actor, surface, id and sha, and not the text or a reason", () => {
    const { clock, store } = fixture();
    const approved = store.register(ALICE, request());
    const denied = store.register(ALICE, request());
    const withdrawn = store.register(ALICE, request());
    const expired = store.register(ALICE, request({ ttlMs: 1000 }));
    store.decide(approved.id, decision(ALICE, "approve", "terminal"));
    store.decide(approved.id, decision(ALICE, "approve", "terminal"));
    store.decide(denied.id, decision(BOB, "deny"));
    store.withdraw(withdrawn.id, "cancelled");
    clock.ms += 2000;
    store.get(expired.id);
    const trail = store.audit();
    expect(trail.map(({ kind, approvalId, actorId, surface }) => ({ kind, approvalId, actorId, surface }))).toEqual([
      { kind: "approved", approvalId: approved.id, actorId: "alice", surface: "terminal" },
      { kind: "denied", approvalId: denied.id, actorId: "bob", surface: "console" },
      { kind: "withdrawn", approvalId: withdrawn.id, actorId: "alice", surface: "chat" },
      { kind: "expired", approvalId: expired.id, actorId: "server", surface: "server" }
    ]);
    for (const event of trail) {
      expect(event.subjectSha256).toBe(SHA);
      expect(Object.keys(event).sort()).toEqual(["actorId", "approvalId", "at", "kind", "subjectSha256", "surface"]);
    }
    expect(JSON.stringify(trail)).not.toContain("return 1");
    expect(JSON.stringify(trail)).not.toContain("not this one");
  });
});

describe("changes a stream shows", () => {
  it("emits requested, resolved and withdrawn once each, and stops after the listener is removed", () => {
    const { store } = fixture();
    const seen: string[] = [];
    const stop = store.subscribe((change) => seen.push(`${change.kind}:${change.entry.status}`));
    const a = store.register(ALICE, request());
    const b = store.register(ALICE, request());
    store.decide(a.id, decision(ALICE, "approve"));
    store.withdraw(b.id, "chat_ended");
    stop();
    store.register(ALICE, request());
    expect(seen).toEqual(["approval.requested:pending", "approval.requested:pending", "approval.resolved:resolved", "approval.withdrawn:withdrawn"]);
  });
});

describe("the store of a server", () => {
  it("is one per dev store, found from the state or the store itself", () => {
    const devStore = { clock: () => new Date(0) } as never;
    expect(studioScriptApprovals({ devStore })).toBe(studioScriptApprovals(devStore));
    expect(studioScriptApprovals({ devStore })).not.toBe(studioScriptApprovals({ clock: () => new Date(0) } as never));
  });
});
