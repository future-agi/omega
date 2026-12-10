// J06 step 5 (R605): a provider's native output-limit stop must reach Studio's durable run and run summary for an Omega
// Agents run, not only the raw observation timeline. The provider reports only finish_reason "length"; core, the harness
// and this adapter carry the outputTruncation it implies. Nothing here synthesizes the field.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createOmegaAgent, type OmegaAgentObservation } from "@omega/agent-harness/agents";
import type { AgentWorkflowStreamEvent, JsonObject, ModelProvider, ModelRequest } from "@omega/core";
import { outputTruncationOf } from "./browser.js";
import { omegaAgentEntry, omegaAgentEntryKind } from "./entry.js";
import { OBSERVATION_EVENT } from "./execution.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });
const expected = { reason: "output_limit", providerStopReason: "length" };

function provider(finish: "length" | "stop"): ModelProvider {
  const respond = (request: ModelRequest) => ({ content: "partial answer", raw: { finish_reason: finish },
    usage: { inputTokens: 10, outputTokens: request.maxOutputTokens ?? 20, totalTokens: 10 + (request.maxOutputTokens ?? 20) } });
  return { id: `capped-${finish}`, supports: ["text"], billing: "paid", honorsMaxOutputTokens: true,
    hardBudget: { estimateInputTokens: () => 10 }, async generate(request) { return respond(request); } };
}

async function run(finish: "length" | "stop", contentLane = true) {
  const root = await mkdtemp(path.join(tmpdir(), "studio-agent-truncation-")); roots.push(root);
  const { workflow, fixture } = omegaAgentEntryKind.load(omegaAgentEntry({ id: "capped", name: "Capped", create: () =>
    createOmegaAgent({ workspaceRoot: root, provider: provider(finish), maxTokens: 30,
      priceTable: { [`capped-${finish}`]: { inputPerMillionUsd: 1, outputPerMillionUsd: 1 } } }) }));
  const events: AgentWorkflowStreamEvent[] = [];
  const output = await fixture.app.runWorkflow(workflow, "Explain", { ...(contentLane ? {} : { studioContentLane: false }), onEvent: (event) => { events.push(event); } });
  const observations = events.filter((event) => event.kind as string === OBSERVATION_EVENT)
    .map((event) => event.metadata!.observation as unknown as OmegaAgentObservation);
  return { output, observations };
}

describe("an Omega Agents run cut at the model's output limit (R605)", () => {
  it("keeps outputTruncation on the durable run output and its step, as the harness result has it", async () => {
    const { output, observations } = await run("length");
    expect(observations.find((item) => item.kind === "run.finished")?.data).toMatchObject({ outputTruncation: expected });
    expect(output.output as JsonObject).toMatchObject({ content: "partial answer", outputTruncation: expected });
    expect(output.steps.at(-1)!.output as JsonObject).toMatchObject({ outputTruncation: expected });
    expect(outputTruncationOf(observations)).toEqual(expected);
  });

  it("keeps the output-limit stop on the finished observation with the content lane off (metadata, not content)", async () => {
    const { output, observations } = await run("length", false);
    expect(observations.find((item) => item.kind === "run.finished")?.data).toMatchObject({ outputTruncation: expected });
    expect(outputTruncationOf(observations)).toEqual(expected);
    expect(JSON.stringify(observations)).not.toContain("partial answer");
    expect(output.output as JsonObject).toMatchObject({ outputTruncation: expected });
  });

  it("invents no truncation for a run that ended normally", async () => {
    const { output, observations } = await run("stop");
    expect(Object.hasOwn(output.output as JsonObject, "outputTruncation")).toBe(false);
    expect(outputTruncationOf(observations)).toBeUndefined();
  });
});

describe("the served daemon's byte limit on an Omega Agents run", () => {
  it("cuts the harness answer at studioOutputTruncationBytes and reports byte_limit with sizes", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "studio-agent-byte-limit-")); roots.push(root);
    // The fixture provider above, with an answer of 300 bytes and a normal stop.
    const long: ModelProvider = { ...provider("stop"), id: "long-answer", async generate(request: ModelRequest) {
      return { content: "q".repeat(300), raw: { finish_reason: "stop" },
        usage: { inputTokens: 10, outputTokens: request.maxOutputTokens ?? 20, totalTokens: 10 + (request.maxOutputTokens ?? 20) } };
    } };
    const { workflow, fixture } = omegaAgentEntryKind.load(omegaAgentEntry({ id: "long", name: "Long", create: () =>
      createOmegaAgent({ workspaceRoot: root, provider: long, maxTokens: 30,
        priceTable: { "long-answer": { inputPerMillionUsd: 1, outputPerMillionUsd: 1 } } }) }));
    const output = await fixture.app.runWorkflow(workflow, "Explain", { studioOutputTruncationBytes: 100 });
    expect(output.output as JsonObject).toMatchObject({ content: "q".repeat(100),
      outputTruncation: { reason: "byte_limit", limitBytes: 100, keptBytes: 100, originalBytes: 300 } });
  });
});

describe("outputTruncationOf with a byte cut", () => {
  const finished = (outputTruncation: unknown) => [{ kind: "run.finished", data: { outputTruncation } }] as unknown as OmegaAgentObservation[];
  it("reads a byte_limit marker with sizes and no providerStopReason", () => {
    const marker = { reason: "byte_limit", limitBytes: 10, keptBytes: 10, originalBytes: 30 };
    expect(outputTruncationOf(finished(marker))).toEqual(marker);
  });
  it("drops a byte_limit marker whose sizes are missing", () => {
    expect(outputTruncationOf(finished({ reason: "byte_limit", limitBytes: 10 }))).toBeUndefined();
  });
});
