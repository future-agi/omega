import { describe, expect, it } from "vitest";
import { createInteractionTraceFromA2aTask } from "./agent-interaction-adapters.js";
import { createAgentEndpoint } from "./index.js";

const local = createAgentEndpoint({ id: "agent:planner", kind: "agent", agentId: "planner", name: "Planner" });
const remote = createAgentEndpoint({ id: "remote:orders", kind: "remote_agent", name: "Orders" });

describe("A2A interaction trace from a task with artifacts", () => {
  it("adds the peer's artifact parts as a message from the remote agent", () => {
    const trace = createInteractionTraceFromA2aTask({
      id: "task_1",
      contextId: "ctx_1",
      status: { state: "completed" },
      history: [{ messageId: "m1", role: "user", parts: [{ kind: "text", text: "Where is order A-1042?" }] }],
      artifacts: [
        { artifactId: "answer", name: "Answer", parts: [{ kind: "text", text: "Order A-1042 shipped." }] },
        { artifactId: "empty" }
      ]
    }, { local, remote });

    expect(trace.events.map((event) => event.kind)).toEqual([
      "agent.task.delegated",
      "agent.message.sent",
      "agent.message.sent",
      "agent.task.completed"
    ]);
    const reply = trace.events[2]!.message!;
    expect(reply.from.id).toBe(remote.id);
    expect(reply.to.id).toBe(local.id);
    expect(reply.content).toEqual([expect.objectContaining({ type: "text", text: "Order A-1042 shipped." })]);
    expect(reply.metadata).toMatchObject({ protocol: "a2a", source: "artifact", artifactId: "answer" });
  });

  it("does not add an artifact that repeats the peer's last history message", () => {
    const trace = createInteractionTraceFromA2aTask({
      id: "task_3",
      status: { state: "completed" },
      history: [
        { messageId: "m1", role: "user", parts: [{ kind: "text", text: "Where is order A-1042?" }] },
        { messageId: "m2", role: "agent", parts: [{ kind: "text", text: "Order A-1042 shipped." }] }
      ],
      artifacts: [
        { artifactId: "answer", parts: [{ kind: "text", text: "Order A-1042 shipped." }] },
        { artifactId: "label", parts: [{ kind: "text", text: "Label: 1Z999" }] }
      ]
    }, { local, remote });
    const sent = trace.events.filter((event) => event.kind === "agent.message.sent").map((event) => event.message!);
    expect(sent.map((message) => message.id)).toEqual(["m1", "m2", "task_3:artifact:label"]);
  });

  it("adds nothing for artifacts without parts", () => {
    const trace = createInteractionTraceFromA2aTask({
      id: "task_2",
      status: { state: "completed" },
      history: [],
      artifacts: [{ id: "artifact_sources" }]
    }, { local, remote });
    expect(trace.events.map((event) => event.kind)).toEqual(["agent.task.delegated", "agent.task.completed"]);
  });
});
