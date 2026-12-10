import {
  agent, agentStep, AgentWorkflowRunner, defineTool, defineWorkflow, InMemoryWorkflowRunStore,
  OmegaRuntime, ProviderRegistry, ToolRegistry, type JsonObject
} from "@omega/core";
import { scriptedModel } from "@omega/core/testing";
import { runFromRecord } from "@omega/studio-protocol";
import { expect } from "vitest";

/** Fields served by the fixture Studio join. Both errors must survive core with identical text. */
export async function channelRefusal(origin: "guardrail" | "tool", partialFiles = false) {
  const error = 'Guardrail "visitor-records" blocked the answer: Blocked by the "visitor-records" guardrail.';
  const lookup = defineTool({ name: "visitor_lookup", description: "Look up visits", inputSchema: { type: "object" },
    execute() { throw new Error(error); } });
  const model = scriptedModel({ id: "visitor-model", turns: origin === "guardrail" ? ["Draft answer"] : [
    { toolCalls: [{ id: "lookup", name: lookup.name, arguments: {} }] }
  ] });
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model), tools: new ToolRegistry({ toolErrors: "raise" }).register(lookup) });
  const helper = agent({ id: "visitor-helper", name: "Visitor helper", instructions: "Look up visits", model: model.id, tools: [lookup],
    guardrails: origin === "tool" ? [] : [{ id: "visitor-records", description: "Withhold visitor records", severity: "block", stages: ["output"],
      check: () => ({ action: "block", reason: 'Blocked by the "visitor-records" guardrail.' }) }] });
  const workflow = defineWorkflow({ name: "Visits", steps: [agentStep("answer", helper, { inline: true })] }).workflow;
  const input = { input: "Who visited?" };
  const result = await new AgentWorkflowRunner({ runtime }).run(workflow, input);
  const record = await new InMemoryWorkflowRunStore().save({ workflow, input, run: result, streamEvents: [] });
  const run = runFromRecord(record);
  expect(run.status).toBe(origin === "guardrail" ? "refused" : "failed");
  const failedStep = run.steps.find(step => step.nodeId === "answer" && step.status === "failed");
  expect(failedStep?.error).toBe(error);
  expect(failedStep?.metadata?.refusal).toEqual(origin === "guardrail" ? { kind: "policy" } : undefined);
  expect(run.output).toMatchObject({ error });
  // Core supplies the failure. Only the partial files in the Studio output envelope are synthetic.
  const output = partialFiles ? { ...(run.output as JsonObject), content: ["visitor-list.txt", "visit-times.txt"].map(filename => ({
    type: "file", filename, mimeType: "text/plain", data: Buffer.from("partial draft").toString("base64")
  })) } : run.output;
  return { status: run.status, output, steps: run.steps, metadata: run.metadata };
}

export const channelRefusalReplies = [
  ["guardrail", false, "I could not finish this request because a safety or policy check stopped it. No files were sent.\n\nIf you think the check is wrong, ask your admin to review it."],
  ["tool", false, "I could not finish this request because something failed partway through. Send your message again to retry."],
  ["guardrail", true, "None of the 2 files were sent. I could not finish this request because a safety or policy check stopped it.\n\nIf you think the check is wrong, ask your admin to review it."],
  ["tool", true, "None of the 2 files were sent. I could not finish this request because something failed partway through.\n\nSend your message again to retry."]
] as const;
