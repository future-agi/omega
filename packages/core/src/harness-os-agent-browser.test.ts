import { describe, expect, it } from "vitest";
import {
  AgentBrowserError,
  OMEGA_AGENT_BROWSER_EVENT_PROTOCOL,
  OMEGA_AGENT_BROWSER_PROVIDER_PROTOCOL,
  classifyBrowserNavigateRisk,
  createInMemoryBrowserArtifactSink,
  isAgentBrowserError,
  runBrowserSessionConformance
} from "./harness-os-agent-browser.js";
import type {
  BrowserApprovalRequest,
  BrowserEvent,
  BrowserSessionProvider,
  InMemoryBrowserArtifactSink
} from "./harness-os-agent-browser.js";
import { InMemoryBrowserSessionProvider } from "./harness-os/agent-browser/in-memory-provider.js";
import { createAgentProcessRef } from "./harness-os-contracts.js";

function deterministicIdFactory(): (prefix: string) => string {
  const counters = new Map<string, number>();
  return (prefix: string) => {
    const next = (counters.get(prefix) ?? 0) + 1;
    counters.set(prefix, next);
    return `${prefix}-${next}`;
  };
}

function deterministicClock(): () => number {
  let tick = 0;
  return () => 1_700_000_000_000 + ++tick * 1000;
}

const AGENT = createAgentProcessRef({ id: "agent-1", kind: "agent", agentId: "a-1", agentName: "tester" });

function provider(
  overrides: Partial<ConstructorParameters<typeof InMemoryBrowserSessionProvider>[0]> = {}
): InMemoryBrowserSessionProvider {
  return new InMemoryBrowserSessionProvider({
    clock: deterministicClock(),
    idFactory: deterministicIdFactory(),
    ...overrides
  });
}

async function expectBrowserError(action: () => Promise<unknown>, code: AgentBrowserError["code"]): Promise<void> {
  try {
    await action();
    throw new Error(`expected AgentBrowserError(${code}) but nothing threw`);
  } catch (error) {
    if (!isAgentBrowserError(error)) {
      throw error;
    }
    expect(error.code).toBe(code);
  }
}

describe("agent browser conformance", () => {
  it("drives the full happy path + fail-closed gate green on the in-memory provider", async () => {
    const report = await runBrowserSessionConformance(provider());
    expect(report.ok).toBe(true);
    expect(report.failedStep).toBeUndefined();
    expect(report.protocol).toBe(OMEGA_AGENT_BROWSER_PROVIDER_PROTOCOL);
    expect(report.screenshotRef?.kind).toBe("image");
    expect(report.domRef?.kind).toBe("snapshot");
    expect(report.receipt?.status).toBe("passed");
    // navigations=1 (safe only), the blocked navigation did not count.
    expect(report.summary).toMatchObject({
      navigations: 1,
      actions: 4,
      screenshots: 1,
      domReads: 1,
      approvalsRequired: 1,
      approvalsGranted: 0,
      approvalsBlocked: 1,
      errors: 0
    });
    // Every step is present and green.
    expect(report.steps.every((step) => step.ok)).toBe(true);
    expect(report.steps.map((step) => step.step)).toContain("navigate.blocked");
  });

  it("is deterministic: two scripted drives replay identical event logs", async () => {
    const runOnce = async (): Promise<BrowserEvent[]> => {
      const p = provider();
      const s = await p.openSession({ agentRef: AGENT, task: "t" });
      await p.navigate(s.id, { url: "https://example.com/a" });
      await p.act(s.id, { action: "read" });
      await p.screenshot(s.id);
      await p.readDom(s.id);
      await p.closeSession(s.id, { reason: "done" });
      return [...(await p.events(s.id))];
    };
    expect(await runOnce()).toEqual(await runOnce());
  });
});

