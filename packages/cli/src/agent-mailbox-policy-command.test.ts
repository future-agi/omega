// F-L07-06, CLI half: each session-policy flag of `omega agent-mailbox open` changes what the mailbox does,
// end to end on a real file store (the same store the command writes), and `--help` lists every policy flag.
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileAgentMailboxStore } from "@omega/core";
import { agentMailboxCommand } from "./agent-mailbox-command.js";
import { prepareCodeWorkerMailboxBridge } from "./code-worker-mailbox-bridge.js";
import { delegatedWorkInteractiveTurnDefaultIntent } from "./delegated-work-mailbox-events.js";

const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function run(args: string[]): Promise<{ code: number; out: string }> {
  let out = "";
  vi.spyOn(process.stdout, "write").mockImplementation(((c: unknown) => { out += String(c); return true; }) as typeof process.stdout.write);
  try {
    return { code: await agentMailboxCommand(args), out };
  } finally {
    vi.restoreAllMocks();
  }
}
const json = async (args: string[]) => JSON.parse((await run([...args, "--json"])).out);
const at = (time: string) => `2026-09-25T${time}:00.000Z`;

/** Opens session `s1` with the given policy flags; returns the `--store` args. */
async function open(policyFlags: string[]): Promise<string[]> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-mailbox-policy-cli-"));
  dirs.push(dir);
  const s = ["--store", path.join(dir, "m.json")];
  await run(["open", "--session-id", "s1", "--objective", "Fix the flaky upload test", "--worker", "agent:worker", "--created-at", at("09:00"), ...policyFlags, ...s]);
  return s;
}
const send = (s: string[], id: string, intent = "delegation") =>
  ["send", "s1", "--from", "agent:main", "--to", "agent:worker", "--intent", intent, "--content", id, "--delivery-id", id, "--created-at", at("09:00"), ...s];
const deliveryIds = async (s: string[]) =>
  (await json(["deliveries", "--session-id", "s1", ...s])).deliveries.map((d: { id: string }) => d.id);

