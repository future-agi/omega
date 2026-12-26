import { describe, expect, it } from "vitest";
import type { ModelProvider, ModelRequest, TraceEvent } from "@omega/core";
import { createChatModelSkepticVerifier } from "./omega-runtime.js";
import {
  createRefusedAnswers,
  isSameAnswer,
  withoutSameAnswer,
  refusedAnswerLine,
  SEND_BACK,
  sendBackWords,
  type RefusedAnswer,
} from "./refused-answer.js";
import {
  DUPLICATE_DRIVE_TASK_TREE_MESSAGE,
  DUPLICATE_RUN_TASK_TREE_MESSAGE,
} from "./task-tree-reminder.js";

const refusal = (refutation: string, exhausted: boolean): TraceEvent =>
  ({
    kind: "model.adversarial_verify.refuted",
    runId: "r",
    traceId: "t",
    data: { refutation, exhausted },
  }) as never;

it("the same answer is only the same text", () => {
  expect(isSameAnswer("Made 3 files.\n", "Made 3 files.")).toBe(true);
  for (const [last, shown] of [
    ["Made 4 files.", "Made 3 files."],
    ["Made 3 files.\nRun ./test.", "Made 3 files."],
    ["Made 3 files.", undefined],
    ["", ""],
  ] as const)
    expect(isSameAnswer(last, shown), last).toBe(false);
});

describe("a last answer that comes in pieces, behind a refused one", () => {
  const SHOWN = "Made 3 files.\nRun ./test.";
  /** What a chat prints that writes each word as it comes. */
  const printed = (
    pieces: readonly string[],
    end = "model.stream.completed",
    shown: () => string | undefined = () => SHOWN,
  ): string => {
    let text = "";
    const handle = withoutSameAnswer(shown, (event) => {
      if (event.kind === "model.stream.delta") text += String(event.content);
    });
    handle({ kind: "model.stream.started" });
    for (const content of pieces) handle({ kind: "model.stream.delta", content });
    handle({ kind: end as "model.stream.completed" });
    return text;
  };

  it("is not printed when it is the same to its end", () => {
    for (const pieces of [[SHOWN], ["Made ", "3 files.\n", "Run ./test."], ["\n", SHOWN, "\n\n"]])
      expect(printed(pieces)).toBe("");
  });

  it("is printed whole when one word is another one, when it goes on, or when it stops short", () => {
    for (const pieces of [
      ["Made ", "4 files.\n", "Run ./test."],
      [SHOWN, "\n", "It has sound."],
      ["Made 3 ", "files."],
    ])
      expect(printed(pieces)).toBe(pieces.join(""));
    // Words before a tool call are no last answer, and without a refusal nothing is kept back.
    expect(printed(["Made 3"], "model.stream.tool_call")).toBe("Made 3");
    expect(printed([SHOWN], undefined, () => undefined)).toBe(SHOWN);
  });

  it("begins anew with each request, and a draft that was taken back is gone", () => {
    let text = "";
    const handle = withoutSameAnswer(
      () => SHOWN,
      (event) => {
        if (event.kind === "model.stream.delta") text += String(event.content);
      },
    );
    handle({ kind: "model.stream.delta", content: "Made 3" });
    handle({ kind: "model.stream.retracted" });
    handle({ kind: "model.stream.delta", content: "Other words." });
    handle({ kind: "model.stream.completed" });
    handle({ kind: "model.stream.delta", content: SHOWN });
    handle({ kind: "model.stream.completed" });
    expect(text).toBe("Other words.");
  });
});

