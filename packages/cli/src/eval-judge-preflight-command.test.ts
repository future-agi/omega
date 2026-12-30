import { describe, expect, it, vi } from "vitest";
import { useEvalProject } from "./eval-cli.test-helper.js";

const DESK = { id: "desk", name: "Desk", instructions: "Help with returns.", model: "desk-model" };
const GOOD = {
  id: "good",
  input: "Hi",
  judges: [{ kind: "output.contains", params: { text: "Hello" } }],
};

describe("a judge that cannot score is refused before the first model call", {
  timeout: 120_000,
}, () => {
  const { json, model, omega } = useEvalProject();
  const route = (url: string) => {
    vi.stubEnv("OMEGA_MODEL_API_KEY", "test-key-0000");
    return [
      "--provider",
      "chat-completions",
      "--provider-id",
      "desk-model",
      "--base-url",
      url,
      "--model",
      "small",
    ];
  };

  it.each([
    [
      { id: "same", kind: "output.exact", params: { value: "Hello." } },
      "Judge same of case last cannot score: output.exact requires string param: text.\nNothing was run.\n",
    ],
    [
      { kind: "output.regex", params: { pattern: "(" } },
      "Judge output.regex of case last cannot score: Invalid regular expression: /(/: Unterminated group.\nNothing was run.\n",
    ],
    [
      { kind: "model.judge", params: { rubric: "Is polite.", provider: "openai:big" } },
      `Judge model.judge of case last cannot score: its "provider" is "openai:big", and omega eval has only "desk-model". Leave "provider" out, or grade with another model from code: app.evaluate takes a judgeProvider.\nNothing was run.\n`,
    ],
  ])("omega eval: %j", async (judge, message) => {
    const { url, calls } = await model();
    const spec = await json("agent.json", DESK);
    const suite = await json("suite.json", {
      id: "s",
      cases: [GOOD, { id: "last", input: "Yo", judges: [judge] }],
    });
    const run = await omega("eval", "--spec", spec, "--suite", suite, ...route(url));
    expect(run).toEqual({ code: 1, stdout: "", stderr: message });
    expect(
      (await omega("eval", "--spec", spec, "--suite", suite, ...route(url), "--fail-on-regression"))
        .code,
    ).toBe(2);
    expect(calls).toEqual([]);
  });

  it("omega simulate refuses a model judge, and a judge without its setting", async () => {
    const { url, calls } = await model();
    const spec = await json("agent.json", DESK);
    for (const [judge, reason] of [
      [
        { kind: "model.judge", params: { rubric: "Is polite." } },
        "omega simulate has no model judge. omega eval has one, also for a case with several turns.",
      ],
      [{ kind: "tool.called" }, "tool.called requires string param: name."],
    ] as const) {
      const scenario = await json("scenario.json", {
        id: "talk",
        turns: [
          { id: "one", input: "Hi" },
          { id: "two", input: "Yo", judges: [judge] },
        ],
      });
      expect(
        await omega("simulate", "--spec", spec, "--scenario", scenario, ...route(url)),
      ).toEqual({
        code: 1,
        stdout: "",
        stderr: `Judge ${judge.kind} of turn two cannot score: ${reason}\nNothing was run.\n`,
      });
    }
    expect(calls).toEqual([]);
  });

  it("runs a conversation whose turns bring the text, and a judge that names the route it has", async () => {
    const { url, calls } = await model({
      text: "Hello.",
      verdict: { score: 1, passed: true, reason: "Polite." },
    });
    const spec = await json("agent.json", DESK);
    const suite = await json("suite.json", {
      id: "s",
      judges: [{ kind: "output.exact" }],
      cases: [
        {
          id: "talk",
          turns: [
            { input: "Hi", expectedOutput: "Hello." },
            { input: "Yo", expectedOutput: "Hello." },
          ],
          judges: [
            { kind: "model.judge", params: { rubric: "Is polite.", provider: "desk-model" } },
          ],
        },
      ],
    });
    expect(await omega("eval", "--spec", spec, "--suite", suite, ...route(url))).toMatchObject({
      code: 0,
      stderr: "",
    });
    expect(calls.map((call) => call.judge)).toEqual([false, true, false, true]);
  });
});
