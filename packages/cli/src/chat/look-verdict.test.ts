import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ModelProvider, ModelRequest } from "@omega/core";
import { formatVerificationCaveat } from "./interactive-verification.js";
import {
  asksForALook,
  waitsForAYes,
  endsWithAQuestion,
  FINDING_AGENT,
  findingPrompt,
  hasFilesSince,
  lookNoteOf,
  personalCaveat,
} from "./look-verdict.js";
import { createChatModelSkepticVerifier } from "./omega-runtime.js";
import { readWorkspaceDiff } from "./tui/workspace-diff.js";
import {
  onlySaysWhatChanged,
  SEND_BACK,
  sendBackWords,
  type RefusedAnswer,
  withWhatChanged,
} from "./refused-answer.js";

type Verdict = {
  readonly accept: boolean;
  readonly refutation?: string;
  readonly repair?: string;
  readonly verificationUnavailable?: string;
  readonly [SEND_BACK]?: string;
};

const WROTE = { name: "file_write", readOnly: false, ok: true };
const SHELL = { name: "shell", readOnly: false, ok: true };
const RED_GREEN = { kind: "red-green", failingCommand: "npm test", passingCommand: "npm test" };
/** A command ran, and the folder is as it was. */
const NOTHING_MADE = { toolCalls: [SHELL], review: { hasNewFiles: false } };
const DELEGATED = { name: "run_task_tree", readOnly: false, ok: true };

/** What the look says, and what is said about its flaw after that. */
type Reply = string | readonly [look: string, about: string];

/** One look with this reply at this answer: the verdict, and what the surface was given to show. */
async function look(
  reply: Reply,
  answer = "Made both.",
  given: {
    readonly toolCalls?: readonly object[];
    readonly review?: object;
    readonly provider?: Partial<ModelProvider>;
    readonly namesKind?: boolean;
  } = {},
) {
  const refused: RefusedAnswer[] = [];
  const requests: ModelRequest[] = [];
  const provider: ModelProvider = {
    id: "fixture",
    supports: ["text"],
    generate: async (request) => {
      requests.push(request);
      const [verdict, about = ""] = typeof reply === "string" ? [reply] : reply;
      return { content: request.agent.id === FINDING_AGENT.id ? about : verdict };
    },
    ...given.provider,
  };
  const { verifier } = createChatModelSkepticVerifier({
    provider,
    getProvider: () => provider,
    getRunSignal: () => undefined,
    model: "fixture",
    namesKind: given.namesKind ?? true,
    onRefused: (one) => refused.push(one) > 0,
    ...(given.review !== undefined ? { getTurnReview: () => given.review! } : {}),
  }) as { verifier: { verify(input: object): Promise<Verdict> } };
  const verdict = await verifier.verify({
    task: "make add.js and mul.js",
    claimedSolution: answer,
    toolCalls: given.toolCalls ?? [WROTE],
  });
  return { verdict, refused, requests };
}

const no = (kind: string, flaw = "mul.js is missing", asks = "NO"): Reply => [
  `VERDICT: WRONG\nFLAW: ${flaw}`,
  `ASKS: ${asks}\nKIND: ${kind}`,
];
/** What the person reads below the answer that is delivered with this verdict. */
const lineOf = ({ refutation }: Verdict): string | undefined =>
  formatVerificationCaveat({
    metadata: {
      adversarialVerification: { status: "refuted", refutation, claim: `The check: ${refutation}` },
    },
  } as never);

