/** The line chat's question about a file that is written: a yes counts, and nobody hears that they declined. */
import { describe, expect, it, vi } from "vitest";
import type { LocalSandbox, ToolApprovalRequest } from "@omega/core";
import { makeChatApproveTool } from "./approval-gate.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";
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
