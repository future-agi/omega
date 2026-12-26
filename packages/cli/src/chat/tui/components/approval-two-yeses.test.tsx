/** A card with more to read than it has room for: the first yes shows the whole text, the second one allows. Nobody is refused, and nobody allows what never stood there. */
import type { ToolApprovalRequest } from "@omega/core";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeChatApproveTool } from "../../approval-gate.js";
import type { ChatConfirmRequest } from "../../types.js";
import { createTrackedInkRenderer } from "../ink-test-renderer.test-helper.js";
import { noAnswerBefore, promptTakesEnter } from "../prompt-ready.test-helper.js";
import { defaultTuiTheme } from "../theme.js";
import type { TuiApprovalRequest } from "../types.js";
import { ApprovalOverlay } from "./ApprovalOverlay.js";

vi.setConfig({ testTimeout: 30_000 });
const { render, cleanup } = createTrackedInkRenderer();
beforeEach(noAnswerBefore);
afterEach(cleanup);
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/** Longer than the whole text has to stand there, and than a digit waits to be alone. */
const READ_MS = 1_100;
const ALONE_MS = 800;

const PEOPLE = Array.from(
  { length: 16 },
  (_, at) => `Person ${at + 1}\tperson${at + 1}@example.com\tcity ${at + 1}`,
);
const TABLE = PEOPLE.join("\n");

/** What the gate asks about a table that is typed into a page, after the chat has read pages and private data. */
async function typingCard(): Promise<TuiApprovalRequest> {
  let asked: ChatConfirmRequest | undefined;
  const approve = makeChatApproveTool(
    {
      workspace: process.cwd(),
      confirm: async (request) => {
        asked = request;
        return false;
      },
    },
    true,
    {} as Parameters<typeof makeChatApproveTool>[2],
    true,
    () => [],
    undefined,
    undefined,
    () => "default",
    undefined,
    () => true,
  );
  await approve({
    toolName: "browser_type",
    arguments: { ref: "e214", text: TABLE, clear: true, pressEnter: true },
    reason:
      "trifecta_egress: this turn read untrusted source web_search and sensitive source file_read; a shell or network action requires explicit approval.",
    annotations: {
      title: "Type in browser page",
      readOnly: false,
      destructive: true,
      openWorld: true,
      provenance: { kind: "built-in" },
    },
  } as unknown as ToolApprovalRequest);
  if (asked === undefined) throw new Error("the gate did not ask");
  return cardOf(asked);
}
const cardOf = (asked: ChatConfirmRequest): TuiApprovalRequest => ({
  id: "ap-1",
  command: asked.command,
  origin: "foreground",
  risk: String(asked.risk),
  fromLocalGate: true,
  ...(asked.factor === undefined ? {} : { factor: asked.factor }),
  ...(asked.detail === undefined ? {} : { detail: asked.detail }),
  ...(asked.yes === undefined ? {} : { yes: asked.yes }),
  allowedDecisions: ["deny", "once", ...(asked.grants ?? [])],
});
const LONG: TuiApprovalRequest = {
  id: "long",
  command: Array.from({ length: 60 }, (_, at) => `echo step ${at + 1}`).join("\n"),
  risk: "moderate",
  fromLocalGate: true,
  allowedDecisions: ["deny", "once", "session"],
};

function show(request: TuiApprovalRequest, columns = 100, rows = 30) {
  const onDecide = vi.fn();
  const words: string[] = [];
  const element = (next: TuiApprovalRequest, wide = columns, high = rows): ReactElement => (
    <ApprovalOverlay
      theme={defaultTuiTheme}
      request={next}
      onDecide={onDecide}
      columns={wide}
      rows={high}
      onStrayInput={(text) => void words.push(text)}
    />
  );
  const view = render(element(request));
  return {
    decided: () => onDecide.mock.calls.map(([decision]) => decision),
    words,
    frame: () => view.lastFrame() ?? "",
    press: async (key: string, then = 150) => {
      view.stdin.write(key);
      await wait(then);
    },
    change: (next: TuiApprovalRequest, wide?: number, high?: number) =>
      view.rerender(element(next, wide, high)),
  };
}

describe("the card of the owner", () => {
  it.each([200, 120, 80, 40])(
    "is answered with two keys at %i columns, and with one more for each page it needs",
    async (columns) => {
      const card = show(await typingCard(), columns, 40);
      await promptTakesEnter();
      if (process.env["OMEGA_TEST_PICTURES"] === "1")
        console.log(`PICTURE ${columns}\n${card.frame()}\nEND`);
      await card.press("1", ALONE_MS);
      if (process.env["OMEGA_TEST_PICTURES"] === "1")
        console.log(`PICTURE ${columns} opened\n${card.frame()}\nEND`);
      expect(card.decided()).toEqual([]);
      expect(card.frame()).toContain("person1@example.com");
      // Private data was read before: what does not fit in the window is read to its end.
      for (
        let pages = 0;
        pages < 4 && card.frame().replace(/\s+/gu, " ").includes(" are left");
        pages += 1
      ) {
        await wait(READ_MS);
        await card.press("1", ALONE_MS);
        expect(card.decided()).toEqual([]);
      }
      expect(card.frame()).toContain("person16@example.com");
      await wait(READ_MS);
      await card.press("1", ALONE_MS);
      expect(card.decided()).toEqual(["once"]);
    },
  );
});