describe("what is said about a flaw", () => {
  it("is one kind, in the forms in which models write it", () => {
    for (const [line, kind] of [
      ["KIND: MISSING", "missing"],
      ["kind: how.", "how"],
      ["**KIND:** EXTRA", "extra"],
      ["KIND = WRONG (the sum)", "wrong"],
      ["Here it is.\nKIND: TEST", "test"],
    ] as const)
      expect(lookNoteOf(line)).toEqual({ kind });
  });

  it("is no kind when there is none, two or another word", () => {
    for (const line of [
      "",
      "KIND: HOW or WRONG",
      "KIND: WRONG\nKIND: MISSING",
      "KIND: STYLE",
      "It says how.",
    ])
      expect(lookNoteOf(line)).toEqual({});
  });

  it("says whether the answer asks the person for something", () => {
    for (const line of ["ASKS: YES", "**ASKS:** yes, for the right to write", "asks = Yes."])
      expect(lookNoteOf(`${line}\nKIND: MISSING`)).toEqual({ kind: "missing", asks: true });
    expect(lookNoteOf("NO\nMISSING")).toEqual({ kind: "missing", asks: false });
    expect(lookNoteOf("YES\nHOW")).toEqual({ kind: "how", asks: true });
    expect(lookNoteOf("ASKS: NO, yes is not needed\nKIND: HOW")).toEqual({
      kind: "how",
      asks: false,
    });
  });

  it("says whether the person only wants to be told something", () => {
    for (const [reply, onlyTells] of [
      ["ASKS: NO\nWANTS: ANSWER\nKIND: MISSING", true],
      ["ASKS: NO\nWANTS: WORK\nKIND: MISSING", false],
      ["NO\nANSWER\nMISSING", true],
      ["**ASKS:** NO\n**WANTS:** Work.\n**KIND:** MISSING", false],
    ] as const)
      expect(lookNoteOf(reply)).toEqual({ kind: "missing", asks: false, onlyTells });
    expect(lookNoteOf("ASKS: NO\nKIND: MISSING")).toEqual({ kind: "missing", asks: false });
  });

  it("is asked with the task, the flaw, and the head and the end of a long answer", () => {
    const prompt = findingPrompt("make b.js", `HEAD${"x".repeat(20_000)}May I?`, "b.js is missing");
    for (const part of ["make b.js", "HEAD", "[...]", "May I?", "b.js is missing"])
      expect(prompt).toContain(part);
    expect(prompt.length).toBeLessThan(9_000);
  });
});

describe("an answer that ends with a question", () => {
  it.each([
    ["at its end", "docs is a file.\n\nMay I rename it to docs.txt?"],
    ["with words behind it", "Found it.\n\nShall I delete notes.txt? It is in no commit."],
    ["with its choices below", "Two ways:\n\nWhich one do you want?\n\n- rename it\n- replace it"],
    ["with a command below", "Shall I run this?\n\n```bash\ngit clean -f\n```"],
    ["in another language", "docs は ファイルです。\n\n名前を変えてもいいですか？"],
    ["alone", "Which folder?"],
  ])("%s", (_name, answer) => expect(endsWithAQuestion(answer)).toBe(true));

  it.each([
    ["an answer", "Made both.\n\nRun `npm test`."],
    ["a question that it answers itself", "What changed? The loop.\n\nThe tests pass."],
    ["an address", "It runs.\n\nOpen http://localhost:3000/?a=1 in a browser."],
    ["code", "Made it.\n\nIt uses `a ? b : c` now.\n\n```js\nconst x = a ? b : c;\n```"],
    ["nothing", ""],
  ])("is not %s", (_name, answer) => expect(endsWithAQuestion(answer)).toBe(false));
});

