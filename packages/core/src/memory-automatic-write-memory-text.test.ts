import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "@omega/memory/stores";
import {
  OmegaRuntime,
  ProviderRegistry,
  type AgentSpec,
  type ModelRequest,
  type RunInput,
} from "./index.js";

const TURN_CONTEXT = "Known facts about the user (background):\n- I drive a green tractor\n\n";

async function run(input: RunInput, inputGuardrail?: (text: string) => string) {
  const requests: ModelRequest[] = [];
  const store = new InMemoryMemoryStore();
  const agent: AgentSpec = {
    id: "assistant",
    name: "Assistant",
    instructions: "Answer.",
    model: "scripted",
    memory: {
      enabled: true,
      scopes: ["session"],
      writeUserMessages: true,
      writeAssistantMessages: true,
    },
    ...(inputGuardrail !== undefined
      ? {
          guardrails: [
            { id: "rewrite", description: "Rewrite the input.", severity: "block" as const },
          ],
        }
      : {}),
  };
  const providers = new ProviderRegistry().register({
    id: "scripted",
    supports: ["text"],
    async generate(request) {
      requests.push(request);
      return { content: "Done." };
    },
  });
  await new OmegaRuntime({
    memory: store,
    providers,
    contextCapture: "off",
    autoTracing: false,
    ...(inputGuardrail !== undefined
      ? {
          guardrailChecks: [
            {
              id: "rewrite",
              stages: ["input" as const],
              check: ({ text }: { text: string }) => ({
                action: "redact" as const,
                text: inputGuardrail(text),
              }),
            },
          ],
        }
      : {}),
  }).run(agent, input);
  const records = await store.list(undefined, { allTenants: true });
  const sent = requests[0]!.messages.filter((message) => message.role === "user").at(-1)!.content;
  return {
    userTurn: records.find((record) => record.metadata?.turnRole === "user")?.content,
    sent,
  };
}

describe("RunInput.memoryText", () => {
  it("stores the user's own words, while the model still reads the whole turn", async () => {
    const { userTurn, sent } = await run({
      input: `${TURN_CONTEXT}What do I drive?`,
      memoryText: "What do I drive?",
    });
    expect(userTurn).toBe("What do I drive?");
    expect(sent).toBe(`${TURN_CONTEXT}What do I drive?`);
  });

  it("stores the whole turn without memoryText", async () => {
    const { userTurn } = await run({ input: `${TURN_CONTEXT}What do I drive?` });
    expect(userTurn).toBe(`${TURN_CONTEXT}What do I drive?`);
  });

  it("stores the checked turn when a guardrail rewrote the words memoryText names", async () => {
    const { userTurn } = await run(
      { input: `${TURN_CONTEXT}my code is 4417`, memoryText: "my code is 4417" },
      (text) => text.replace("4417", "[hidden]"),
    );
    expect(userTurn).toBe(`${TURN_CONTEXT}my code is [hidden]`);
  });
});
