/** What a model may take back and bring back within one message, with real files and calls that go through the recording middleware. */
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { withBuiltInToolIdentity, type JsonObject, type ToolCall } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createEditHistoryMiddleware } from "./edit-history-recorder.js";
import { stepEditHistory } from "./edit-history-step.js";
import type { ChatEditDelta, ChatEditReply } from "./types.js";
import { ALREADY_UNDONE, personWrote } from "./undo-once.js";
import { changedFilesRow, howFilesAreLeft } from "./undo-plan.js";

const PLAIN = "total = sum(prices)\n",
  WITH_TAX = "total = sum(prices) * 1.19\n",
  WITH_BOTH = "total = sum(prices) * 1.19 - discount\n";

let root = "";
let undoStack: ChatEditDelta[] = [];
let redoStack: ChatEditDelta[] = [];
let reply: ChatEditReply = { turn: 1 };
let middleware: ReturnType<typeof createEditHistoryMiddleware>;
const history = () => ({ undoStack, redoStack, reply: () => reply });
const tool = (name: string) => ({ name, annotations: withBuiltInToolIdentity(name, {}) });
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-undo-once-"));
  undoStack = [];
  redoStack = [];
  middleware = createEditHistoryMiddleware({
    workspaceRoot: root,
    history: history(),
    tools: ["edit_file", "file_write", "file_delete", "file_move", "file_read", "shell"].map(tool),
  });
  writeFileSync(at("cart.js"), PLAIN);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const at = (name: string): string => path.join(root, name);
const cart = (name = "cart.js"): string | undefined =>
  existsSync(at(name)) ? readFileSync(at(name), "utf8") : undefined;
/** A message of the person begins. */
const says = (asked: string): void => {
  reply = { turn: reply.turn + 1, asked };
};
let calls = 0;
/** One call as the runtime makes it: "refused" when nobody was asked and nothing ran. `atOnce`: it was looked at before another one ran. */
const call = async (
  name: string,
  args: JsonObject,
  act: () => void,
  atOnce = false,
): Promise<"done" | "refused"> => {
  const one = { id: `c${(calls += 1)}`, name, arguments: args } as ToolCall;
  const answer = atOnce ? undefined : await middleware.last.beforeTool!(one, {} as never);
  if (answer !== undefined) {
    // Not counted as a failure of the tool: the model would be warned of this edit in the next message.
    expect(answer).toMatchObject({
      result: { id: one.id, ok: false, error: ALREADY_UNDONE, metadata: { toolExecuted: false } },
    });
    return "refused";
  }
  let ran = false;
  const result = await middleware.last.wrapToolExecution!(
    one,
    async () => {
      ran = true;
      act();
      return { id: one.id, name, ok: true, content: { ok: true } };
    },
    { tool: tool(name) } as never,
  );
  if (!ran) expect(result).toMatchObject({ ok: false, error: ALREADY_UNDONE });
  await middleware.first.afterTool!(result, {} as never);
  return ran ? "done" : "refused";
};
const edit = (from: string, to: string, name = "cart.js"): Promise<"done" | "refused"> =>
  call("edit_file", { path: name, oldString: from, newString: to }, () =>
    writeFileSync(at(name), cart(name)!.replace(from, to)),
  );
const write = (content: string, name = "cart.js", atOnce = false): Promise<"done" | "refused"> =>
  call("file_write", { path: name, content }, () => writeFileSync(at(name), content), atOnce);
const remove = (name: string): Promise<"done" | "refused"> =>
  call("file_delete", { path: name }, () => rmSync(at(name)));
const move = (from: string, to: string): Promise<"done" | "refused"> =>
  call("file_move", { from, to }, () => renameSync(at(from), at(to)));
const shell = (command: string, act: () => void = () => {}): Promise<"done" | "refused"> =>
  call("shell", { command: "bash", args: ["-lc", command] }, act);
const left = (...files: string[]): string | undefined => howFilesAreLeft(history(), root, files);