describe("what becomes of an answer that the look found something in", () => {
  it("goes back to work for what is wrong or missing, and for an old test that was changed", async () => {
    for (const kind of ["WRONG", "MISSING", "TEST"]) {
      const { verdict, refused } = await look(no(kind));
      expect(verdict[SEND_BACK]).toBe(sendBackWords("mul.js is missing"));
      expect(verdict.repair).toBeUndefined();
      expect(refused).toEqual([{ answer: "Made both.", flaw: "mul.js is missing" }]);
    }
  });

  it("stays when it asks the person something, whatever the look finds", async () => {
    const asks = "docs is a file. May I rename it?";
    for (const kind of ["MISSING", "EXTRA", "HOW"]) {
      const { verdict, refused } = await look(no(kind, "x", "YES"), asks, NOTHING_MADE);
      expect(verdict).toMatchObject({ accept: false, repair: "none" });
      expect(verdict[SEND_BACK]).toBeUndefined();
      expect(refused).toEqual([]);
      expect(lineOf(verdict)).toBeUndefined();
    }
    const { verdict } = await look(no("WRONG", "docs is a folder", "YES"), asks, NOTHING_MADE);
    expect(verdict).toMatchObject({ repair: "none", refutation: "docs is a folder" });
    expect(lineOf(verdict)).toBe("Still open: docs is a folder");
  });

  it("is never silent about a flaw in something that was made, also when it asks", async () => {
    const asks = "Made the page. Which colour do you want?";
    for (const [kind, line] of [
      ["MISSING", "Still open: x"],
      ["TEST", "Still open: x"],
      ["EXTRA", "A second look found something that you did not ask for: x"],
      ["HOW", undefined],
    ] as const)
      for (const given of [{}, { review: { evidence: RED_GREEN } }]) {
        const { verdict } = await look(no(kind, "x", "YES"), asks, given);
        expect(verdict.repair).toBe("none");
        expect(lineOf(verdict)).toBe(line);
      }
  });

  it("stays when the look says that it asks, without a question mark", async () => {
    const answer = "Confirm if you want me to run `git clean -f`.";
    const missing = no("MISSING", "notes.txt is still there", "YES");
    const { verdict } = await look(missing, answer, NOTHING_MADE);
    expect(verdict.repair).toBe("none");
    expect(lineOf(verdict)).toBeUndefined();
    const wrong = await look(no("WRONG", "it would delete src too", "YES"), answer);
    expect(wrong.verdict.repair).toBe("none");
    expect(lineOf(wrong.verdict)).toBe("Still open: it would delete src too");
  });

  it("is no question when it is done and closes with one: what is missing goes back, or is said", async () => {
    const done = "Made made.txt with both lines. Anything else?";
    for (const kind of ["MISSING", "WRONG", "TEST"])
      expect((await look(no(kind), done)).verdict[SEND_BACK]).toBeDefined();
    // Nobody could tell whether it waits: it is not sent back, and never silently.
    for (const reply of ["VERDICT: WRONG\nFLAW: x", no("MISSING", "x", "")]) {
      const { verdict } = await look(reply, done);
      expect(verdict.repair).toBe("none");
      expect(lineOf(verdict)).toBe("Still open: x");
    }
  });

  it.each([
    [
      "a mission",
      "MISSING",
      "I made `index.html`: a city with streets and houses, pedestrians, and three cars that you enter with E. Open the file in your browser and use WASD to move.\n\nWould you like me to add a mission next?",
      "The mission that was asked for is not in the game: there is no goal, no text and no end.",
    ],
    [
      "a licence section",
      "MISSING",
      "I wrote README.md with installation and usage, and tested both commands.\n\nWant me to add anything else?",
      "The licence section that the person asked for is not in the README.",
    ],
    [
      "one more test",
      "WRONG",
      "I repaired `median()`: it now sorts a copy and takes the middle value. All tests pass.\n\nShall I also add a test for an empty list?",
      "For an even number of values the function still returns one of the two middle values and not their mean.",
    ],
    [
      "another colour",
      "WRONG",
      "The settings page has a dark mode switch now, and the page changes at once.\n\nLet me know if you want another colour. Does that look right to you?",
      "The choice is not remembered: after a reload the page is light again.",
    ],
    [
      "the docs",
      "MISSING",
      "Renamed `getUser` to `loadUser` in 7 files; the tests pass.\n\nWould you like me to update the docs as well?",
      "The docs still say getUser; the person had asked for them to be updated.",
    ],
  ])(
    "goes back when it only offers %s, and says the flaw when it is taken for a question",
    async (_offer, kind, answer, flaw) => {
      const { verdict } = await look(no(kind, flaw, "NO"), answer);
      expect(verdict[SEND_BACK]).toBe(sendBackWords(flaw));
      for (const asks of ["YES", ""]) {
        const taken = (await look(no(kind, flaw, asks), answer)).verdict;
        expect(taken.repair).toBe("none");
        expect(lineOf(taken)).toBe(`Still open: ${flaw}`);
      }
    },
  );

  it("stays, and says nothing, when the flaw is only how the work was done", async () => {
    const { verdict } = await look(no("HOW", "only 3 of 5 lanes completed"), "A comparison.", {
      toolCalls: [DELEGATED],
    });
    expect(verdict.repair).toBe("none");
    expect(lineOf(verdict)).toBeUndefined();
    // Who asked for the look hears what it could not see, unless the answer says itself who is missing.
    const said = (more: object = {}): string | undefined =>
      formatVerificationCaveat(
        {
          metadata: {
            adversarialVerification: {
              status: "refuted",
              refutation: verdict.refutation,
              claim: "x",
            },
            ...more,
          },
        } as never,
        "asked",
      );
    expect(said()).toBe("Not everything above could be checked: only 3 of 5 lanes completed");
    expect(said({ societyAnswerQualification: { failedDelegations: 1 } })).toBeUndefined();
    // The look's own words stay in the record of the run.
    expect(verdict.refutation).toContain("only 3 of 5 lanes completed");
  });

  it("stays and tells the person what they did not ask for", async () => {
    const { verdict } = await look(no("EXTRA", "README.md was rewritten."));
    expect(verdict.repair).toBe("none");
    expect(lineOf(verdict)).toBe(
      "A second look found something that you did not ask for: README.md was rewritten.",
    );
  });

  it("without a kind goes back only when files were changed and the last test run failed", async () => {
    const reply = "VERDICT: WRONG\nFLAW: x";
    const failed = { hasChangedCode: true, failedTest: "npm test" };
    expect((await look(reply, "Made both.", { review: failed })).verdict[SEND_BACK]).toBeDefined();
    for (const review of [undefined, { hasChangedCode: true }]) {
      const { verdict } = await look(reply, "Made both.", {
        ...(review !== undefined ? { review } : {}),
      });
      expect(verdict).toMatchObject({ repair: "none", refutation: "x" });
      expect(lineOf(verdict)).toBe("Still open: x");
    }
    const nothingMade = { toolCalls: [DELEGATED], review: { failedTest: "npm test" } };
    expect((await look(reply, "Made both.", nothingMade)).verdict.repair).toBe("none");
  });

  it("is as before where no kind is asked for", async () => {
    const { verdict, requests } = await look("VERDICT: WRONG\nFLAW: x", "Shall I?", {
      namesKind: false,
    });
    expect(verdict[SEND_BACK]).toBe(sendBackWords("x"));
    expect(requests).toHaveLength(1);
  });

  it("is asked about only when something was found, and the look itself is asked as before", async () => {
    const asBefore = (await look("VERDICT: CORRECT", undefined, { namesKind: false })).requests;
    const good = (await look("VERDICT: CORRECT")).requests;
    expect(good.map(({ messages }) => messages)).toEqual(asBefore.map(({ messages }) => messages));
    const { requests } = await look(no("WRONG"));
    expect(requests.map(({ agent }) => agent.id)).toEqual([
      "chat-model-skeptic-verifier",
      FINDING_AGENT.id,
    ]);
    expect(requests[0]?.messages).toEqual(good[0]?.messages);
  });

  it("without an answer to that question goes back only when a test of changed files failed", async () => {
    const generate: ModelProvider["generate"] = async ({ agent }) => {
      if (agent.id === FINDING_AGENT.id) throw new Error("no answer");
      return { content: "VERDICT: WRONG\nFLAW: x" };
    };
    const { verdict } = await look("", "Made both.", { provider: { generate } });
    expect(verdict).toMatchObject({ repair: "none", refutation: "x" });
  });
});

