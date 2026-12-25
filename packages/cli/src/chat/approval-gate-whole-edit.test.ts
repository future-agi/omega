/** The line chat's question about a file that is written: a yes counts, and nobody hears that they declined. */
import { describe, expect, it, vi } from "vitest";
import type { LocalSandbox, ToolApprovalRequest } from "@omega/core";
import { makeChatApproveTool } from "./approval-gate.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";
import { createChatInputCoordinator } from "./terminal-io.js";
import type { ChatCommandIo } from "./types.js";

const content = (count: number): string =>
  Array.from({ length: count }, (_, index) => `line ${index + 1}`).join("\n");
/** Longer than a question must have stood before a yes to it counts, whatever its word. */
const READ_MS = 650;
// The answers are really waited for.
vi.setConfig({ testTimeout: 30_000 });

/** One `file_write` in line mode: the answers typed in turn, the decision, and what the terminal showed before each answer. */
async function write(
  lines: number,
  answers: readonly string[],
  options: {
    readonly current?: string;
    readonly json?: boolean;
    readonly typedAhead?: boolean;
  } = {},
) {
  let text = "";
  const before: string[] = [];
  const io: ChatCommandIo = {
    stdout: {
      write: (chunk: string) => {
        text += chunk;
        return true;
      },
    } as unknown as NodeJS.WritableStream,
    color: false,
    readControlLine: async () => {
      before.push(text);
      text = "";
      if (options.typedAhead !== true) await new Promise((resolve) => setTimeout(resolve, READ_MS));
      return answers[before.length - 1];
    },
  };
  const sandbox = {
    root: "/fixture",
    readFile: async () => {
      if (options.current === undefined) throw new Error("ENOENT");
      return options.current;
    },
  } as unknown as LocalSandbox;
  const request: ToolApprovalRequest = asBuiltInCall({
    id: "approval",
    callId: "call",
    toolName: "file_write",
    arguments: { path: "index.html", content: content(lines) },
    reason: "test",
  });
  const decision = await makeChatApproveTool(io, true, sandbox, options.json === true, () => [])(
    request,
  );
  return { approved: decision.approved, reason: decision.reason, before, after: text };
}

describe("an ordinary file in line mode", () => {
  it.each([1, 20, 21, 57, 200])(
    "is shown whole with %i lines, and a yes writes it",
    async (lines) => {
      for (const answer of ["y", "yes"]) {
        const { approved, before } = await write(lines, [answer]);
        expect(approved, answer).toBe(true);
        expect(before).toHaveLength(1);
        expect(before[0]).toContain(`+ line ${lines}\n`);
        expect(before[0]).not.toContain("more added");
        expect(before[0]).toContain("apply this edit? [y]es · [N]o");
      }
    },
  );

  it("is not written after a no, after another word, or at the end of the input", async () => {
    for (const answers of [["n"], ["no"], [""], ["v"], ["once"], []])
      expect((await write(57, answers)).approved, JSON.stringify(answers)).toBe(false);
  });
});

