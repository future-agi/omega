import { expect, it, vi } from "vitest";
import { createAgentFlow } from "./agent-flow.js";
import { functionModel } from "./testing/scripted-model.js";
import type { ContentPart } from "./types.js";

// Inspect only inert JSON supplied to the native serializer; no serialization hooks are installed.
function canInheritSerializer(value: unknown): boolean {
  if (value === null || typeof value !== "object") return false;
  return (!Object.hasOwn(value, "toJSON") && Object.getPrototypeOf(value) !== null)
    || Object.values(value).some(canInheritSerializer);
}

it("writes captured fan-in as JSON text without exposing its containers to serialization hooks", async () => {
  const metadata = { toJSON: null, z: [3, null], a: true };
  const parts: ContentPart[] = [{ type: "text", text: "line\n\"two\"", metadata }];
  const fanIn = [{ agentId: "A", content: parts }, { agentId: "B", content: "second reply" }];
  const expected = JSON.stringify(fanIn);
  const model = functionModel({ respond: ({ agent }) => agent.id === "A" ? { content: parts } : "second reply" });
  const flow = createAgentFlow({ flow: "A, B -> Writer", options: { providers: [model] },
    agents: ["A", "B", "Writer"].map((id) => ({ id, name: id, instructions: "Read the input.", model: model.id })) });
  const writer = flow.workflow.nodes.find((node) => node.label === "Writer")!.id;
  const observe = () => vi.spyOn(JSON, "stringify");
  let spy: ReturnType<typeof observe> | undefined;
  let exposedInputs: unknown[] | undefined;
  try {
    const result = await flow.run({ input: "begin" }, {
      onEvent(event) {
        if (event.kind === "workflow.step.started" && event.nodeId === writer) spy = observe();
      },
      stepHooks: { agentRunOptions({ agent }) {
        if (agent.id === "Writer" && spy) {
          exposedInputs = spy.mock.calls.map(([value]) => value).filter(canInheritSerializer);
          spy.mockRestore();
        }
        return {};
      } }
    });
    expect(result.status).toBe("succeeded");
    expect(model.requests.find(({ agent }) => agent.id === "Writer")?.messages.find(({ role }) => role === "user")?.content)
      .toBe(expected);
    expect(exposedInputs).toBeDefined();
    // Conversion sees copies. Compare each possible fixture container by value, not identity or rendered text.
    for (const container of [fanIn, ...fanIn, parts, ...parts, metadata, metadata.z]) {
      expect(exposedInputs).not.toContainEqual(container);
    }
  } finally { spy?.mockRestore(); }
});
