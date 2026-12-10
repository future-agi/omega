import { expect, it } from "vitest";
import { createOmega, runAgent } from "./framework.js";
import type { ModelProvider, ModelResponse } from "./types.js";

it.each(["runAgent input", "runAgent options", "runAgent parts", "app options"])("forwards actual caller cancellation through %s", async (entry) => {
  const controller = new AbortController();
  let began!: () => void, release!: () => void;
  const started = new Promise<void>((resolve) => { began = resolve; });
  const released = new Promise<void>((resolve) => { release = resolve; });
  let providerSignal: AbortSignal | undefined;
  const provider: ModelProvider = { id: "cancel-framework", supports: ["text"],
    generate: (request) => new Promise<ModelResponse>((resolve, reject) => {
      providerSignal = request.signal;
      const aborted = () => reject(request.signal?.reason ?? new Error("aborted"));
      request.signal?.addEventListener("abort", aborted, { once: true });
      began();
      void released.then(() => { request.signal?.removeEventListener("abort", aborted); resolve({ content: "Late output" }); });
    }) };
  const agent = { id: "worker", name: "Worker", model: provider.id, instructions: "Return an answer.", tools: [] };
  const pending = entry === "runAgent input"
    ? runAgent(agent, { input: "Question", signal: controller.signal }, { providers: [provider] })
    : entry === "runAgent options"
      ? runAgent(agent, "Question", { providers: [provider], run: { signal: controller.signal } })
      : entry === "runAgent parts"
        ? runAgent(agent, [{ type: "text", text: "Question" }], { providers: [provider], run: { signal: controller.signal } })
      : createOmega({ providers: [provider], agents: [agent], defaultAgent: agent.id }).run("Question", { signal: controller.signal });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([started, pending.then(() => { throw new Error("Run settled before provider started"); })]);
    expect(providerSignal).toBe(controller.signal);
    controller.abort(new Error("caller cancelled"));
    await expect(Promise.race([pending, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("provider did not receive cancellation")), 250);
    })])).rejects.toThrow("caller cancelled");
    expect(providerSignal?.aborted).toBe(true);
  } finally { clearTimeout(timer); release(); await pending.catch(() => undefined); }
});

it("preserves structured input and explicit agent overloads when no signal is present", async () => {
  const questions: string[] = [];
  const provider: ModelProvider = { id: "plain-framework", supports: ["text"], generate: async (request) => {
    questions.push(String(request.messages.find((message) => message.role === "user")?.content));
    expect(request.signal).toBeUndefined();
    return { content: "Complete" };
  } };
  const agent = { id: "worker", name: "Worker", model: provider.id, instructions: "Answer.", tools: [] };
  const app = createOmega({ providers: [provider], agents: [agent], defaultAgent: agent.id });
  await app.run({ input: "Structured question", metadata: { source: "test" } });
  await app.run(agent.id, "Explicit agent question");
  expect(questions).toEqual(["Structured question", "Explicit agent question"]);
});