describe("a wrong key or word in line mode", () => {
  it.each(["x", "v", "ok", "once", "yse", "ok?", "/help"])(
    "%j writes nothing and is asked for once more, below the change that stands there",
    async (word) => {
      const { approved, before } = await write(3, [word, "y"]);
      expect(approved).toBe(true);
      expect(before).toHaveLength(2);
      expect(before[1]).toBe(`“${word}” is not an answer here. Type y for yes, or n for no:\n`);
    },
  );

  it("is a no the second time, and after a no or Enter", async () => {
    for (const second of ["x", "n", ""]) {
      const { approved, before } = await write(3, ["x", second, "y"]);
      expect(approved, JSON.stringify(second)).toBe(false);
      expect(before).toHaveLength(2);
    }
  });

  it.each(["no", "nope", "nein", "no??", "noo"])("%j is a no at once", async (word) => {
    const { approved, before, after } = await write(3, [word, "y"]);
    expect(approved).toBe(false);
    expect(before).toHaveLength(1);
    expect(after).toBe("");
  });

  it("Enter alone and a sentence are not asked again", async () => {
    for (const answer of ["", "only the first line"]) {
      const { approved, before, after } = await write(3, [answer, "y"]);
      expect(approved, JSON.stringify(answer)).toBe(false);
      expect(before).toHaveLength(1);
      expect(after).toBe("Denied: no valid choice entered. The action did not run.\n");
    }
  });

  it.each([
    [["stop", "later"], 1],
    [["cancel", "later"], 1],
    [["don't", "later"], 1],
    [["wait", "later"], 1],
    [["stop the server first", "later"], 1],
    [["yse", "yse", "later"], 2],
  ])("%j: nothing runs, and Omega reads it", async (typed, questions) => {
    let text = "";
    const stdin = (async function* () {
      yield* typed;
    })();
    const coordinator = createChatInputCoordinator({
      color: false,
      stdin,
      stdout: {
        write: (chunk: string) => {
          text += chunk;
          return true;
        },
      } as unknown as NodeJS.WritableStream,
    });
    coordinator.setActiveIterator(stdin);
    const sandbox = {
      root: "/fixture",
      readFile: () => Promise.reject(new Error("ENOENT")),
    } as unknown as LocalSandbox;
    const gate = makeChatApproveTool(coordinator.promptIo, true, sandbox, false, () => []);
    const request: ToolApprovalRequest = asBuiltInCall({
      id: "approval",
      callId: "call",
      toolName: "file_write",
      arguments: { path: "index.html", content: content(3) },
      reason: "test",
    });
    await expect(gate(request)).resolves.toMatchObject({ approved: false });
    expect(text.split("is not an answer here")).toHaveLength(questions);
    expect(text).toContain("Not run. Omega reads what you wrote next.\n");
    const composer = coordinator.activeLineIterable()[Symbol.asyncIterator]();
    await expect(composer.next()).resolves.toEqual({ value: typed[0], done: false });
    await expect(composer.next()).resolves.toEqual({ value: "later", done: false });
  });

  it("counts no yes that was typed before it was asked again", async () => {
    const { approved, before } = await write(3, ["x", "y"], { typedAhead: true });
    expect(approved).toBe(false);
    expect(before[2]).toContain("Not used: that came before the question could be read.");
  });

  it("asks again below the whole of a long file, too", async () => {
    const { approved, before } = await write(321, ["v", "v", "y"]);
    expect(approved).toBe(true);
    expect(before[2]).toBe("“v” is not an answer here. Type y for yes, or n for no:\n");
  });
});

describe("a very long file in line mode", () => {
  it("says how many lines there are, shows all of them on v, and a yes below them writes it", async () => {
    const { approved, before } = await write(321, ["v", "y"]);
    expect(approved).toBe(true);
    expect(before).toHaveLength(2);
    expect(before[0]).toContain("+ line 20\n");
    expect(before[0]).not.toContain("+ line 21\n");
    expect(before[0]).toContain("It has 321 changed lines: [v] shows all of them and asks again");
    expect(before[0]).not.toContain("[y]es");
    for (let line = 1; line <= 321; line += 1) expect(before[1]).toContain(`+ line ${line}\n`);
    expect(before[1]).not.toContain("more added");
    expect(before[1]).toContain("apply this edit? [y]es · [N]o");
  });

  it("never turns a yes into a no: it shows everything and asks once more", async () => {
    const { approved, before } = await write(321, ["y", "y"]);
    expect(approved).toBe(true);
    expect(before[1]).toContain("Not written yet: only a part of the change was on the screen.");
    expect(before[1]).toContain("+ line 321\n");
    for (const answer of ["n", "", "v"])
      expect((await write(321, ["y", answer])).approved, `then ${JSON.stringify(answer)}`).toBe(
        false,
      );
  });

  it("counts no yes that was typed before all of it could be read", async () => {
    const { approved, before } = await write(321, ["y", "y"], { typedAhead: true });
    expect(approved).toBe(false);
    expect(before[2]).toContain("Not used: that came before the question could be read.");
  });

  it("counts removed lines too", async () => {
    const { approved, before } = await write(1, ["v", "y"], {
      current: content(230).replaceAll("line", "old"),
    });
    expect(before[0]).toContain("It has 231 changed lines");
    expect(before[1]).toContain("- old 230\n");
    expect(approved).toBe(true);
  });

  it("with --json nobody is asked, as before", async () => {
    const { approved, before } = await write(321, ["y"], { json: true });
    expect(approved).toBe(false);
    expect(before).toEqual([]);
  });
});
