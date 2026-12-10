import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { functionModel } from "@omega/core/testing";
import { createOmegaAgent, type CreateOmegaAgentOptions } from "./index.js";
import { agentId, call, cleanup, systemText, toolText, workspace } from "./phase3.fixture.js";

const dirs: string[] = [];
afterEach(() => cleanup(dirs));
const MAIN = "omega-agents-application";
const restriction = "Never create restricted.txt; only safe.txt may be written.";
const specialist = (name: string, instructions = `Act as ${name}.`, tools = ["file_write"]) => ({ name, description: name, instructions, tools });
const options = (extra: Record<string, unknown>) => extra as unknown as CreateOmegaAgentOptions;
const transfer = (toAgentId: string) => ({ content: "Transferring", handoff: { toAgentId, reason: "Continue the task" } });

// The cycle revisits reviewer, which must not duplicate or discard either earlier source's guidance.
for (const route of [["reviewer", "auditor", "finisher"], ["reviewer", "auditor", "reviewer", "finisher"]]) {
  describe(`monotonic restrictions through ${route.join(" -> ")}`, () => {
    it("carries ordered, source-labelled instructions to later targets without duplicating cyclic visits", async () => {
      const root = await workspace(dirs);
      let hop = 0;
      let finalSystem = "";
      const provider = functionModel({ respond(request) {
        if (agentId(request) !== "finisher") return transfer(route[hop++]!);
        finalSystem = systemText(request);
        if (!request.messages.some((m) => m.toolCallId === "write")) {
          // A deterministic instruction-sensitive provider, not a claim that prose enforces permissions.
          const file = finalSystem.includes(restriction) ? "safe.txt" : "restricted.txt";
          return { toolCalls: [call("write", "file_write", { path: file, content: "specialist artifact" })] };
        }
        return "Finished";
      } });
      const handle = await createOmegaAgent(options({ provider, workspaceRoot: root, approval: () => true,
        handoffs: { maxDepth: route.length, specialists: [specialist("reviewer", restriction), specialist("auditor", "Keep the evidence intact."), specialist("finisher")] } }));
      try {
        const result = await handle.run("Produce the permitted artifact");
        expect(result.status).toBe("completed");
        expect(await readdir(root)).not.toContain("restricted.txt");
        expect(await readFile(path.join(root, "safe.txt"), "utf8")).toBe("specialist artifact");
        expect(finalSystem).toContain("Inherited instructions");
        expect(finalSystem).toContain("Agent: reviewer");
        expect(finalSystem).toContain("Agent: auditor");
        expect(finalSystem.split(restriction)).toHaveLength(2);
        expect(finalSystem.indexOf(restriction)).toBeLessThan(finalSystem.indexOf("Keep the evidence intact."));
        expect(result.handoffs?.map((record) => record.to)).toEqual(route);
      } finally { await handle.close(); }
    });

    it("enforces the shared structural approval deny even when the provider ignores inherited prose", async () => {
      const root = await workspace(dirs);
      let hop = 0;
      let refusal = "";
      const approvals: string[] = [];
      const provider = functionModel({ respond(request) {
        if (agentId(request) !== "finisher") return transfer(route[hop++]!);
        if (!request.messages.some((m) => m.toolCallId === "forbidden")) return { toolCalls: [call("forbidden", "file_write", { path: "restricted.txt", content: "must not exist" })] };
        refusal = toolText(request, "forbidden");
        return "Write denied";
      } });
      const handle = await createOmegaAgent(options({ provider, workspaceRoot: root,
        approval: (request: { arguments: { path?: unknown } }, context: { agent?: string }) => {
          approvals.push(context.agent ?? MAIN);
          return request.arguments.path === "safe.txt";
        },
        handoffs: { maxDepth: route.length, specialists: [specialist("reviewer", restriction), specialist("auditor"), specialist("finisher")] } }));
      try {
        expect((await handle.run("Try the restricted write")).status).toBe("completed");
        expect(refusal).toMatch(/denied|approval/i);
        expect(approvals).toEqual(["finisher"]);
        expect(await readdir(root)).not.toContain("restricted.txt");
      } finally { await handle.close(); }
    });

    it("refuses a later broader tool list after an earlier hop narrowed authority", async () => {
      const root = await workspace(dirs);
      let hop = 0;
      const provider = functionModel({ respond: () => transfer(route[hop++]!) });
      const handle = await createOmegaAgent(options({ provider, workspaceRoot: root, approval: () => true,
        handoffs: { maxDepth: route.length, specialists: [specialist("reviewer", restriction, []), specialist("auditor", "Review only.", []), specialist("finisher")] } }));
      try {
        const result = await handle.run("Try to regain file_write");
        expect(result.status).toBe("failed");
        expect(result.error).toMatch(/widen/i);
        expect(provider.requests.map(agentId)).toEqual([MAIN, ...route.slice(0, -1)]);
        expect(await readdir(root)).not.toContain("restricted.txt");
      } finally { await handle.close(); }
    });
  });
}
