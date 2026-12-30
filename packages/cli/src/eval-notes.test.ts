import { ToolRegistry, type EvalSuite } from "@omega/core";
import { describe, expect, it, vi } from "vitest";
import { modelJudgeNotes, standInToolNotes, unjudgedNotes, writeEvalNotes } from "./eval-notes.js";

const contains = { kind: "output.contains", params: { text: "Hi" } } as const;

describe("cases and turns that nothing judged", () => {
  it("are named, with an expectation the file format does not read", () => {
    const cases = [
      { id: "window", expectedOutputContains: "30 days" },
      { id: "photo", expected: "photo" },
      { id: "judged", judges: [contains], expected: "a note" },
    ];
    const example = `Write it as a judge: "judges": [{ "kind": "output.contains", "params": { "text": "..." } }]`;
    expect(unjudgedNotes({}, cases, "case")).toEqual([
      `"expectedOutputContains" is not read from a file (case window), so nothing compares the answer with it. ${example}`,
      `"expected" is not read from a file (case photo), so nothing compares the answer with it. ${example}`,
      "2 of 3 cases have no judge (cases window, photo): they pass whatever the agent answers.",
    ]);
    expect(unjudgedNotes({ judges: [] }, [{ id: "one", judges: [] }], "turn")).toEqual([
      "1 of 1 turns has no judge (turn one): it passes whatever the agent answers.",
    ]);
  });

  it("are none when the file or each case has a judge", () => {
    expect(unjudgedNotes({ judges: [contains] }, [{ id: "a" }], "case")).toEqual([]);
    expect(unjudgedNotes({}, [{ id: "a", judges: [contains] }], "case")).toEqual([]);
  });

  it("are cut after five names, without the escape sequences of a name", () => {
    const cases = ["\u001b[31ma\u001b[0m\nWarning: forged", "b", "c", "d", "e", "f"].map((id) => ({
      id,
    }));
    const [note] = unjudgedNotes({}, cases, "case");
    expect(note).toContain("b, c, d, e and 1 more)");
    expect(note).not.toMatch(/[\u001b\n]/u);
  });
});

describe("stand-in tools", () => {
  const tool = (name: string, metadata: Record<string, string | boolean>) => ({
    name,
    description: name,
    inputSchema: { type: "object" as const },
    annotations: { metadata },
    execute: async () => ({ content: "" }),
  });
  const tools = new ToolRegistry();
  tools.register(
    tool("lookup", {
      projectCapabilityStub: true,
      declaredIn: "/work/omega.capabilities.json",
    }) as never,
  );
  tools.register(tool("real", {}) as never);
  const called = (...names: string[]) => ({
    output: { toolResults: names.map((name) => ({ name })) as never },
  });

  it("are named when the agent called one, also in a turn or a repeated run", () => {
    const note =
      "Tool lookup is a stand-in: omega.capabilities.json declares it without code, so its calls always succeed and say nothing about the real tool. To test your code, run the suite with app.evaluate.";
    expect(standInToolNotes([called("lookup", "real")], tools)).toEqual([note]);
    expect(standInToolNotes([{ ...called(), turnResults: [called("lookup")] }], tools)).toEqual([
      note,
    ]);
    expect(
      standInToolNotes([{ ...called(), samples: [called("lookup"), called("lookup")] }], tools),
    ).toEqual([note]);
  });

  it("are not named when only tools with code were called, or none", () => {
    expect(standInToolNotes([called("real", "unknown"), called()], tools)).toEqual([]);
  });
});

describe("the model that graded", () => {
  const suite = (params: object): EvalSuite => ({
    id: "s",
    cases: [
      {
        id: "a",
        input: "Hi",
        judges: [{ id: "photo", kind: "model.judge", params: { rubric: "r", ...params } }],
      },
    ],
  });
  const graded = (model: string) => [
    { judgeResults: [{ id: "photo", kind: "model.judge", metadata: { model } }] as never },
  ];

  it("is named when the judge asked for another one, and a temperature is said not to be sent", () => {
    expect(
      modelJudgeNotes(
        suite({ model: "gpt-4.1", temperature: 0.7 }),
        graded("gpt-4o-mini"),
        "gpt-4o-mini",
      ),
    ).toEqual([
      "Judge photo names the model gpt-4.1, but gpt-4o-mini graded: omega eval grades with the model it runs the agent on. To grade with another model, run the suite from code with app.evaluate and its judgeProvider.",
      "Judge photo sets temperature 0.7, which is not sent: the model grades at its own default.",
    ]);
  });

  it.each(["gpt-4o-mini", "openai:gpt-4o-mini", "gpt-4o-mini-2024-07-18", undefined])(
    "is no note for %s",
    (model) => {
      expect(modelJudgeNotes(suite({ model }), graded("gpt-4o-mini"), "gpt-4o-mini")).toEqual([]);
    },
  );

  it("is no note for a case that no model graded", () => {
    expect(modelJudgeNotes(suite({ model: "other" }), [{ judgeResults: [] }], "small")).toEqual([]);
  });

  it("never shows a key the endpoint sends back as its name", () => {
    const key = "blue-lamp-on-desk-42".repeat(9);
    const [note] = modelJudgeNotes(suite({ model: "other" }), graded(key), "small", [key]);
    expect(note).toContain("but [redacted] graded");
    expect(note).not.toContain("blue-lamp");
  });
});

it("writes each note as a line on standard error", () => {
  const write = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  writeEvalNotes(["one", "two"]);
  expect(write.mock.calls.map(([text]) => text)).toEqual(["Warning: one\n", "Warning: two\n"]);
  write.mockRestore();
});
