import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTrackedInkRenderer } from "../ink-test-renderer.test-helper.js";
import { ownPromptTime } from "../prompt-ready.test-helper.js";
import { parseElicitationSchema } from "../../elicitation.js";
import { defaultTuiTheme } from "../theme.js";
import { ElicitationForm } from "./ElicitationForm.js";

const { render, cleanup } = createTrackedInkRenderer();
afterEach(cleanup);

/** The question form of an MCP server under keys that arrive in one read, faster than it is drawn, or as a paste. */

const request = parseElicitationSchema({
  serverName: "greeter",
  message: "Tell me about yourself",
  requestedSchema: {
    type: "object",
    properties: {
      name: { type: "string", title: "Full name" },
      subscribe: { type: "boolean", title: "Subscribe?" },
      tone: { type: "string", title: "Tone", enum: ["formal", "casual"] },
      age: { type: "integer", title: "Age" },
    },
    required: ["name"],
  },
});

const DOWN = "\u001B[B";
const paste = (text: string): string => `\u001B[200~${text}\u001B[201~`;

async function drawn(): Promise<void> {
  for (let turn = 0; turn < 6; turn += 1) await new Promise((resolve) => setImmediate(resolve));
}

async function open(armed = true, shown = request) {
  const on = { submit: vi.fn(), decline: vi.fn(), cancel: vi.fn(), stray: vi.fn() };
  const view = render(
    <ElicitationForm
      theme={defaultTuiTheme}
      request={shown}
      onSubmit={on.submit}
      onDecline={on.decline}
      onCancel={on.cancel}
      onStrayInput={on.stray}
    />,
  );
  await drawn();
  const press = async (...writes: readonly string[]): Promise<void> => {
    for (const write of writes) view.stdin.write(write);
    await drawn();
  };
  if (armed) await press("\t");
  return { on, press, frame: () => view.lastFrame() ?? "" };
}

/** Long enough for the form to be read, and for the last key to have been let go. */
const readable = (): void => {
  vi.advanceTimersByTime(2_000);
};