describe("a refused answer", () => {
  const start = () => {
    const shown: RefusedAnswer[] = [];
    return { shown, answers: createRefusedAnswers((refused) => shown.push(refused)) };
  };
  const game = { answer: "Made index.html. Open it in a browser.", flaw: "no thousands of agents" };

  it("is shown once the agent goes back to work, and only then", () => {
    const { shown, answers } = start();
    expect(answers.refused(game)).toBe(true);
    expect(shown).toEqual([]);
    expect(answers.observe({ ...refusal(game.flaw, false), kind: "model.requested" })).toBe(false);
    expect(answers.observe(refusal("what a member's check found", false))).toBe(false);
    expect(shown).toEqual([]);
    expect(answers.observe(refusal(game.flaw, false))).toBe(true);
    expect(shown).toEqual([game]);
    expect(answers.observe(refusal(game.flaw, false))).toBe(false);
  });

  it("is not shown when it is itself the answer that is delivered", () => {
    const { shown, answers } = start();
    answers.refused(game);
    expect(answers.observe(refusal(game.flaw, true))).toBe(false);
    expect(shown).toEqual([]);
  });

  it("is shown once a turn, however often the same words come back, and again in the next turn", () => {
    const { shown, answers } = start();
    for (const flaw of ["one", "two"]) {
      answers.refused({ ...game, flaw });
      expect(answers.observe(refusal(flaw, false))).toBe(true);
    }
    expect(shown).toHaveLength(1);
    answers.newTurn();
    answers.refused(game);
    answers.observe(refusal(game.flaw, false));
    expect(shown).toHaveLength(2);
  });

  it("what Omega itself told the model about a second start of the same tree is no answer to show", () => {
    const { shown, answers } = start();
    answers.refused(game);
    answers.observe(refusal(game.flaw, false));
    for (const answer of [
      DUPLICATE_RUN_TASK_TREE_MESSAGE,
      `${DUPLICATE_DRIVE_TASK_TREE_MESSAGE}\n`,
    ]) {
      expect(answers.refused({ answer, flaw: "not done" })).toBe(false);
      expect(answers.observe(refusal("not done", false))).toBe(false);
    }
    expect(shown).toEqual([game]);
    expect(answers.takeRows()).toHaveLength(1);
  });

  it("a screen that cannot draw it does not end the work", async () => {
    const answers = createRefusedAnswers(() => {
      throw new Error("no screen");
    });
    const sink = { record: async (): Promise<void> => undefined };
    answers.listen(sink as never);
    answers.refused(game);
    await expect(
      (sink.record as (event: TraceEvent) => Promise<void>)(refusal(game.flaw, false)),
    ).resolves.toBeUndefined();
  });

  it("gives the conversation what the person has read, once", () => {
    const { answers } = start();
    expect(answers.takeRows()).toEqual([]);
    for (const [answer, flaw] of [
      ["Made a.js.", "a.js is empty"],
      ["Made a.js.", "still empty"],
      ["Filled a.js.", "no test"],
    ] as const) {
      answers.refused({ answer, flaw });
      answers.observe(refusal(flaw, false));
    }
    expect(answers.takeRows()).toEqual([
      {
        role: "assistant",
        content:
          "Made a.js.\n\n[a check found something in this answer: a.js is empty. Omega went on working after it]",
      },
      {
        role: "assistant",
        content:
          "Filled a.js.\n\n[a check found something in this answer: no test. Omega went on working after it]",
      },
    ]);
    expect(answers.takeRows()).toEqual([]);
    answers.refused(game);
    answers.observe(refusal(game.flaw, false));
    answers.newTurn();
    expect(answers.takeRows()).toEqual([]);
  });

  it("has to say something", () => {
    const { answers } = start();
    expect(answers.refused({ answer: "  \n", flaw: "empty" })).toBe(false);
  });

  it("listens to a sink without taking its events away", async () => {
    const { shown, answers } = start();
    const kept: TraceEvent[] = [];
    const sink = {
      record: async (event: TraceEvent): Promise<void> => {
        kept.push(event);
      },
    };
    answers.listen(sink);
    answers.refused(game);
    await sink.record(refusal(game.flaw, false));
    expect(kept).toHaveLength(1);
    expect(shown).toEqual([game]);
  });

  it("has one line below it, bounded, with no key in it", () => {
    expect(refusedAnswerLine("mul.js still adds")).toBe(
      "↻ A second look found: mul.js still adds. Omega works on it.",
    );
    const key = ["sk", "ant", "api03", "not-a-real-key-0123456789abcdef"].join("-");
    const line = refusedAnswerLine(
      `ANTHROPIC_API_KEY=${key} is printed\nby a.js ${"x ".repeat(400)}`,
    );
    expect(line).not.toContain(key);
    expect(line).not.toContain("\n");
    expect(line.length).toBeLessThan(400);
  });
});