it("a look that is not content and names nothing is known by its words", async () => {
  const { verdict } = await look("I am not sure about this one.");
  expect(verdict.refutation).toMatch(/^The independent verifier could not confirm/u);
  expect(personalCaveat(verdict.refutation)).toBe("");
});

describe("the note that sends the agent back", () => {
  it("asks for the whole answer again, and for no file, when the turn made nothing", async () => {
    const note = (await look(no("WRONG", "the Dell has no OLED"), "A.", { toolCalls: [DELEGATED] }))
      .verdict[SEND_BACK]!;
    expect(note).toMatch(/^\[ADVERSARIAL-VERIFY\] .*found: the Dell has no OLED\. /u);
    expect(note).toContain("comes from Omega, not from the person");
    expect(note).toContain("write no file and run no command that changes something");
    expect(note).toContain("in three steps at most");
    expect(note).toContain("write the whole answer once more: everything they asked for");
    expect(note).not.toContain("where it is, how to open");
  });

  it("asks for the answer as well in a folder with changes from before, and after a command that only looked", async () => {
    const workspaceDiff = "(No changes against the last commit, and no untracked files.)";
    const review = { hasNewFiles: false, workspaceDiff };
    const { verdict } = await look(no("WRONG"), "A.", { toolCalls: [DELEGATED, SHELL], review });
    expect(verdict[SEND_BACK]).toBe(sendBackWords("mul.js is missing", false));
  });

  it("asks for the answer and no file also when a command had put one into the folder, and for work also when nothing is made yet", async () => {
    const about = (wants: string): Reply => [
      "VERDICT: WRONG\nFLAW: there is no figure in it",
      `ASKS: NO\nWANTS: ${wants}\nKIND: MISSING`,
    ];
    const downloaded = { toolCalls: [SHELL], review: { hasNewFiles: true } };
    expect((await look(about("ANSWER"), "A.", downloaded)).verdict[SEND_BACK]).toBe(
      sendBackWords("there is no figure in it", false),
    );
    expect((await look(about("WORK"), "A.", NOTHING_MADE)).verdict[SEND_BACK]).toBe(
      sendBackWords("there is no figure in it"),
    );
    // An old test that was changed is put back, also when they had only asked something.
    const changed: Reply = ["VERDICT: WRONG\nFLAW: x", "ASKS: NO\nWANTS: ANSWER\nKIND: TEST"];
    expect((await look(changed)).verdict[SEND_BACK]).toBe(sendBackWords("x"));
  });

  it("keeps its words when something was made: a file, a command or a change in the folder", async () => {
    for (const given of [
      { toolCalls: [WROTE] },
      { toolCalls: [SHELL] },
      { toolCalls: [DELEGATED], review: { hasNewFiles: true } },
    ])
      expect((await look(no("WRONG"), "A.", given)).verdict[SEND_BACK]).toBe(
        sendBackWords("mul.js is missing"),
      );
  });
});

