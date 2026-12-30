import { describe, expect, it } from "vitest";
import { useEvalProject } from "./eval-cli.test-helper.js";

const agent = {
  id: "desk",
  name: "Desk",
  instructions: "Help with returns.",
  model: "openai:gpt-4o-mini",
};
const key = "sk-test-key-that-must-not-print-0123456789";

describe("the reason under a failed case of `omega eval`", () => {
  const project = useEvalProject();

  it("is each failed required judge with what it found, after the answer", async () => {
    const spec = await project.json("omega.agent.json", { ...agent, model: "echo" });
    const suite = await project.json("s.json", {
      id: "desk",
      cases: [
        {
          id: "right",
          input: "30 days",
          judges: [{ kind: "output.contains", params: { text: "30 days" } }],
        },
        {
          id: "wrong",
          input: "Hello",
          judges: [
            { id: "window", kind: "output.contains", params: { text: "30 days" } },
            { id: "polite", kind: "output.contains", required: false, params: { text: "please" } },
          ],
        },
      ],
    });

    const { stdout, code } = await project.omega("eval", "--spec", spec, "--suite", suite);

    expect(code).toBe(1);
    expect(
      stdout
        .replace(/trace_[\w-]+/g, "T")
        .split("\n")
        .slice(6),
    ).toEqual([
      "- right: passed score=1.000 trace=T",
      "- wrong: failed score=0.000 trace=T; failed: window",
      "  output: Echo: Hello",
      '  reason: window: Output contained 0/1 expected text fragment(s). Missing expected text: "30 days".',
      "",
    ]);
  });

  it("is the grading model's own reason, on one line and without the key", async () => {
    const model = await project.model({
      verdict: { score: 0, passed: false, reason: `It never asks for a photo.\nKey ${key}` },
    });
    const spec = await project.json("omega.agent.json", agent);
    const suite = await project.json("s.json", {
      id: "desk",
      cases: [
        {
          id: "damaged",
          input: "My blender arrived cracked.",
          judges: [
            { id: "asks-photo", kind: "model.judge", params: { rubric: "asks for a photo" } },
          ],
        },
      ],
    });
    process.env.DESK_KEY = key;
    try {
      const { stdout, stderr } = await project.omega(
        "eval",
        "--spec",
        spec,
        "--suite",
        suite,
        "--provider",
        "chat-completions",
        "--provider-id",
        "openai:gpt-4o-mini",
        "--base-url",
        model.url,
        "--model",
        "gpt-4o-mini",
        "--api-key-env",
        "DESK_KEY",
      );
      expect(stdout).toMatch(
        /\n {2}reason: asks-photo: It never asks for a photo\. Key \[redacted\S*\n/,
      );
      expect(stdout + stderr).not.toContain(key);
    } finally {
      delete process.env.DESK_KEY;
    }
  });
});