describe("ElicitationForm keys", () => {
  beforeEach(() => {
    ownPromptTime();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ["one write", ["Ann\r"]],
    ["two writes before a draw", ["Ann", "\r"]],
    ["letter by letter", ["A", "n", "n", "\r"]],
    ["a typo in it", ["Anm\u007Fn\r"]],
  ])("Enter submits what was typed: %s", async (_name, writes) => {
    const { on, press } = await open();
    await press(...writes);
    expect(on.submit).toHaveBeenCalledTimes(1);
    expect(on.submit).toHaveBeenCalledWith(expect.objectContaining({ name: "Ann" }));
  });

  it.each([
    ["one write", ["Ann\t \t \t42\r"]],
    ["quick writes", ["Ann", DOWN, " ", DOWN, " ", DOWN, "42", "\r"]],
  ])("each key acts on the field the keys before it chose: %s", async (_name, writes) => {
    const { on, press } = await open();
    await press(...writes);
    expect(on.submit).toHaveBeenCalledWith({
      name: "Ann",
      subscribe: true,
      tone: "formal",
      age: 42,
    });
  });

  it("Tab gives a form that is filled in already the keys; an Enter in the same read does not submit it", async () => {
    const filled = parseElicitationSchema({
      serverName: "greeter",
      message: "Is this your name?",
      requestedSchema: { type: "object", properties: { name: { type: "string", default: "Ann" } } },
    });
    const { on, press } = await open(false, filled);
    readable(); // long enough on the screen: only the Tab stands in the way
    await press("\t\r");
    expect(on.stray).not.toHaveBeenCalled();
    expect(on.submit).not.toHaveBeenCalled();
    await press("\r");
    expect(on.submit).toHaveBeenCalledWith({ name: "Ann" });
  });

  it.each([
    ["no fields", {}],
    ["only optional fields", { nick: { type: "string" }, subscribe: { type: "boolean" } }],
    ["a preset field", { name: { type: "string", default: "Ann" } }],
  ])(
    "a form with %s that nobody edited is accepted only once it could be read",
    async (_name, properties) => {
      const asIs = parseElicitationSchema({
        serverName: "s",
        message: "allow?",
        requestedSchema: { type: "object", properties },
      });
      const { on, press, frame } = await open(false, asIs);
      await press("\t");
      await press("\r");
      expect(on.submit).not.toHaveBeenCalled();
      expect(frame()).toContain("read the question, then press Enter again");
      readable();
      await press("\r");
      expect(on.submit).toHaveBeenCalledTimes(1);
    },
  );

  it("an Enter that is held down since the form came does not accept it", async () => {
    const asIs = parseElicitationSchema({ serverName: "s", message: "allow?" });
    const { on, press } = await open(true, asIs);
    for (let repeat = 0; repeat < 60; repeat += 1) {
      await press("\r");
      vi.advanceTimersByTime(50);
    }
    expect(on.submit).not.toHaveBeenCalled();
    readable();
    await press("\r");
    expect(on.submit).toHaveBeenCalledWith({});
  });

  it("an optional field that was filled in is sent at once", async () => {
    const optional = parseElicitationSchema({
      serverName: "s",
      message: "nick?",
      requestedSchema: { type: "object", properties: { nick: { type: "string" } } },
    });
    const { on, press } = await open(true, optional);
    await press("bo\r");
    expect(on.submit).toHaveBeenCalledWith({ nick: "bo" });
  });

  it.each([
    ["Ctrl-D and Enter", "\u0004\r", "decline"],
    ["Ctrl-D, text and Enter", "\u0004no thanks\r", "decline"],
    ["text, Ctrl-D and Enter", "by\u0004\r", "decline"],
    ["Enter and Ctrl-D", "\r\u0004", "decline"],
    ["Ctrl-C and Enter", "\u0003\r", "cancel"],
    ["Esc and Enter", "\u001B\r", "cancel"],
    ["Ctrl-C, text and Enter", "\u0003never mind\r", "cancel"],
  ] as const)("a control key has the last word in its read: %s", async (_name, keys, answer) => {
    const { on, press } = await open();
    await press("bob");
    await press(keys);
    expect(on.submit).not.toHaveBeenCalled();
    expect(on[answer]).toHaveBeenCalledTimes(1);
  });

  it("a key with Alt and an Enter behind it submit nothing", async () => {
    const { on, press, frame } = await open();
    await press("bob");
    await press("\u001Bnever mind\r");
    expect(on.submit).not.toHaveBeenCalled();
    expect(frame()).toContain("bob▍");
  });

  it("answers once: keys behind the Enter do not answer again", async () => {
    const { on, press } = await open();
    await press("Ann\r\r", "\r", "\u0004", "\u0003");
    expect(on.submit).toHaveBeenCalledTimes(1);
    expect(on.decline).not.toHaveBeenCalled();
    expect(on.cancel).not.toHaveBeenCalled();
  });

  it("an Enter that finds an error leaves the form open for the next one", async () => {
    const { on, press, frame } = await open();
    await press("\r");
    expect(frame()).toContain("Full name is required");
    await press("Ann\r");
    expect(on.submit).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["not bracketed", ["Ann\rLee\r"]],
    ["not bracketed, with line feeds", ["Ann\r\nLee\r\n"]],
    ["not bracketed, in two reads", ["Ann\rLe", "e\r"]],
    ["its last break in a read of its own", ["Ann\rLee", "\r"]],
    ["bracketed", [paste("Ann\rLee\r")]],
  ])("pasted lines fill the field and never submit: %s", async (_name, writes) => {
    const { on, press, frame } = await open();
    await press(...writes);
    expect(on.submit).not.toHaveBeenCalled();
    expect(frame()).toContain("Ann Lee▍");
    readable();
    await press("\r");
    expect(on.submit).toHaveBeenCalledWith(expect.objectContaining({ name: "Ann Lee" }));
  });

  it.each([[" \r \r"], [paste(" \r")]])(
    "pasted text does not tick a box or submit it: %j",
    async (text) => {
      const { on, press, frame } = await open();
      await press("Ann", DOWN);
      await press(text);
      expect(on.submit).not.toHaveBeenCalled();
      expect(frame()).toContain("[ ] no");
    },
  );

  it("a form with no fields is not accepted by a paste", async () => {
    const { on, press } = await open(
      true,
      parseElicitationSchema({ serverName: "s", message: "allow?" }),
    );
    await press("yes\rplease\r");
    await press(paste("\r"));
    expect(on.submit).not.toHaveBeenCalled();
    readable();
    await press("\r");
    expect(on.submit).toHaveBeenCalledWith({});
  });

  it("a pasted number may end with a line break", async () => {
    const { on, press } = await open();
    await press("Ann", DOWN, DOWN, DOWN);
    await press(paste("42\n"));
    await press("\r");
    expect(on.submit).toHaveBeenCalledWith(expect.objectContaining({ age: 42 }));
  });

  it.each([
    ["hello\tyou\r", "hello"],
    ["hello\r", "hello"],
    ["one\rtwo\r", "one\ntwo"],
  ])(
    "before Tab gives it the keys, text is the draft's and answers nothing: %j",
    async (text, start) => {
      const { on, press, frame } = await open(false);
      await press(text);
      expect(on.stray.mock.calls.flat().join("")).toContain(start);
      expect(frame()).toContain("Tab");
      readable();
      await press("\r");
      expect(frame()).toContain("Enter did not answer");
      expect(on.submit).not.toHaveBeenCalled();
    },
  );

  it("Ctrl-W takes the last word out of a field and Ctrl-U all of it", async () => {
    const { press, frame, on } = await open();
    await press("Ada King Lovelace ", "\u0017");
    expect(frame()).toContain("Ada King ▍");
    await press("\u0015");
    expect(frame()).toContain("(empty)");
    await press("Grace", "\r");
    expect(on.submit).toHaveBeenCalledWith(expect.objectContaining({ name: "Grace" }));
  });

  it("Tab, text and Enter in one write give it the keys and submit", async () => {
    const { on, press } = await open(false);
    await press("\tAnn\r");
    expect(on.submit).toHaveBeenCalledWith(expect.objectContaining({ name: "Ann" }));
    expect(on.stray).not.toHaveBeenCalled();
  });
});