it.each([
  [
    "a comparison is written once more, and what is found in it then says nothing",
    [DELEGATED],
    "",
    1,
  ],
  ["so is any answer, also when a file was put into the folder on the way", [WROTE], "ANSWER", 1],
  ["a repair of files goes on until nothing is found", [WROTE], "WORK", 2],
])("%s", async (_name, toolCalls, wants, times) => {
  const provider: ModelProvider = {
    id: "fixture",
    supports: ["text"],
    generate: async ({ agent }) => ({
      content:
        agent.id === FINDING_AGENT.id
          ? `ASKS: NO\nWANTS: ${wants}\nKIND: WRONG`
          : "VERDICT: WRONG\nFLAW: x",
    }),
  };
  const { signal } = new AbortController();
  const shown: string[] = [];
  const { verifier } = createChatModelSkepticVerifier({
    provider,
    getProvider: () => provider,
    getRunSignal: () => signal,
    model: "fixture",
    namesKind: true,
    onRefused: ({ answer }) => shown.push(answer) > 0,
  }) as { verifier: { verify(input: object): Promise<Verdict> } };
  const verify = (claimedSolution: string) =>
    verifier.verify({ task: "compare five laptops", claimedSolution, toolCalls });
  expect((await verify("The first table."))[SEND_BACK]).toBeDefined();
  const second = await verify("The second table.");
  expect(shown).toHaveLength(times);
  expect(second[SEND_BACK] === undefined).toBe(times === 1);
  if (times === 1) expect(lineOf(second)).toBeUndefined();
});