describe("omega agent-mailbox open: the session policy flags are enforced", () => {
  it("--max-pending 1: a second queued delivery is refused and not stored", async () => {
    const s = await open(["--max-pending", "1"]);
    expect((await json(["get", "s1", ...s])).snapshot.session.policy).toEqual({ maxPendingDeliveries: 1 });
    await run(send(s, "task-1"));
    await expect(agentMailboxCommand(send(s, "task-2"))).rejects.toMatchObject({
      name: "AgentMailboxGuardError",
      code: "agent_mailbox_pending_limit",
      message: expect.stringContaining("maxPendingDeliveries 1")
    });
    expect(await deliveryIds(s)).toEqual(["task-1"]);
  });

  it("--allowed-intent status: a delegation is refused, a status is queued", async () => {
    const s = await open(["--allowed-intent", "status", "--allowed-intent", "response"]);
    await expect(agentMailboxCommand(send(s, "task-1", "delegation"))).rejects.toMatchObject({
      code: "agent_mailbox_intent_not_allowed",
      message: expect.stringContaining("allows only status, response intents")
    });
    await run(send(s, "status-1", "status"));
    expect(await deliveryIds(s)).toEqual(["status-1"]);
  });

  it("--claim-lease-ms 60000: a claim without --lease-ms holds one minute; --lease-ms still wins", async () => {
    const s = await open(["--claim-lease-ms", "60000"]);
    await run(send(s, "task-1"));
    await run(send(s, "task-2"));
    const first = await json(["claim", "s1", "--to", "agent:worker", "--now", at("09:01"), ...s]);
    expect(first.delivery).toMatchObject({ id: "task-1", claimExpiresAt: at("09:02") });
    const second = await json(["claim", "s1", "--to", "agent:worker", "--lease-ms", "120000", "--now", at("09:01"), ...s]);
    expect(second.delivery).toMatchObject({ id: "task-2", claimExpiresAt: at("09:03") });
  });

  it("--max-attempts 1: after its one claim expires the delivery is dead-lettered, not claimed again", async () => {
    const s = await open(["--max-attempts", "1", "--claim-lease-ms", "60000"]);
    await run(send(s, "task-1"));
    expect((await json(["claim", "s1", "--to", "agent:worker", "--now", at("09:01"), ...s])).delivery).toMatchObject({ attempts: 1 });
    const again = await run(["claim", "s1", "--to", "agent:worker", "--now", at("09:05"), "--check", ...s]);
    expect(again.code).toBe(1);
    expect(again.out).toMatch(/No claimable mailbox delivery for agent:worker in s1/);
    expect((await json(["delivery", "task-1", ...s])).delivery).toMatchObject({
      status: "failed",
      attempts: 1,
      metadata: { deadLetter: { reason: "max_delivery_attempts", attempts: 1, maxDeliveryAttempts: 1 } }
    });
  });

  it("--require-ack: close waits for the acknowledgement; --no-require-ack does not", async () => {
    const s = await open(["--require-ack"]);
    await run(send(s, "task-1"));
    await expect(agentMailboxCommand(["close", "s1", ...s])).rejects.toMatchObject({
      code: "agent_mailbox_acknowledgements_owed",
      message: expect.stringContaining("task-1")
    });
    expect((await json(["get", "s1", ...s])).snapshot.session.status).toBe("open");
    await run(["claim", "s1", "--to", "agent:worker", ...s]);
    await run(["ack", "task-1", "--by", "agent:worker", "--status", "handled", ...s]);
    expect((await json(["close", "s1", ...s])).session.status).toBe("closed");

    const waived = await open(["--no-require-ack"]);
    await run(send(waived, "task-1"));
    expect((await json(["close", "s1", ...waived])).session.status).toBe("closed");
  });

  // Lead ruling 174b: a store file whose session holds a policy number out of range (written before the range check,
  // or by hand) is refused on load with the reason, never used: maxDeliveryAttempts 0 would dead-letter every claim.
  it("a store file whose session holds --max-attempts 0 is refused on load, naming the session, the field and the value", async () => {
    const s = await open(["--max-attempts", "1"]);
    await run(send(s, "task-1"));
    const file = s[1]!;
    const stored = JSON.parse(await readFile(file, "utf8")) as { sessions: Record<string, unknown>[] };
    const session = stored.sessions[0]!;
    const stable = (value: unknown): string => Array.isArray(value)
      ? `[${value.map(stable).join(",")}]`
      : typeof value === "object" && value !== null
        ? `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stable((value as Record<string, unknown>)[key])}`).join(",")}}`
        : JSON.stringify(value);
    const fingerprint = (item: Record<string, unknown>) =>
      createHash("sha256").update(stable({ objective: item.objective, participants: item.participants, policy: item.policy, createdAt: item.createdAt })).digest("hex");
    expect(fingerprint(session)).toBe(session.fingerprint);
    session.policy = { maxDeliveryAttempts: 0 };
    session.fingerprint = fingerprint(session);
    const text = `${JSON.stringify(stored, null, 2)}\n`;
    await writeFile(file, text, "utf8");
    const reason = "Agent mailbox session s1 was refused on load: its stored policy maxDeliveryAttempts must be an integer of at least 1, got 0.";
    await expect(agentMailboxCommand(["claim", "s1", "--to", "agent:worker", "--now", at("09:01"), ...s])).rejects.toMatchObject({ name: "RangeError", message: reason });
    await expect(agentMailboxCommand(["get", "s1", ...s])).rejects.toMatchObject({ name: "RangeError", message: reason });
    expect(await readFile(file, "utf8")).toBe(text);
  });

  it("help lists every policy flag of open", async () => {
    const help = (await run(["help"])).out;
    for (const flag of ["--max-pending", "--require-ack", "--no-require-ack", "--claim-lease-ms", "--max-attempts", "--allowed-intent", "--policy-metadata-json"]) {
      expect(help).toContain(flag);
    }
  });
});

describe("omega delegated-work dispatch-plan: the same policy flags reach the dispatch session and are enforced", () => {
  async function dispatch(args: string[]): Promise<{ code: number; out: string }> {
    let out = "";
    vi.spyOn(process.stdout, "write").mockImplementation(((c: unknown) => { out += String(c); return true; }) as typeof process.stdout.write);
    try {
      const { delegatedWork } = await import("./index.js");
      return { code: await delegatedWork(args), out };
    } finally {
      vi.restoreAllMocks();
    }
  }

  it("--allowed-intent status refuses the plan's delegations; the other flags set the session policy over the plan's", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-dispatch-policy-cli-"));
    dirs.push(dir);
    const planPath = path.join(dir, "plan.json");
    await writeFile(planPath, `${JSON.stringify({
      protocol: "omega-delegated-work-dispatch-plan/v0",
      id: "policy-plan",
      sessionId: "policy-session",
      objective: "Two lanes under a session policy.",
      from: "agent:main",
      policy: { maxPendingDeliveries: 9, metadata: { from: "plan" } },
      workItems: [
        { id: "lane-1", to: "agent:w1", content: "Lane one." },
        { id: "lane-2", to: "agent:w2", content: "Lane two." }
      ]
    }, null, 2)}\n`, "utf8");
    const stores = ["--mailbox-store", path.join(dir, "m.json"), "--store", path.join(dir, "dw.json")];

    await expect(dispatch(["dispatch-plan", planPath, ...stores, "--allowed-intent", "status", "--json"])).rejects.toMatchObject({
      code: "agent_mailbox_intent_not_allowed"
    });

    const second = ["--mailbox-store", path.join(dir, "m2.json"), "--store", path.join(dir, "dw2.json")];
    const ok = await dispatch(["dispatch-plan", planPath, ...second, "--max-pending", "2", "--claim-lease-ms", "60000", "--max-attempts", "2", "--require-ack", "--json"]);
    expect(ok.code).toBe(0);
    expect(JSON.parse(ok.out).session.policy).toEqual({
      maxPendingDeliveries: 2,
      requireAcknowledgement: true,
      defaultClaimLeaseMs: 60000,
      maxDeliveryAttempts: 2,
      metadata: { from: "plan" }
    });
    await expect(agentMailboxCommand(["close", "policy-session", "--store", path.join(dir, "m2.json")])).rejects.toMatchObject({
      code: "agent_mailbox_acknowledgements_owed"
    });
  }, 60_000);

  // Verify MEDIUM-3: dispatch-run takes the same flags. Refused at dispatch, so no lane and no adapter is reached.
  it("dispatch-run --allowed-intent status refuses the plan's delegations before any lane runs", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-dispatch-run-policy-cli-"));
    dirs.push(dir);
    const planPath = path.join(dir, "plan.json");
    await writeFile(planPath, `${JSON.stringify({
      protocol: "omega-delegated-work-dispatch-plan/v0",
      id: "run-policy-plan",
      sessionId: "run-policy-session",
      objective: "One lane under a session policy.",
      from: "agent:main",
      workItems: [{ id: "lane-1", to: "agent:w1", content: "Lane one." }]
    }, null, 2)}\n`, "utf8");
    const mailboxStore = path.join(dir, "m.json");
    const stores = ["--mailbox-store", mailboxStore, "--store", path.join(dir, "dw.json")];
    await expect(dispatch(["dispatch-run", planPath, ...stores, "--adapter-id", "no-such-adapter", "--allowed-intent", "status", "--json"])).rejects.toMatchObject({
      code: "agent_mailbox_intent_not_allowed"
    });
    const listed = JSON.parse((await run(["deliveries", "--session-id", "run-policy-session", "--store", mailboxStore, "--json"])).out);
    expect(listed.deliveries).toEqual([]);
  }, 60_000);
});

// Verify MEDIUM-4: the policy of a session the CLI opens itself is now enforced, so it must admit every intent the
// CLI's own worker turns send into it (review, control and event turns are approval, context and event).
describe("a code-worker chat session the CLI opens admits every intent the CLI's own worker turns send", () => {
  it("each turn kind's intent is queued, not refused", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-code-worker-intents-cli-"));
    dirs.push(dir);
    const storePath = path.join(dir, "m.json");
    const bridge = await prepareCodeWorkerMailboxBridge(["--mailbox-store", storePath], {
      now: at("09:00"), task: "Fix the flaky upload test.", agentId: "code-worker", providerId: "mock", sandboxRoot: dir
    });
    const store = new FileAgentMailboxStore(storePath);
    const kinds: Parameters<typeof delegatedWorkInteractiveTurnDefaultIntent>[0][] = ["delegation", "progress", "question", "answer", "result", "review", "control", "event"];
    for (const kind of kinds) {
      const intent = delegatedWorkInteractiveTurnDefaultIntent(kind);
      const delivery = await store.appendDelivery({ sessionId: bridge!.session.id, requiresAck: false, message: { from: bridge!.worker, to: bridge!.main, intent, content: `${kind} turn` } });
      expect(delivery.message.intent).toBe(intent);
    }
  });
});
