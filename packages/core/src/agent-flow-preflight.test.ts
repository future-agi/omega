import { describe, expect, it } from "vitest";
import { createAgentFlow } from "./agent-flow.js";
import { agent, createOmega } from "./framework.js";
import { functionModel } from "./testing/scripted-model.js";
import { defineTool } from "./tools.js";

describe("compiled flow admission (#3014 P2 #1)", () => {
  it.each(["runWorkflow", "resumeWorkflow"] as const)(
    "%s leaves shared tools and guardrails unchanged when a per-run override is refused", async (entry) => {
      const model = functionModel({ respond: () => "unused" });
      const base = (id: string) => ({ id, name: id, instructions: "Reply briefly.", model: model.id });
      const originalCheck = () => ({ action: "pass" as const });
      const source = agent({ ...base("A"), guardrails: [
        { id: "review", description: "Review the reply.", severity: "block", check: originalCheck }
      ] });
      const app = createOmega({ agents: [source, agent(base("B")), agent(base("Writer"))], providers: [model] });
      const { workflow } = createAgentFlow({ flow: "A, B -> Writer", app });
      const tool = defineTool({ name: "run-note", description: "Return a note.", inputSchema: { type: "object" }, execute: () => "note" });
      const override = {
        spec: { ...source.spec, tools: [tool.name], handoffPolicies: [{ toAgentId: "Writer", requireApproval: true }] },
        tools: [tool], guardrailChecks: [{ id: "review", check: () => ({ action: "pass" as const }) }]
      };
      const options = { agents: [override] };
      const attempt = async () => {
        if (entry === "runWorkflow") return app.runWorkflow(workflow, "start", options);
        const before = workflow.nodes.find((node) => node.label === "A")!.id;
        const paused = await app.runWorkflow(workflow, "start", { breakpoints: { before: [before] } });
        expect(paused.status).toBe("waiting");
        return app.resumeWorkflow(workflow, "start", { ...options, checkpoint: paused.checkpoints.at(-1)! });
      };

      expect(app.tools.get(tool.name)).toBeUndefined();
      expect(app.runtime.guardrailChecks.resolve("A", "review")?.check).toBe(originalCheck);
      await expect(attempt()).rejects.toMatchObject({ code: "approval_across_parallel_step", agentId: "A", stepIndex: 0 });
      expect.soft(app.tools.get(tool.name)).toBeUndefined();
      expect.soft(app.runtime.guardrailChecks.resolve("A", "review")?.check).toBe(originalCheck);
      expect(model.calls).toBe(0);
    }
  );
});