describe("the second model of a surface that shows a refused answer", () => {
  const ask = async (reply: string, onRefused?: (refused: RefusedAnswer) => boolean) => {
    const requests: ModelRequest[] = [];
    const provider: ModelProvider = {
      id: "fixture",
      supports: ["text"],
      generate: async (request) => {
        requests.push(request);
        return { content: reply };
      },
    };
    const { verifier } = createChatModelSkepticVerifier({
      provider,
      getProvider: () => provider,
      getRunSignal: () => undefined,
      model: "fixture",
      ...(onRefused !== undefined ? { onRefused } : {}),
    }) as {
      verifier: {
        verify(
          input: object,
        ): Promise<{ accept: boolean; refutation?: string; [SEND_BACK]?: string }>;
      };
    };
    const verdict = await verifier.verify({
      task: "make add.js and mul.js",
      claimedSolution: "Made both.",
      toolCalls: [{ id: "1", name: "file_write", readOnly: false, ok: true }],
    });
    return { verdict, prompt: String(requests[0]?.messages.at(-1)?.content) };
  };
  const WRONG = "VERDICT: WRONG\nFLAW: mul.js is missing";

  it("hands the refused answer over with words for the agent", async () => {
    const refused: RefusedAnswer[] = [];
    const { verdict, prompt } = await ask(WRONG, (one) => {
      refused.push(one);
      return true;
    });
    expect(refused).toEqual([{ answer: "Made both.", flaw: "mul.js is missing" }]);
    expect(prompt).toBe((await ask(WRONG)).prompt);
    expect(verdict).toMatchObject({
      accept: false,
      refutation: "mul.js is missing",
      [SEND_BACK]: sendBackWords("mul.js is missing"),
    });
    expect(verdict[SEND_BACK]).toMatch(/^\[ADVERSARIAL-VERIFY\] .*found: mul\.js is missing\. /u);
    // It stands among the person's messages, so it says that it is none, and whose rule it holds.
    expect(verdict[SEND_BACK]).toContain("comes from Omega, not from the person");
    expect(verdict[SEND_BACK]).toContain(
      "What they asked for and what they forbade before still holds.",
    );
    expect(verdict[SEND_BACK]).toContain("(a rule of Omega for this step, not of the person)");
  });

  it("says when it begins to look and when it has ended, also when its call fails, and nothing when it does not look", async () => {
    const said: string[] = [];
    const look = async (
      generate: ModelProvider["generate"],
      task = "make add.js",
    ): Promise<void> => {
      const provider: ModelProvider = {
        id: "fixture",
        supports: ["text"],
        generate: async (request) => {
          said.push("asks");
          return await generate(request);
        },
      };
      const { verifier } = createChatModelSkepticVerifier({
        provider,
        getProvider: () => provider,
        getRunSignal: () => undefined,
        model: "fixture",
        onCheck: () => {
          said.push("begins");
          return () => void said.push("ends");
        },
      }) as { verifier: { verify(input: object): Promise<unknown> } };
      const toolCalls =
        task === "hello" ? [] : [{ id: "1", name: "file_write", readOnly: false, ok: true }];
      await verifier.verify({ task, claimedSolution: "Made.", toolCalls });
    };
    await look(async () => ({ content: "VERDICT: CORRECT" }));
    expect(said).toEqual(["begins", "asks", "ends"]);
    said.length = 0;
    await look(() => Promise.reject(new Error("no answer")));
    expect([said.at(0), said.at(-1)]).toEqual(["begins", "ends"]);
    expect(said.filter((one) => one !== "asks")).toEqual(["begins", "ends"]);
    said.length = 0;
    await look(async () => ({ content: "VERDICT: CORRECT" }), "hello");
    expect(said).toEqual([]);
  });

  it("keeps the runtime's sentence where the surface does not show it, and asks as before without a surface", async () => {
    expect((await ask(WRONG, () => false)).verdict[SEND_BACK]).toBeUndefined();
    const { verdict, prompt } = await ask(WRONG);
    expect(verdict[SEND_BACK]).toBeUndefined();
    expect(prompt).toContain("You are an ADVERSARIAL VERIFIER.");
  });

  it("hands nothing over for an answer it accepts, or when its call gave no judgement", async () => {
    for (const reply of ["VERDICT: CORRECT", ""]) {
      const { verdict } = await ask(reply, () => {
        throw new Error("not a refusal");
      });
      expect(verdict[SEND_BACK]).toBeUndefined();
    }
  });
});
