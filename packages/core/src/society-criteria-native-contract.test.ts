import { describe, expect, it } from "vitest";
import { runSocietyTree } from "./society-tree.js";
import { createVertexGeminiStreamingProvider } from "./vertex-gemini-stream.js";

describe("typed society charter criteria reach native planning", () => {
  it("preserves exact parent criteria and each child's own criteria without assigning sibling requirements", async () => {
    const seen: string[] = [];
    const provider = createVertexGeminiStreamingProvider({
      serviceAccount: { client_email: "fixture@example.invalid", private_key: "unused" },
      project: "fixture", location: "global", model: "gemini-3.5-flash", reasoningEffort: "medium", tokenSource: async () => "fixture-token",
      fetch: async (_url, init) => {
        const body = JSON.parse(String(init?.body));
        const prompt = body.contents[0].parts[0].text as string;
        seen.push(prompt);
        expect(body.generationConfig.thinkingConfig.thinkingLevel).toBe("MEDIUM");
        const text = JSON.stringify({ mode: "society", rationale: "Separate evidence and synthesis", subtasks: [
          { id: "subtask-1", objective: "Collect source references", role: "explore", dependsOn: [], successCriterion: "Sources recorded" },
          { id: "subtask-2", objective: "Write the conclusion", role: "package", dependsOn: ["subtask-1"], successCriterion: "Conclusion recorded" },
        ] });
        return Response.json({ candidates: [{ content: { parts: [{ text }] }, finishReason: "STOP" }] });
      },
    });
    const criteria = ["PARENT: preserve all source references", `PARENT: preserve this exact long requirement ${"without truncation ".repeat(20)}`];
    const childCriteria = ["MEMORY: durable recall is evidenced", "RUNTIME: cancellation is evidenced"];
    const charter = { goal: "Parent review", successCriteria: criteria, budget: { steps: 8, depthRemaining: 2 }, authorityScope: ["execute", "delegate"] };
    const result = await runSocietyTree(charter, [
      { id: "analyst", name: "Analyst", capabilities: "researcher" },
      { id: "writer", name: "Writer", capabilities: "implementer" },
      { id: "reviewer", name: "Reviewer", capabilities: "critic" },
    ], { societyId: "root" }, {
      spanOfControl: 10,
      initialSubSocietyCharters: ["Memory branch", "Runtime branch"].map((goal, index) => ({
        goal, successCriteria: [childCriteria[index]!], budget: { steps: 4, depthRemaining: 1 }, authorityScope: ["execute"],
      })),
      runtimeOptions: { decompositionProvider: provider, maxPeerRounds: 0, workerExecutor: async () => "Sources recorded. Conclusion recorded." },
    });
    expect(result.rootNode.charter.successCriteria).toEqual(criteria);
    const scope = (goal: string): string[] => {
      const prompt = seen.find((text) => text.startsWith(`Task instruction:\nSociety goal: ${goal}\n`));
      expect(prompt).toBeDefined();
      const line = prompt?.split("\n").find((text) => text.startsWith("Assigned society success criteria (all required): "));
      expect(line).toBeDefined();
      return JSON.parse(line!.slice("Assigned society success criteria (all required): ".length)) as string[];
    };
    expect(scope("Parent review")).toEqual(criteria);
    expect(scope("Memory branch")).toEqual([childCriteria[0]]);
    expect(scope("Runtime branch")).toEqual([childCriteria[1]]);
  });
});