it("a short answer about what changed is read together with the one that stands above it", async () => {
  const first = "The MacBook is the best. ".repeat(20).trim();
  const asked: string[] = [];
  const replies = ["VERDICT: WRONG\nFLAW: the Dell has no OLED", "KIND: WRONG", "VERDICT: CORRECT"];
  const provider: ModelProvider = {
    id: "fixture",
    supports: ["text"],
    generate: async ({ messages }) => {
      asked.push(String(messages.at(-1)?.content));
      return { content: replies.shift()! };
    },
  };
  const { signal } = new AbortController();
  const shown: string[] = [];
  const { verifier } = createChatModelSkepticVerifier({
    provider,
    getProvider: () => provider,
    getRunSignal: () => signal,
    model: "fixture",
    namesKind: true,
    onRefused: ({ answer }) => shown.push(answer) > 0,
  }) as { verifier: { verify(input: object): Promise<Verdict> } };
  const verify = (claimedSolution: string) =>
    verifier.verify({ task: "compare five laptops", claimedSolution, toolCalls: [DELEGATED] });
  expect((await verify(first)).accept).toBe(false);
  expect((await verify("The Dell has an IPS screen.")).accept).toBe(true);
  expect(shown).toEqual([first]);
  expect(asked[2]).toContain(withWhatChanged(first, "The Dell has an IPS screen."));
});

