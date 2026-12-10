// Deterministic runtime tests with a scripted model, not live-provider or external benchmark evidence.
import { describe, expect, it } from "vitest";
import {
  InMemoryTraceSink, OmegaRuntime, ProviderRegistry, ToolRegistry,
  type AgentSpec, type Message, type ModelRequest, type ToolDefinition
} from "./index.js";
import type { OmegaRuntimeRunOptions } from "./runtime.js";
import { functionModel, type ScriptedReply } from "./testing/scripted-model.js";

const NOTE = "If the user confirmed, carry out the action now with the tool; if they declined or changed the request, respond accordingly without acting.";

const asked: Message[] = [
  { role: "user", content: "Please change the record." },
  { role: "assistant", content: "I found the record. Shall I run update_record on it?" }
];

function fixture(respond: (call: number, request: ModelRequest) => ScriptedReply | string) {
  const updates: unknown[] = [];
  const registry = new ToolRegistry({ validateInput: true });
  const lookup: ToolDefinition = {
    name: "lookup_record", description: "Read a record.", inputSchema: { type: "object" },
    execute: () => ({ found: true }), annotations: { readOnly: true, approval: { mode: "never" } }
  };
  const update: ToolDefinition = {
    name: "update_record", description: "Change a record.", inputSchema: { type: "object" }, mutating: true,
    execute: (args) => { updates.push(args); return { updated: true }; }, annotations: { approval: { mode: "never" } }
  };
  registry.register(lookup);
  registry.register(update);
  const model = functionModel({ id: "scripted-aft", respond: (request, { call }) => respond(call, request) });
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(model), tools: registry, trace, maxTurns: 8
  });
  const spec: AgentSpec = {
    id: "aft", name: "Records", instructions: "Help with records.", model: model.id,
    tools: registry.list().map((tool) => tool.name), sandbox: { mode: "none" }
  };
  return {
    model, updates,
    run: (options: Record<string, unknown>) =>
      runtime.run(spec, { input: "Yes, go ahead.", history: asked, sessionId: "aft" }, options as OmegaRuntimeRunOptions),
    events: () => trace.events.filter((event) => event.kind === ("model.action_follow_through.continued" as string))
  };
}

const call = (name: string) => ({ content: "", toolCalls: [{ id: `${name}-1`, name, arguments: {} }] });
const script = (n: number) => n === 1 ? "It is updated." : n === 2 ? call("update_record") : "Updated.";
const roundTrip = (value: unknown) => JSON.parse(JSON.stringify(value));

// The requests and answer of the same run, captured before the option existed (no key set).
const GOLDEN = {
  "requests": [
    {
      "messages": [
        {
          "role": "system",
          "content": "Help with records."
        },
        {
          "role": "user",
          "content": "Please change the record."
        },
        {
          "role": "assistant",
          "content": "I found the record. Shall I run update_record on it?"
        },
        {
          "role": "user",
          "content": "Yes, go ahead."
        }
      ],
      "tools": [
        {
          "name": "lookup_record",
          "description": "Read a record.",
          "inputSchema": {
            "type": "object"
          },
          "metadata": {
            "annotations": {
              "readOnly": true,
              "approval": {
                "mode": "never"
              }
            }
          }
        },
        {
          "name": "update_record",
          "description": "Change a record.",
          "inputSchema": {
            "type": "object"
          },
          "metadata": {
            "annotations": {
              "approval": {
                "mode": "never"
              }
            }
          }
        }
      ]
    }
  ],
  "content": "It is updated."
};

describe("actionFollowThrough default", () => {
  it("DEFAULT_IS_ON", async () => {
    const f = fixture(script);
    const output = await f.run({});
    expect(f.model.calls).toBe(3);
    expect(f.updates).toHaveLength(1);
    const last = f.model.requests[1]!.messages.at(-1)!;
    expect(last.role).toBe("user");
    expect(last.content).toBe(NOTE);
    expect(last.metadata?.runtimeContinuation).toBe("action_follow_through");
    expect(f.model.requests.filter((r) => r.messages.some((m) => m.content === NOTE))).toHaveLength(2);
    expect(output.content).toBe("Updated.");
    expect((output as { actionFollowThrough?: unknown }).actionFollowThrough).toEqual({ continued: 1 });
    expect(f.events()).toHaveLength(1);
  });

  it("EXPLICIT_OFF_IS_BASE_BEHAVIOUR", async () => {
    const f = fixture(script);
    const output = await f.run({ actionFollowThrough: false });
    const seen = f.model.requests.map((r) => ({ messages: r.messages, tools: r.tools, toolChoice: r.toolChoice }));
    expect(roundTrip({ requests: seen, content: output.content })).toEqual(GOLDEN);
    expect("actionFollowThrough" in output).toBe(false);
    expect(f.events()).toHaveLength(0);
  });

  it("OBJECT_STILL_ON", async () => {
    const f = fixture(script);
    const output = await f.run({ actionFollowThrough: { maxContinuations: 1 } });
    expect(f.model.calls).toBe(3);
    expect(f.updates).toHaveLength(1);
    expect((output as { actionFollowThrough?: unknown }).actionFollowThrough).toEqual({ continued: 1 });
  });

  it("ZERO_IS_OFF", async () => {
    const f = fixture(() => "Done.");
    const output = await f.run({ actionFollowThrough: { maxContinuations: 0 } });
    expect(f.model.calls).toBe(1);
    expect(f.model.requests[0]!.messages.some((m) => m.content === NOTE)).toBe(false);
    expect("actionFollowThrough" in output).toBe(false);
    expect(f.events()).toHaveLength(0);
  });
});