describe("agent browser governance gate", () => {
  it("blocks a flagged domain fail-closed (no approver), unchanged currentUrl, approval.required emitted", async () => {
    const p = provider({ governance: { flaggedDomains: ["blocked.example"] } });
    const s = await p.openSession({ agentRef: AGENT });
    await p.navigate(s.id, { url: "https://safe.example/home" });
    const blocked = await p.navigate(s.id, { url: "https://app.blocked.example/x" });

    expect(blocked.outcome).toBe("blocked");
    expect(blocked.approval.required).toBe(true);
    expect(blocked.approval.granted).toBe(false);
    expect(blocked.currentUrl).toBe("https://safe.example/home"); // unchanged
    expect(blocked.event.kind).toBe("approval.required");

    const events = await p.events(s.id);
    expect(events.filter((e) => e.kind === "approval.required")).toHaveLength(1);
    expect(events.filter((e) => e.kind === "navigate")).toHaveLength(1); // only the safe one
    const snapshot = await p.getSession(s.id);
    expect(snapshot.currentUrl).toBe("https://safe.example/home");
  });

  it("lets an approver grant a risky navigation: approval.required + approval.granted, then navigates", async () => {
    const seen: BrowserApprovalRequest[] = [];
    const p = provider({
      governance: {
        flaggedDomains: ["blocked.example"],
        approver: (request) => {
          seen.push(request);
          return { approved: true, approver: "human-1", reason: "reviewed" };
        }
      }
    });
    const s = await p.openSession({ agentRef: AGENT });
    const granted = await p.navigate(s.id, { url: "https://app.blocked.example/x" });

    expect(granted.outcome).toBe("ok");
    expect(granted.currentUrl).toBe("https://app.blocked.example/x");
    expect(granted.approval).toMatchObject({ required: true, granted: true, approver: "human-1" });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.operation).toBe("navigate");
    expect(seen[0]?.reasons.some((r) => r.includes("flagged domain"))).toBe(true);

    const events = await p.events(s.id);
    expect(events.filter((e) => e.kind === "approval.required")).toHaveLength(1);
    expect(events.filter((e) => e.kind === "approval.granted")).toHaveLength(1);
    expect(events.filter((e) => e.kind === "navigate")).toHaveLength(1);
  });

  it("reads an approver's yes or no in words, and refuses what is neither", async () => {
    const answered = async (approved: unknown) => {
      const p = provider({ governance: { flaggedDomains: ["blocked.example"], approver: () => ({ approved, reason: "from a form" }) as never } });
      const s = await p.openSession({ agentRef: AGENT });
      return p.navigate(s.id, { url: "https://app.blocked.example/x" });
    };
    for (const no of ["false", "no", "", 0, undefined, "later", {}]) {
      expect((await answered(no)).outcome, JSON.stringify(no)).toBe("blocked");
    }
    for (const yes of [true, "yes", "true", 1]) {
      expect((await answered(yes)).outcome, JSON.stringify(yes)).toBe("ok");
    }
    expect((await answered("later")).approval).toMatchObject({
      granted: false,
      decisionReason: "The approver answered neither yes nor no, so the operation does not run. Return approved: true or approved: false. The approver's reason: from a form"
    });
  });

  it("gates a sensitive act fail-closed and never logs raw typed text", async () => {
    const p = provider();
    const s = await p.openSession({ agentRef: AGENT });
    await p.navigate(s.id, { url: "https://safe.example/login" });
    const typed = await p.act(s.id, { action: "type", selector: "#pw", text: "hunter2", sensitive: true });

    expect(typed.outcome).toBe("blocked");
    expect(typed.approval.granted).toBe(false);
    const events = await p.events(s.id);
    // Raw secret never appears in the event log.
    expect(JSON.stringify(events)).not.toContain("hunter2");
  });

  it("classifies an unsafe scheme as risky by default", () => {
    expect(classifyBrowserNavigateRisk("ftp://x.example/y", {}).risky).toBe(true);
    expect(classifyBrowserNavigateRisk("https://x.example/y", {}).risky).toBe(false);
    expect(classifyBrowserNavigateRisk("not a url", {}).risky).toBe(true);
  });
});

describe("agent browser artifacts", () => {
  it("stores screenshot + DOM captures in the artifact sink with provenance", async () => {
    const sink: InMemoryBrowserArtifactSink = createInMemoryBrowserArtifactSink();
    const p = provider({ artifactSink: sink });
    const s = await p.openSession({ agentRef: AGENT });
    await p.navigate(s.id, { url: "https://example.com/page" });
    const shot = await p.screenshot(s.id);
    const dom = await p.readDom(s.id);

    expect(sink.getBytes(shot.artifactRef)).toBeInstanceOf(Uint8Array);
    expect(sink.getBytes(dom.artifactRef)).toBeInstanceOf(Uint8Array);
    expect(sink.size()).toBe(2);
    // Provenance: the capture carries the session + agent + url.
    expect(shot.artifactRef.metadata).toMatchObject({ sessionId: s.id, agentProcessId: AGENT.id, url: "https://example.com/page" });
    expect(dom.artifactRef.contentType).toBe("text/html");
    // The screenshot event carries the ref so the 15G view can render it.
    const events = await p.events(s.id);
    const shotEvent = events.find((e) => e.kind === "screenshot");
    expect(shotEvent?.artifactRef?.id).toBe(shot.artifactRef.id);
    expect(shotEvent?.protocol).toBe(OMEGA_AGENT_BROWSER_EVENT_PROTOCOL);
  });
});

describe("agent browser structural errors", () => {
  it("rejects missing agentRef, unknown / reused / closed sessions, and closed-session ops", async () => {
    const p = provider();
    await expectBrowserError(() => p.openSession({ agentRef: { id: "" } as never }), "invalid_input");
    await expectBrowserError(() => p.navigate("nope", { url: "https://x.example" }), "session_not_found");

    const s = await p.openSession({ agentRef: AGENT, sessionId: "fixed" });
    await expectBrowserError(() => p.openSession({ agentRef: AGENT, sessionId: "fixed" }), "session_already_exists");
    await expectBrowserError(() => p.act(s.id, { action: "spin" as never }), "invalid_input");

    await p.closeSession(s.id);
    await expectBrowserError(() => p.closeSession(s.id), "session_already_closed");
    await expectBrowserError(() => p.navigate(s.id, { url: "https://x.example" }), "session_not_open");
  });
});

describe("agent browser conformance rejects a misbehaving provider", () => {
  it("fails conformance when a provider drops the screenshot event from its log", async () => {
    const inner = provider();
    // A provider that hides screenshot events from its log breaks the receipt trail
    // the 15G view depends on; conformance must catch it.
    const misbehaving: BrowserSessionProvider = {
      protocol: inner.protocol,
      openSession: (input) => inner.openSession(input),
      navigate: (id, input) => inner.navigate(id, input),
      act: (id, input) => inner.act(id, input),
      screenshot: (id, options) => inner.screenshot(id, options),
      readDom: (id, options) => inner.readDom(id, options),
      closeSession: (id, options) => inner.closeSession(id, options),
      getSession: (id) => inner.getSession(id),
      events: async (id) => (await inner.events(id)).filter((e) => e.kind !== "screenshot")
    };
    const report = await runBrowserSessionConformance(misbehaving);
    expect(report.ok).toBe(false);
    expect(report.failedStep).toBe("screenshot");
  });
});
