/**
 * Conformance (SOC-B item 4): a society member asks another member a question while its own subtask is
 * running, and gets the answer through the agent mailbox, attributable in the trace. Public `@omega/core`
 * surface only.
 *
 * What works today, and what this test proves: two `workerExecutor` members running at once
 * (`maxConcurrentSubtasks: 2`) share one mailbox session the host opened. The asker sends a `request`
 * delivery and waits for the `response` on the same thread; the other member claims the request,
 * answers with a `response` whose `parentDeliveryId` is the request, and acknowledges it. The answer is
 * in the asker's artifact. Each delivery converts to an `agent.message.sent` interaction event
 * (`agentMailboxDeliveryInteractionEventToJson`) naming who asked whom and the thread, and the host writes
 * those events to the same trace sink and trace id as the society's own records (`recordTo`).
 *
 * What is not native (recorded in round0d/SOC-B.md): the store reaches the members only through the host's
 * closure (the executor context carries no mailbox), model-backed members have no tool to ask a peer, and
 * the society's own trace does not include the mailbox traffic.
 */
import { describe, expect, it } from "vitest";
import {
  InMemoryAgentMailboxStore,
  InMemoryTraceSink,
  agentMailboxDeliveryInteractionEventToJson,
  createMockDecompositionProvider,
  runSociety,
  type AgentMailboxDelivery,
  type JsonObject
} from "./index.js";

const candidates = [
  { id: "analysis", name: "Analysis", capabilities: "explore inspect" },
  { id: "review", name: "Review", capabilities: "review test" }
];
const roles = [
  { name: "explore", description: "inspect", required: true },
  { name: "review", description: "review", required: true }
];
const tasks = [
  { id: "notes", objective: "Draft the release note for the next version", role: "explore", dependsOn: [], successCriterion: "names the version" },
  { id: "version", objective: "Look up the version that ships next", role: "review", dependsOn: [], successCriterion: "a version number" }
];
const TRACE_ID = "trace-member-ask";

async function waitFor<T>(read: () => Promise<T | undefined>, label: string): Promise<T> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const value = await read();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${label}`);
}

describe("a society member asks a peer mid-task through the agent mailbox", () => {
  it("the asker gets the answer before it finishes, and both messages are attributable in the trace", async () => {
    const mailbox = new InMemoryAgentMailboxStore();
    const session = await mailbox.saveSession({
      id: "society-ask",
      objective: "Members ask each other questions mid-task",
      participants: candidates.map((candidate) => ({ endpoint: { id: candidate.id, kind: "agent" as const }, role: "worker" as const })),
      policy: { allowedIntentKinds: ["request", "response"], requireAcknowledgement: true }
    });
    const assignees = new Map<string, string>();
    const timeline: string[] = [];
    const sink = new InMemoryTraceSink();

    const result = await runSociety("Ship the next release note", candidates, { societyId: "ask-desk" }, {
      decompositionProvider: createMockDecompositionProvider(tasks),
      decompositionAuthority: "fixed",
      roles,
      maxConcurrentSubtasks: 2,
      maxPeerRounds: 0,
      recordTo: { sink, traceId: TRACE_ID },
      workerExecutor: async ({ subtaskId, assignee }) => {
        assignees.set(subtaskId, assignee);
        if (subtaskId === "notes") {
          const peer = await waitFor(async () => assignees.get("version"), "the version member");
          const asked = await mailbox.appendDelivery({
            sessionId: session.id,
            threadId: "ask-version",
            message: { from: { id: assignee }, to: { id: peer }, intent: "request", content: "Which version ships next?" }
          });
          timeline.push(`asked ${asked.id}`);
          const answer = await waitFor(
            () => mailbox.claimNextDelivery({ sessionId: session.id, toId: assignee, intent: "response", threadId: "ask-version" }, { id: assignee }),
            "the answer"
          );
          await mailbox.acknowledgeDelivery(answer.id, { by: { id: assignee }, status: "handled" });
          timeline.push(`answered ${String(answer.message.content)}`);
          return `Release note for ${String(answer.message.content)}: faster uploads.`;
        }
        const question = await waitFor(
          () => mailbox.claimNextDelivery({ sessionId: session.id, toId: assignee, intent: "request" }, { id: assignee }),
          "the question"
        );
        await mailbox.appendDelivery({
          sessionId: session.id,
          threadId: question.threadId!,
          parentDeliveryId: question.id,
          message: { from: { id: assignee }, to: question.message.from, intent: "response", content: "2.4.0" }
        });
        await mailbox.acknowledgeDelivery(question.id, { by: { id: assignee }, status: "handled", summary: "answered 2.4.0" });
        return "Version 2.4.0 ships next.";
      }
    });
    timeline.push(`society ${result.status}`);

    // The asker's artifact carries the peer's answer, received while its subtask ran.
    expect(result.status).toBe("completed");
    expect(result.subtaskExecution?.map((lane) => [lane.subtaskId, lane.state])).toEqual(expect.arrayContaining([["notes", "done"], ["version", "done"]]));
    expect(result.mergedArtifact).toContain("Release note for 2.4.0");
    expect(timeline[0]).toMatch(/^asked /u);
    expect(timeline.indexOf("answered 2.4.0")).toBeLessThan(timeline.indexOf("society completed"));

    // Attributable: the mailbox deliveries become agent.message.sent events in the society's trace.
    const deliveries = (await mailbox.snapshot(session.id)).deliveries;
    for (const delivery of deliveries) {
      const event = agentMailboxDeliveryInteractionEventToJson(delivery);
      await sink.record({ id: String(event.id), traceId: TRACE_ID, runId: TRACE_ID, kind: "agent.message.sent", timestamp: String(event.timestamp), data: event });
    }
    const traced = sink.events.filter((event) => event.traceId === TRACE_ID);
    expect(traced.some((event) => event.kind === "agent.society.formed")).toBe(true);
    const messages = traced
      .filter((event) => event.kind === "agent.message.sent" && (event.data.metadata as JsonObject | undefined)?.mailboxSessionId === session.id)
      .map((event) => {
        const message = event.data.message as { from: { id: string }; to: { id: string }; intent: string; content: string };
        const metadata = event.data.metadata as { mailboxDeliveryId: string; parentDeliveryId?: string; threadId?: string; mailboxStatus: string };
        return { from: message.from.id, to: message.to.id, intent: message.intent, content: message.content, ...metadata };
      });
    const [request, response] = messages as [typeof messages[number], typeof messages[number]];
    expect(messages).toHaveLength(2);
    expect(request).toMatchObject({ from: assignees.get("notes"), to: assignees.get("version"), intent: "request", threadId: "ask-version", mailboxStatus: "acknowledged" });
    expect(response).toMatchObject({
      from: assignees.get("version"), to: assignees.get("notes"), intent: "response", content: "2.4.0",
      threadId: "ask-version", parentDeliveryId: request.mailboxDeliveryId, mailboxStatus: "acknowledged"
    });
    // The session's policy held: both deliveries were acknowledged, so it closes.
    expect(deliveries.every((delivery: AgentMailboxDelivery) => delivery.status === "acknowledged")).toBe(true);
    await expect(mailbox.closeSession(session.id)).resolves.toMatchObject({ status: "closed" });
  });
});