describe("the second yes", () => {
  const opened = async () => {
    const card = show(LONG);
    await promptTakesEnter();
    await card.press("1", ALONE_MS);
    expect(card.frame()).toContain("lines you have not seen");
    expect(card.decided()).toEqual([]);
    return card;
  };

  it("does not count when it comes before the text could be read, and is not kept for later", async () => {
    const card = show(LONG);
    await promptTakesEnter();
    await card.press("1", ALONE_MS);
    await card.press("1", 2_000);
    expect(card.decided()).toEqual([]);
    await card.press("1", ALONE_MS);
    expect(card.decided()).toEqual(["once"]);
  });

  it("is the same choice: 1 and then 2 is a first 2", async () => {
    const card = await opened();
    await wait(READ_MS);
    await card.press("2", ALONE_MS);
    expect(card.decided()).toEqual([]);
    await wait(READ_MS);
    await card.press("2", ALONE_MS);
    expect(card.decided()).toEqual(["session"]);
  });

  it("counts after paging, and needs none", async () => {
    const card = await opened();
    await wait(READ_MS);
    await card.press(" ", 600);
    await card.press("1", ALONE_MS);
    expect(card.decided()).toEqual(["once"]);
  });

  it.each([
    ["another sign", async (card: Awaited<ReturnType<typeof opened>>) => await card.press("x")],
    [
      "another size of the window",
      async (card: Awaited<ReturnType<typeof opened>>) => void card.change(LONG, 90),
    ],
    ["a stop of the program", async () => void process.emit("SIGCONT")],
    [
      "Esc, which goes back to the card and answers nothing",
      async (card: Awaited<ReturnType<typeof opened>>) => await card.press("\u001b", 200),
    ],
  ])("is taken back by %s", async (_what, between) => {
    const card = await opened();
    await wait(READ_MS);
    await between(card);
    await wait(200);
    await card.press("1", ALONE_MS);
    expect(card.decided()).toEqual([]);
  });

  it("does not count for another request that has come in its place", async () => {
    const card = await opened();
    await wait(READ_MS);
    card.change({ ...LONG, id: "other", command: `${LONG.command}\nnpm publish` });
    await wait(500);
    await card.press("1", ALONE_MS);
    expect(card.decided()).toEqual([]);
  });

  it("is no part of a number and no held key", async () => {
    const card = await opened();
    await wait(READ_MS);
    await card.press("12", ALONE_MS);
    expect(card.decided()).toEqual([]);
    for (let at = 0; at < 20; at += 1) await card.press("1", 40);
    expect(card.decided()).toEqual([]);
  });
});

it("what nobody can take back is read to the end: each yes shows the next page, and the last one allows", async () => {
  const card = show({
    ...LONG,
    factor: "recursive_force_remove",
    command: `${LONG.command}\nrm -rf build`,
  });
  await promptTakesEnter();
  await card.press("1", ALONE_MS);
  expect(card.frame()).toContain("shows the next lines");
  let presses = 0;
  while (card.decided().length === 0 && presses < 8) {
    await wait(READ_MS);
    expect(card.frame().includes("rm -rf build") || presses < 7).toBe(true);
    await card.press("1", ALONE_MS);
    presses += 1;
  }
  expect(card.decided()).toEqual(["once"]);
  expect(presses).toBeGreaterThan(1);
});

it("a change that Omega cannot show to its end can be allowed one time, and the choice says what is missing", async () => {
  const diff = [
    ...Array.from({ length: 30 }, (_, at) => `+line ${at + 1}`),
    "… +25 more diff lines",
  ].join("\n");
  const card = show({
    id: "cut",
    command: "edit src/a.ts",
    risk: "moderate",
    kind: "file_edit",
    workspaceContained: true,
    fromLocalGate: true,
    detail: diff,
    allowedDecisions: ["deny", "once", "session"],
  });
  await promptTakesEnter();
  expect(card.frame()).not.toContain("allow edits");
  await card.press("1", ALONE_MS);
  expect(card.frame().replace(/[\s║]+/gu, " ")).toContain("25 lines that Omega does not show");
  await wait(READ_MS);
  await card.press("1", ALONE_MS);
  expect(card.decided()).toEqual(["once"]);
});

it("characters that cannot be seen are shown as codes, and always take two keys", async () => {
  const card = show({
    id: "hidden",
    command: "echo a\u200bb",
    risk: "moderate",
    fromLocalGate: true,
    allowedDecisions: ["deny", "once"],
  });
  await promptTakesEnter();
  await card.press("1", ALONE_MS);
  expect(card.decided()).toEqual([]);
  await wait(READ_MS);
  await card.press("1", ALONE_MS);
  expect(card.decided()).toEqual(["once"]);
});
