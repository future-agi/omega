import { describe, expect, it } from "vitest";
import type { ToolCall, ToolResult } from "@omega/core";
import { createControlPromptSerializer } from "../chat/terminal-io.js";
import {
  asHelper,
  currentHelper,
  helperOfRequest,
  memberStepHooks,
  stepWords,
  tellResult,
  untilHelperEnds,
  type TeamWatchEvent,
} from "./member-watch.js";

const OF = { teamId: "t", memberId: "m1", partId: "p1", task: "Read a file" };
const call = (name: string, args: unknown): ToolCall =>
  ({ id: "c1", name, arguments: args }) as unknown as ToolCall;
const result = (name: string, content: unknown, more: object = {}): ToolResult =>
  ({ id: "c1", name, ok: true, content, ...more }) as unknown as ToolResult;

function heard(act: (hooks: ReturnType<typeof memberStepHooks>) => void): TeamWatchEvent[] {
  const events: TeamWatchEvent[] = [];
  act(memberStepHooks((event) => events.push(event), OF));
  return events;
}

describe("what the run of a helper reports", () => {
  it("a step when it begins and when it ends, in words, with the text it gave", () => {
    const read = call("file_read", JSON.stringify({ path: "src/a.ts" }));
    const events = heard((hooks) => {
      hooks.onToolExecutionStarted?.(read);
      hooks.onToolExecutionSettled?.(
        result("file_read", { path: "src/a.ts", content: "one\ntwo" }),
        { call: read },
      );
    });
    expect(events).toMatchObject([
      {
        kind: "step",
        of: OF,
        id: "c1",
        words: { doing: "reading", did: "read", subject: "src/a.ts" },
      },
      { kind: "step-end", ok: true, output: "one\ntwo" },
    ]);
    expect(events[0]).not.toHaveProperty("file");
  });

  it("which file a step changed, and what a command said on both ways", () => {
    const edit = call("edit_file", { path: "src/a.ts", old: "1", new: "2" });
    expect(heard((hooks) => hooks.onToolExecutionStarted?.(edit))[0]).toMatchObject({
      file: "src/a.ts",
    });
    const run = call("shell", { command: "npm", args: ["test"] });
    const [ended] = heard((hooks) =>
      hooks.onToolExecutionSettled?.(
        result("shell", { stdout: "1 failed", stderr: "at a.ts" }, { ok: false }),
        { call: run },
      ),
    );
    expect(ended).toMatchObject({
      kind: "step-end",
      ok: false,
      output: "1 failed\nat a.ts",
      words: { did: "ran", subject: "npm test" },
    });
  });

  it("a question to another helper and its answer as messages, not as steps", () => {
    const ask = call("ask_member", {
      memberId: "m2",
      question: "Which files?",
      context: "I read a.ts.",
    });
    const events = heard((hooks) => {
      hooks.onToolExecutionStarted?.(ask);
      hooks.onToolExecutionSettled?.(
        result("ask_member", { memberId: "m2", reply: "b.ts only." }),
        { call: ask },
      );
      hooks.onToolExecutionSettled?.(
        result("ask_member", null, { ok: false, error: "Ask limit reached" }),
        { call: ask },
      );
    });
    expect(events).toMatchObject([
      { kind: "ask", to: "m2", question: "Which files?", context: "I read a.ts." },
      { kind: "ask-end", ok: true, reply: "b.ts only." },
      { kind: "ask-end", ok: false, reply: "Ask limit reached" },
    ]);
  });

  it("changes nothing for the helper when nobody watches or the watcher fails", () => {
    expect(memberStepHooks(undefined, OF)).toEqual({});
    const hooks = memberStepHooks(() => {
      throw new Error("no");
    }, OF);
    expect(() => hooks.onToolExecutionStarted?.(call("shell", { command: "ls" }))).not.toThrow();
    expect(() =>
      tellResult(
        () => {
          throw new Error("no");
        },
        OF,
        "done",
      ),
    ).not.toThrow();
  });

  it("names a tool it does not know without its underscores", () => {
    expect(stepWords("make_chart", { title: "Sales" })).toEqual({
      doing: "using make chart",
      did: "used make chart",
      subject: "Sales",
    });
    expect(stepWords("file_list", { path: "." }).subject).toBe("this folder");
  });

  it("a question to the person ends with the run of the helper that asks, also while it waits its turn", async () => {
    const turn = new AbortController();
    const helper = new AbortController();
    const questions = createControlPromptSerializer();
    const closed: string[] = [];
    const ask = (name: string): Promise<boolean | undefined> =>
      questions.run(
        untilHelperEnds(turn.signal),
        (signal) =>
          new Promise<boolean>((resolve) =>
            signal.addEventListener("abort", () => {
              closed.push(name);
              resolve(false);
            }),
          ),
      );
    const own = ask("Omega");
    const first = asHelper(OF, () => ask("first"), helper.signal);
    helper.abort();
    // It never came on the screen, and Omega's own question stays.
    expect(await first).toBeUndefined();
    expect(closed).toEqual([]);
    turn.abort();
    expect(await own).toBeUndefined();
    expect(closed).toEqual(["Omega"]);
    expect(asHelper(OF, () => untilHelperEnds(undefined), helper.signal)).toBe(helper.signal);
    expect(untilHelperEnds(undefined)).toBeUndefined();
  });

  it("knows whose request it is, also for an answer that is made in the run of the one who asks", async () => {
    expect(currentHelper()).toBeUndefined();
    expect(helperOfRequest("worker-m2")).toBeUndefined();
    await asHelper(OF, async () => {
      await Promise.resolve();
      expect(currentHelper()).toBe(OF);
      expect(helperOfRequest("omega-chat-member")).toBe(OF);
      expect(helperOfRequest("worker-m2")).toEqual({ teamId: "t", memberId: "m2", task: "" });
    });
    expect(currentHelper()).toBeUndefined();
  });
});
