import { describe, expect, it } from "vitest";
import { validateAgentSpec } from "../schema.js";

// Independent controls for f042's whole-result warning assertion. These must
// remain green when the accepted missing-tools warning hunk is scratch-reverted.
describe("ruling 713 explicit-tools controls", () => {
  for (const mode of ["local", "docker"] as const) {
    it(`tools: [] is warning-free for ${mode}, including all host-only fields`, () => {
      expect(validateAgentSpec({
        id: "remote", name: "Remote", instructions: "Answer.", model: "echo", tools: [],
        sandbox: { mode, image: "omega-agent-sandbox:latest", inheritEnv: true, secretEnv: ["Q8_HOST"], root: "/workspace" }
      })).toEqual({ ok: true, issues: [] });
    });
  }
});
