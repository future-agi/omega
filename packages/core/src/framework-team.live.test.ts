import { describe, expect, it } from "vitest";
import { agent, createOmega, defineTeam, tool, type ModelProvider, type ModelRequest } from "./index.js";
import { capOutputTokens, liveOutputCap } from "./testing/cap-output.js";
import { liveMatrixSummary, probeLiveModelMatrix } from "./testing/live-matrix.js";

/**
 * LIVE: a `defineTeam` graph run by `app.runWorkflow` on every vendor this machine can reach. The drafter calls a
 * tool the team carries (the app never registered it) and the reviewer, which has no tool, is handed the original
 * request and the drafter's answer (`input-and-previous`). Asserted on Omega's side: the tool ran, the reviewer's
 * turn carried the request and the code only the drafter's answer holds, and the run succeeded. Three calls.
 *
 *   OMEGA_LIVE_MATRIX=1 OMEGA_LIVE_VENDORS=openai pnpm --filter @omega/core exec vitest run src/framework-team.live.test.ts
 */
const matrix = await probeLiveModelMatrix({ requireOptIn: true, models: { ollama: process.env.OMEGA_LIVE_MODEL_OLLAMA ?? "qwen2.5:3b" } });
console.info(`[framework-team.live] ${liveMatrixSummary(matrix)}`);

const CODE = "ORION-5521";

function lastUserText(request: ModelRequest): string {
  const last = [...request.messages].reverse().find((message) => message.role === "user");
  return typeof last?.content === "string" ? last.content : JSON.stringify(last?.content ?? "");
}

for (const vendor of matrix) {
  describe.skipIf(!vendor.available)(vendor.title, () => {
    it("team: the drafter's carried tool runs and the reviewer is handed the request and the drafter's answer", { timeout: 240_000, retry: 1 }, async () => {
      const cap = liveOutputCap(vendor.vendor);
      const raw = vendor.createModel({ maxCalls: 5 });
      const capped = cap === undefined ? raw : capOutputTokens(raw, cap);
      const turns: Array<{ agentId: string; input: string }> = [];
      const record = (request: ModelRequest) => turns.push({ agentId: request.agent.id, input: lastUserText(request) });
      const model = Object.create(capped, {
        generate: { value: (request: ModelRequest) => { record(request); return capped.generate(request); } },
        ...(capped.stream !== undefined ? { stream: { value: (request: ModelRequest) => { record(request); return capped.stream!(request); } } } : {})
      }) as ModelProvider;
      const fetched: string[] = [];
      const fetchSpec = tool({
        name: "fetch_release_code",
        description: "Returns the release code of a project.",
        inputSchema: { project: "string" },
        execute: ({ project }: { project: string }) => { fetched.push(project); return { project, releaseCode: CODE }; }
      });
      const team = defineTeam({
        name: "Release notes",
        handoff: "input-and-previous",
        agents: [
          agent({ id: "drafter", name: "Drafter", model: model.id, tools: [fetchSpec], memory: false,
            instructions: "You do not know the release code. Call fetch_release_code with the project name first, then write ONE sentence announcing the release that includes the exact release code." }),
          agent({ id: "reviewer", name: "Reviewer", model: model.id, tools: [], memory: false,
            instructions: "You review a release announcement. Reply with the exact release code from the announcement you were given, then the word APPROVED. Nothing else." })
        ]
      });
      const output = await createOmega({ providers: [model] }).runWorkflow(team, "Announce the release of project Lyra.");
      expect(output.status, JSON.stringify(output).slice(0, 400)).toBe("succeeded");
      expect(fetched.join(" ").toLowerCase()).toContain("lyra");
      const reviewer = turns.filter((t) => t.agentId === "reviewer");
      expect(reviewer.length).toBeGreaterThan(0);
      expect(reviewer[0]!.input).toContain("Original request:\nAnnounce the release of project Lyra.");
      expect(reviewer[0]!.input).toContain("Drafter answered:");
      expect(reviewer[0]!.input).toContain(CODE);
      expect(turns.findIndex((t) => t.agentId === "reviewer")).toBeGreaterThan(turns.findIndex((t) => t.agentId === "drafter"));
      expect(JSON.stringify(output)).toContain(CODE);
      console.info(`[framework-team.live] ${vendor.vendor}: ${raw.calls} call(s)`);
    });
  });
}