it("tells under an answer what the files are like, whatever the answer says", async () => {
  const row = (...files: string[]) => changedFilesRow(history(), root, files);
  says("add tax to the total");
  await edit("sum(prices)", "sum(prices) * 1.19");
  expect(row("cart.js")).toBe("changed cart.js");
  says("undo that");
  await edit("sum(prices) * 1.19", "sum(prices) * 1");
  expect(row("cart.js")).toBe("changed cart.js");
  await edit("sum(prices) * 1", "sum(prices)");
  expect(row("cart.js")).toBe('cart.js is as before "add tax to the total"');
  says("tidy up");
  await write("new\n", "new.js");
  await remove("cart.js");
  expect(row("cart.js", "new.js")).toBe("changed new.js, deleted cart.js");
  expect(row("a.js", "b.js", "c.js", "d.js")).toBe("deleted 4 files");
  expect(row()).toBeUndefined();
});

describe("an undo within one message", () => {
  it("is done once: undone, done again, undone, done again ends with the first undo", async () => {
    says("add tax to the total");
    expect(await edit("sum(prices)", "sum(prices) * 1.19")).toBe("done");
    says("undo that");
    expect(await edit("sum(prices) * 1.19", "sum(prices)")).toBe("done");
    for (let again = 0; again < 3; again += 1)
      expect(await edit("sum(prices)", "sum(prices) * 1.19")).toBe("refused");
    expect(await write(WITH_TAX)).toBe("refused");
    expect(cart()).toBe(PLAIN);
    expect(left("cart.js")).toBe('as before "add tax to the total"');
  });

  it("holds for an undo in two steps, and for a new, a deleted and a moved file", async () => {
    says("add tax and a discount");
    await write(WITH_BOTH);
    await write("new\n", "new.js");
    says("undo that");
    await edit(" - discount", "");
    await edit(" * 1.19", "");
    expect(await edit("sum(prices)", "sum(prices) * 1.19")).toBe("refused");
    expect(await write(WITH_BOTH)).toBe("refused");
    expect(await remove("new.js")).toBe("done");
    expect(await write("new\n", "new.js")).toBe("refused");

    says("delete the cart");
    await remove("cart.js");
    says("no, put it back");
    expect(await write(PLAIN)).toBe("done");
    expect(await remove("cart.js")).toBe("refused");

    says("call it basket.js");
    await move("cart.js", "basket.js");
    says("undo that");
    expect(await move("basket.js", "cart.js")).toBe("done");
    expect(await move("cart.js", "basket.js")).toBe("refused");
    expect(cart()).toBe(PLAIN);
  });

  it("is seen too when both calls stand in one answer of the model", async () => {
    says("add tax to the total");
    await write(WITH_TAX);
    says("undo that");
    expect(await write(PLAIN)).toBe("done");
    expect(await write(WITH_TAX, "cart.js", true)).toBe("refused");
    expect(cart()).toBe(PLAIN);
  });

  it("lets a fix go out and come back around a test, as often as the work needs it", async () => {
    says("fix the total");
    await write(WITH_TAX);
    says("add a test and show me that it fails without the fix");
    await write("test\n", "cart.test.js");
    await write(PLAIN);
    await shell("git diff cart.js");
    await call("file_read", { path: "cart.js" }, () => {});
    expect(await write(WITH_TAX)).toBe("refused"); // it has only looked
    await shell("npm test");
    expect(await write(WITH_TAX)).toBe("done");
    expect(left("cart.js")).toBe("as before this message");
    expect(left("cart.js", "cart.test.js")).toBeUndefined();
    for (let round = 0; round < 3; round += 1) {
      expect(await write(PLAIN)).toBe("done");
      await shell("npm test");
      expect(await write(WITH_TAX)).toBe("done");
      await shell("npm test");
    }
  });

  it("lets a picture of the page, or any other tool that does more than read files, lift it", async () => {
    says("fix the total");
    await write(WITH_TAX);
    says("show me a picture without the fix, then put it back");
    await write(PLAIN);
    await call("browser_screenshot", {}, () => {});
    expect(await write(WITH_TAX)).toBe("done");
  });

  it("measures three values twice", async () => {
    for (const size of ["16", "32", "64"]) {
      says(`batch ${size}`);
      await write(size);
    }
    says("measure 64, 32 and 16 twice each and keep the best");
    for (const size of ["32", "16", "64", "32", "16", "64"]) {
      expect(await write(size)).toBe("done");
      await shell("node bench.js");
    }
  });

  it("does not take a move to a wrong place, a swap or a step on the way for an undo", async () => {
    says("make a helper");
    await write("help\n", "help.js");
    says("put the helper where the others are");
    expect(await move("help.js", "wrong.js")).toBe("done");
    expect(await move("wrong.js", "help.js")).toBe("done");

    says("make two");
    await write("a\n", "a.js");
    await write("b\n", "b.js");
    says("swap them");
    for (const [from, to] of [
      ["a.js", "t.js"],
      ["b.js", "a.js"],
      ["t.js", "b.js"],
    ] as const)
      expect(await move(from, to)).toBe("done");
    expect([cart("a.js"), cart("b.js")]).toEqual(["b\n", "a\n"]);

    says("add tax to the total");
    await write(WITH_TAX);
    says("move the tax into a function");
    for (const content of [PLAIN, `${PLAIN}const tax = 1.19;\n`, PLAIN, WITH_TAX])
      expect(await write(content)).toBe("done");
  });

  it("does not count what stood in a file only in the middle of an earlier message", async () => {
    says("add tax and a discount");
    await write(WITH_TAX);
    await write(WITH_BOTH);
    says("no discount, please");
    expect(await write(WITH_TAX)).toBe("done");
    expect(left("cart.js")).toBeUndefined(); // before that message there was no tax either
    expect(await write(WITH_BOTH)).toBe("done");
  });

  it("says that a file is as before only when it is", async () => {
    says("add tax to the total");
    await write(WITH_TAX);
    says("undo that and format the file");
    await write(PLAIN);
    expect(left("cart.js")).toBe('as before "add tax to the total"');
    await shell("npx prettier --write cart.js", () => writeFileSync(at("cart.js"), "formatted\n"));
    expect(left("cart.js")).toBeUndefined();

    // A command changes a file first: what it was like before this message is not known.
    writeFileSync(at("sum.js"), "total\n");
    says("tidy up");
    await shell("sed -i s/total/sum/ sum.js", () => writeFileSync(at("sum.js"), "sum\n"));
    await write("sum // x\n", "sum.js");
    await write("sum\n", "sum.js");
    expect(left("sum.js")).toBeUndefined();
    says("try a comment");
    await write("sum // x\n", "sum.js");
    await write("sum\n", "sum.js");
    expect(left("sum.js")).toBe("as before this message");
  });

  it("ends when the person writes something meanwhile, and with the next message", async () => {
    says("add tax to the total");
    await write(WITH_TAX);
    says("undo that");
    await write(PLAIN);
    expect(await write(WITH_TAX)).toBe("refused");
    personWrote(reply, undoStack.length);
    expect(await write(WITH_TAX)).toBe("done");
    says("undo that");
    await write(PLAIN);
    says("no, I want the tax");
    expect(await write(WITH_TAX)).toBe("done");
  });

  it("leaves Omega's own tries alone, and changes that are new", async () => {
    says("make the total right");
    for (const text of [WITH_TAX, PLAIN, WITH_TAX, PLAIN, WITH_BOTH])
      expect(await write(text)).toBe("done");
    says("now without the discount, and round it");
    expect(await write(WITH_TAX)).toBe("done");
    expect(await write("total = round(sum(prices) * 1.19)\n")).toBe("done");
    expect(left("cart.js")).toBeUndefined();
    expect(await edit("not there", "x")).toBe("done"); // the tool itself says what is wrong
  });

  it("calls a change that is made again a change, and names the message that was taken back", async () => {
    says("add tax to the total");
    await write(WITH_TAX);
    says("undo that");
    await write(PLAIN);
    says("add it again");
    await write(WITH_TAX);
    expect(left("cart.js")).toBeUndefined();
    says("and the discount");
    await write(WITH_BOTH);
    says("undo that");
    await write(WITH_TAX);
    expect(left("cart.js")).toBe('as before "and the discount"');
    says("all of it");
    await write(PLAIN);
    expect(left("cart.js")).toBe('as before "add tax to the total"');
  });

  it("does not touch /undo and /redo", async () => {
    says("add tax to the total");
    await write(WITH_TAX);
    const typed = (name: "undo" | "redo") =>
      stepEditHistory(
        name,
        { undoStack, redoStack },
        { workspaceRoot: root, wholeReply: true, force: false },
      );
    typed("undo");
    expect(cart()).toBe(PLAIN);
    typed("redo");
    expect(cart()).toBe(WITH_TAX);
    typed("undo");
    typed("redo");
    typed("undo");
    expect(cart()).toBe(PLAIN);
  });
});
