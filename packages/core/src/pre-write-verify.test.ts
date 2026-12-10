import { describe, expect, it } from "vitest";
import {
  agent,
  createModelPreWriteAuthorizer,
  createPolicyCompletenessVerifier,
  defineTool,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type OmegaPreActionAuthorizationInput
} from "./index.js";

function scriptedProvider(responses: readonly (ModelResponse | ((req: ModelRequest) => ModelResponse))[]): ModelProvider {
  let i = 0;
  return {
    id: "scripted",
    supports: ["text"] as const,
    async generate(request) {
      const next = responses[Math.min(i, responses.length - 1)]!;
      i += 1;
      return typeof next === "function" ? next(request) : next;
    }
  };
}

describe("context-aware preActionAuthorizer, createModelPreWriteAuthorizer, and rawStringToolResults", () => {
  it("passes systemPrompt, messages, toolResults, and hasPriorHistory to preActionAuthorizer", async () => {
    const seen: OmegaPreActionAuthorizationInput[] = [];
    const lookup = defineTool({
      name: "lookup_record",
      description: "Read a record",
      inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
      annotations: { readOnly: true },
      async execute(input) {
        return JSON.stringify({ id: input.id, status: "active" });
      }
    });
    const mutate = {
      ...defineTool({
        name: "cancel_record",
        description: "Cancel a record",
        inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
        async execute() {
          return JSON.stringify({ ok: true });
        }
      }),
      mutating: true
    };

    const provider = scriptedProvider([
      { content: "", toolCalls: [{ id: "c1", name: "lookup_record", arguments: { id: "R-1" } }] },
      { content: "", toolCalls: [{ id: "c2", name: "cancel_record", arguments: { id: "R-1" } }] },
      { content: "Done." }
    ]);

    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(lookup).register(mutate),
      preActionAuthorizer: {
        authorize(input) {
          seen.push(input);
          return { allowed: true, leaseId: `ok:${input.toolCallId}` };
        }
      }
    });

    const spec = agent({
      id: "a1",
      name: "Agent",
      instructions: "Always confirm with the user before canceling.",
      model: "scripted",
      tools: ["lookup_record", "cancel_record"]
    });

    const out = await runtime.run(spec.spec, {
      input: "Yes, please cancel R-1.",
      history: [{ role: "user", content: "I want to cancel R-1." }, { role: "assistant", content: "Please confirm canceling R-1." }]
    });

    expect(out.content).toBe("Done.");
    expect(seen).toHaveLength(2);
    const second = seen[1]!;
    expect(second.toolName).toBe("cancel_record");
    expect(second.systemPrompt).toContain("Always confirm with the user before canceling.");
    expect(second.hasPriorHistory).toBe(true);
    expect(second.toolResults?.length).toBe(1);
    expect(second.toolResults?.[0]?.name).toBe("lookup_record");
    expect(second.messages?.some((m) => m.role === "user" && m.content === "Yes, please cancel R-1.")).toBe(true);
  });

  it("blocks an unconfirmed mutating call before execution and allows after confirmation", async () => {
    let executions = 0;
    const updateRecord = {
      ...defineTool({
        name: "update_record",
        description: "Update a record",
        inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
        async execute() {
          executions += 1;
          return JSON.stringify({ updated: true });
        }
      }),
      mutating: true
    };
    const readRecord = {
      ...defineTool({
        name: "get_record",
        description: "Read a record",
        inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
        annotations: { readOnly: true },
        async execute() {
          return JSON.stringify({ id: "R-42", fee: 50 });
        }
      }),
      mutating: false
    };

    const verifierRequests: ModelRequest[] = [];
    const preWriteProvider = scriptedProvider([
      (req) => {
        verifierRequests.push(req);
        return { content: "BLOCK: System instructions require explicit user confirmation before updating." };
      },
      (req) => {
        verifierRequests.push(req);
        return { content: "ALLOW" };
      }
    ]);
    const authorizer = createModelPreWriteAuthorizer({ provider: preWriteProvider, maxBlocksPerCallSignature: 1, maxBlocksPerRun: 2 });

    const spec = agent({
      id: "agent",
      name: "Agent",
      instructions: "Always obtain explicit user confirmation before calling update_record.",
      model: "scripted",
      tools: ["get_record", "update_record"]
    });

    // Turn 1: agent reads, then tries to update without asking -> blocked before execution
    const turn1Provider = scriptedProvider([
      { content: "", toolCalls: [{ id: "t1", name: "get_record", arguments: { id: "R-42" } }] },
      { content: "", toolCalls: [{ id: "t2", name: "update_record", arguments: { id: "R-42" } }] },
      { content: "Before I update R-42 (fee $50), please confirm you want me to proceed." }
    ]);
    const rt1 = new OmegaRuntime({
      providers: new ProviderRegistry().register(turn1Provider),
      tools: new ToolRegistry().register(readRecord).register(updateRecord),
      preActionAuthorizer: authorizer
    });
    const out1 = await rt1.run(spec.spec, { input: "Please update R-42." });
    expect(executions).toBe(0);
    expect(verifierRequests).toHaveLength(1); // read-only get_record incurred 0 pre-write checks
    expect(out1.content).toContain("confirm");
    expect(authorizer.stats()).toMatchObject({ evaluated: 1, blocked: 1, skippedReadOnly: 1 });

    // Turn 2: user confirms -> authorizer allows -> update_record executes once
    const turn2Provider = scriptedProvider([
      { content: "", toolCalls: [{ id: "t3", name: "update_record", arguments: { id: "R-42" } }] },
      { content: "Updated R-42." }
    ]);
    const rt2 = new OmegaRuntime({
      providers: new ProviderRegistry().register(turn2Provider),
      tools: new ToolRegistry().register(readRecord).register(updateRecord),
      preActionAuthorizer: authorizer
    });
    const out2 = await rt2.run(spec.spec, {
      input: "Yes, please proceed.",
      history: out1.messages.filter((m) => m.role !== "system")
    });
    expect(executions).toBe(1);
    expect(out2.content).toBe("Updated R-42.");
    expect(authorizer.stats()).toMatchObject({ evaluated: 2, allowed: 1, blocked: 1 });
  });

  it("rawStringToolResults avoids double-JSON-encoding string outputs while keeping default JSON.stringify unchanged", async () => {
    const jsonPayload = '{"id":"R1","amount":120}';
    const lookup = defineTool({
      name: "get_json",
      description: "Returns a JSON string",
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnly: true },
      async execute() {
        return jsonPayload;
      }
    });

    const runWith = async (rawStringToolResults?: boolean) => {
      const seenToolMessages: string[] = [];
      const provider = scriptedProvider([
        { content: "", toolCalls: [{ id: "c1", name: "get_json", arguments: {} }] },
        (req) => {
          for (const m of req.messages) {
            if (m.role === "tool" && typeof m.content === "string") seenToolMessages.push(m.content);
          }
          return { content: "ok" };
        }
      ]);
      const rt = new OmegaRuntime({
        providers: new ProviderRegistry().register(provider),
        tools: new ToolRegistry().register(lookup)
      });
      const spec = agent({ id: "a", name: "A", instructions: "hi", model: "scripted", tools: ["get_json"] });
      await rt.run(spec.spec, { input: "go" }, rawStringToolResults ? { rawStringToolResults: true } : {});
      return seenToolMessages[0];
    };

    const defaultMsg = await runWith(false);
    const rawMsg = await runWith(true);
    expect(defaultMsg).toBe(JSON.stringify(jsonPayload));
    expect(rawMsg).toBe(jsonPayload);
  });

  it("parses multi-line reasoning preamble before final BLOCK verdict and defaults maxOutputTokens to 4096", async () => {
    const seenReqs: ModelRequest[] = [];
    const provider = scriptedProvider([
      (req) => {
        seenReqs.push(req);
        return { content: "Checking rule 2:\nUser has not confirmed the change yet.\n**BLOCK: Ask user to confirm details first.**" };
      }
    ]);
    const authorizer = createModelPreWriteAuthorizer({ provider });
    const mutTool = {
      ...defineTool({
        name: "apply_change",
        description: "Apply change",
        inputSchema: { type: "object", properties: {} },
        async execute() { return "ok"; }
      }),
      mutating: true
    };
    const decision = await authorizer.authorize({
      toolName: "apply_change",
      toolCallId: "c1",
      arguments: { count: 2 },
      tool: mutTool,
      systemPrompt: "Always confirm first.",
      messages: [{ role: "user", content: "Maybe change it" }]
    });
    expect(seenReqs).toHaveLength(1);
    expect(seenReqs[0]?.maxOutputTokens).toBe(4096);
    expect(String(seenReqs[0]?.messages[1]?.content)).toContain("TOOL SCHEMA:");
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toContain("Ask user to confirm details first.");
  });

  it("createPolicyCompletenessVerifier abstains on refusals/questions and refutes partial multi-writes", async () => {
    const seen: ModelRequest[] = [];
    const provider = scriptedProvider([
      (req) => {
        seen.push(req);
        return { content: "Only 2 of 3 confirmed reservations were updated.\nREFUTE: Execute the 3rd confirmed update before closing." };
      }
    ]);
    const verifier = createPolicyCompletenessVerifier({
      provider,
      systemInstructions: "Policy: Basic fares are non-modifiable; always confirm before modifying."
    });

    // 1. Policy refusal -> zero model calls, accepted immediately
    const refusal = await verifier.verify({
      task: "Change my basic fare.",
      claimedSolution: "I'm sorry, I cannot modify this basic fare because policy does not permit changes.",
      toolCalls: [{ name: "get_details", readOnly: true, ok: true, mutating: false }]
    });
    expect(refusal.accept).toBe(true);
    expect(seen).toHaveLength(0);

    // 2. Confirmation question -> zero model calls, accepted immediately
    const confirm = await verifier.verify({
      task: "Update all 3 items.",
      claimedSolution: "Could you please confirm you would like me to update all 3 items for $120?",
      toolCalls: [{ name: "get_details", readOnly: true, ok: true, mutating: false }]
    });
    expect(confirm.accept).toBe(true);
    expect(seen).toHaveLength(0);

    // 3. Mutating turn with partial execution -> invokes verifier with full system instructions and refutes
    const partial = await verifier.verify({
      task: "Yes, please update all 3.",
      claimedSolution: "All three updates are now complete.",
      toolCalls: [
        { name: "update_item", readOnly: false, ok: true, mutating: true },
        { name: "update_item", readOnly: false, ok: true, mutating: true }
      ]
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.maxOutputTokens).toBe(4096);
    expect(String(seen[0]?.messages[1]?.content)).toContain("Policy: Basic fares are non-modifiable");
    expect(partial.accept).toBe(false);
    expect(partial.refutation).toContain("3rd confirmed update");
  });
});
