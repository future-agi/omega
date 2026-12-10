// Serve runtime fixture entry `assistant`: input -> answer (agent) -> final. The model is a function model
// (deterministic, keyless): it answers "<system prompt> | t=<temperature> | <the question>", so a run shows which
// assistant version (run preset) it ran with, and streams that answer in three pieces (the `messages` mode).
// The manifest declares `temperature` and `signature` as the answer node's configurable fields; anything else a
// preset names there is refused with its path.
import {
  agent, agentStep, createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, type ModelProvider, type ModelRequest, type ModelStreamEvent
} from "@omega/core";
import { functionModel } from "@omega/core/testing";

const MODEL_ID = "serve-runtime-assistant";
export const ASSISTANT_INSTRUCTIONS = "Answer the question.";

const textOf = (content: ModelRequest["messages"][number]["content"]) =>
  typeof content === "string" ? content : content.map((part) => ("text" in part ? part.text : "")).join("");

const answer = functionModel({
  id: MODEL_ID,
  respond: (request) => {
    const system = request.messages.find((message) => message.role === "system");
    const asked = [...request.messages].reverse().find((message) => message.role === "user");
    const temperature = request.temperature === undefined ? "default" : String(request.temperature);
    return `${system === undefined ? "" : textOf(system.content)} | t=${temperature} | ${asked === undefined ? "" : textOf(asked.content)}`;
  }
});

/** The same answer, streamed in three pieces before it completes. */
const model: ModelProvider = {
  id: MODEL_ID, supports: ["text"], generate: (request) => answer.generate(request),
  async *stream(request): AsyncIterable<ModelStreamEvent> {
    const response = await answer.generate(request);
    const text = typeof response.content === "string" ? response.content : "";
    const third = Math.ceil(text.length / 3);
    for (const piece of [text.slice(0, third), text.slice(third, 2 * third), text.slice(2 * third)]) {
      if (piece !== "") yield { kind: "model.stream.delta", content: piece };
    }
    yield { kind: "model.stream.completed", response };
  }
};

export const answerer = agent({ id: "answerer", name: "Answerer", model: MODEL_ID, instructions: ASSISTANT_INSTRUCTIONS, memory: false });

export const workflow = defineWorkflow({
  id: "assistant",
  name: "Assistant",
  steps: [inputStep("input"), agentStep("answer", answerer), outputStep("final")]
});

export const app = createOmega({ providers: [model], trace: new InMemoryTraceSink() });