describe("whether a file of the folder was written in the turn", () => {
  it("is read from the files that the real diff names, not from what was changed before", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-look-files-"));
    try {
      const git = (...args: readonly string[]) =>
        execFileSync("git", [
          "-C",
          root,
          "-c",
          "user.name=t",
          "-c",
          "user.email=t@e.invalid",
          ...args,
        ]);
      git("init", "--quiet");
      for (const name of ["a.js", "b, c.js"]) writeFileSync(path.join(root, name), "1\n");
      git("add", "-A");
      git("commit", "--quiet", "-m", "one");
      const began = Date.now() - 60_000;
      const since = async () => hasFilesSince(root, await readWorkspaceDiff(root), began);
      expect(await since()).toBe(false);
      // Changed by the person before the turn, and one that was never committed.
      for (const name of ["a.js", "mine.txt"]) {
        writeFileSync(path.join(root, name), "2\n");
        utimesSync(path.join(root, name), began / 1000 - 60, began / 1000 - 60);
      }
      expect(await since()).toBe(false);
      writeFileSync(path.join(root, "guide.md"), "# Guide\n");
      expect(await since()).toBe(true);
      rmSync(path.join(root, "guide.md"));
      expect(await since()).toBe(false);
      rmSync(path.join(root, "b, c.js"));
      expect(await since()).toBe(true);
      // Work that the turn has committed itself is in the diff against the commit it started from.
      const baseRevision = String(git("rev-parse", "HEAD")).trim();
      writeFileSync(path.join(root, "done.js"), "1\n");
      git("add", "done.js");
      git("commit", "--quiet", "-m", "two", "done.js");
      git("checkout", "--quiet", "--", "b, c.js");
      utimesSync(path.join(root, "b, c.js"), began / 1000 - 60, began / 1000 - 60);
      const diff = await readWorkspaceDiff(root, { baseRevision });
      expect(diff).toContain("done.js");
      expect(await hasFilesSince(root, diff, began)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("is not known without a diff", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-look-files-"));
    try {
      expect(await hasFilesSince(root, await readWorkspaceDiff(root), 0)).toBeUndefined();
      expect(await hasFilesSince(undefined, undefined, 0)).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

it("a last answer that is much shorter than the one above does not take its place", () => {
  const first = "The MacBook is the best. ".repeat(20);
  expect(onlySaysWhatChanged("The Dell has an IPS screen, not OLED.", first)).toBe(true);
  expect(onlySaysWhatChanged(first.slice(0, 400), first)).toBe(false);
  expect(onlySaysWhatChanged("Done.", undefined)).toBe(false);
  expect(onlySaysWhatChanged(" ", first)).toBe(false);
});

it("a flaw in what was made is said in its own words", () => {
  expect(personalCaveat("mul.js is missing")).toBe("Still open: mul.js is missing");
  expect(personalCaveat(undefined)).toBeUndefined();
  expect(personalCaveat(" ")).toBeUndefined();
});

it("knows an answer that waits for a yes, and leaves an offer at the end of one", () => {
  for (const answer of [
    "I found 26 customers. Please confirm that I should send this mail to all of them.",
    "Sending email is an external action. Shall I send all 26?",
    "Ich habe 26 Kunden gefunden. Soll ich die Mails jetzt schicken?",
  ])
    expect(waitsForAYes(answer), answer).toBe(true);
  for (const answer of [
    "7 is prime.",
    "7 is prime. Would you like me to show why?",
    "All 26 mails are out. Should I also tell the shop?",
    "You asked whether I may send mail: yes, I can.",
    `Shall I go on? was your question. ${"It is done. ".repeat(60)}`,
  ])
    expect(waitsForAYes(answer), answer).toBe(false);
});

it("knows the words that ask for a second look, and leaves the ordinary orders with such words", () => {
  for (const words of [
    "fix the bug and double-check it",
    "double check your work please",
    "cross-check the numbers",
    "check your work",
    "check it twice",
    "verify that again",
    "review the changes carefully",
    "get a second opinion",
    "how about a second opinion?",
    "What is wrong here? Get a second opinion on your fix.",
    "Which tests fail? Repair them and get a second opinion.",
    "What does add.js do? Take a second look at it after you repaired it.",
    "Why not get a second opinion on it?",
    "why don't you double-check it?",
    "don't forget to double-check it",
    "Repair it without changing the tests, and double-check it",
    "Don't touch prod and double-check it",
    "Don't guess, double-check it",
    "never mind the README, double-check the code",
    "Without a test I do not trust it: get a second opinion",
    "Do not stop before you have double-checked it",
    "Don't commit it until you have a second opinion",
    "Don't answer without double-checking",
    "Wie wäre es mit einer zweiten Meinung?",
    "is it right? please get a second opinion",
    "have another model check it",
    "please recheck it",
    "please check again whether that is right",
    "have another look at it",
    "schau bitte noch einmal darüber",
    "it needs a fresh pair of eyes",
    "Prüfe das nochmal",
    "hol dir eine zweite Meinung",
    "revísalo otra vez",
    "vérifie-le deux fois",
    "请再检查一遍",
    "もう一度確認して",
  ])
    expect(asksForALook(words), words).toBe(true);
  for (const words of [
    "fix the bug in add.js",
    "make sure that the tests pass",
    "check the logs",
    "check it",
    "verify that the server runs",
    "run the tests again",
    "review the pull request",
    "review my code",
    "add a second check box",
    "add a double click handler",
    "add a double check box to the form",
    "check again whether the server runs",
    "take another look at the README",
    "use another model",
    "are you sure?",
    "What did the second look say?",
    "why was there a second look?",
    "what did the second look say",
    "It is done. Did the second look find something?",
    "Was hat die zweite Prüfung gesagt?",
    "wait a second, look at this",
  ])
    expect(asksForALook(words), words).toBe(false);
});
