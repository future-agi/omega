/** A file on another computer that a message names: who is asked, and what an answer covers. Which paths lie there is told by placeElsewhere, which has tests of its own. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { farFilesOf } from "./far-files.js";
import type { AttachmentRef } from "./image-input.js";
import { SessionToolApprovals } from "./session-tool-approvals.js";
import type { ChatConfirmRequest } from "./types.js";

/** Here every path with a folder `on-NAME` lies on the computer NAME. */
vi.mock("./other-computer.js", async (original) => ({
  ...(await original<typeof import("./other-computer.js")>()),
  placeElsewhere: (target: string) => {
    const hidden = /[\\/]hidden-(\w+)[\\/](.*)$/u.exec(target);
    if (hidden !== null)
      return `\\\\?\\GLOBALROOT\\Device\\Mup\\${hidden[1]!}\\share\\${hidden[2]!}`;
    const [, computer, file] = /[\\/]on-(\w+)[\\/](.*)$/u.exec(target) ?? [];
    return computer === undefined
      ? undefined
      : `\\\\${computer}\\share\\${file!.replaceAll("/", "\\")}`;
  },
}));

let root = "";
beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-far-files-"));
  writeFileSync(path.join(root, "here.png"), "x");
});
afterAll(() => rmSync(root, { recursive: true, force: true }));
const ref = (value: string): AttachmentRef => ({ kind: "file", value });
const at = (computer: string, name: string): string => path.join(root, `on-${computer}`, name);

/** What stays unread when the person gives `answers`, in their order, and what stood on the cards. */
async function ask(
  names: readonly string[],
  answers: readonly ("no" | "yes" | "chat")[],
  given = new SessionToolApprovals(),
) {
  const cards: ChatConfirmRequest[] = [];
  const stays = await farFilesOf(true).ask(names.map(ref), given, async (request) => {
    cards.push(request);
    const answer = answers[cards.length - 1];
    if (answer === "chat") await request.onApprovalScope?.("session");
    return answer !== "no";
  });
  return { cards, closed: names.filter((name) => stays(name) !== undefined), stays, given };
}

describe("a file on another computer in a message", () => {
  it("counts as there without a look, and one of this computer only when it is there", () => {
    const { isThere } = farFilesOf(true);
    expect(isThere(ref(at("server", "gone.png")))).toBe(true);
    expect(isThere(ref(path.join(root, "here.png")))).toBe(true);
    expect(isThere(ref(path.join(root, "gone.png")))).toBe(false);
    expect(isThere({ kind: "url", value: "https://h.test/on-server/a.png" })).toBe(true);
  });

  it("is asked about in plain words, with its whole path", async () => {
    const plan = at("server", "plans/plan.pdf");
    const { cards, closed } = await ask([path.join(root, "here.png"), plan], ["yes"]);
    expect(closed).toEqual([]);
    expect(cards).toHaveLength(1);
    expect(cards[0]!.outsideFolder).toEqual({
      command: `plan.pdf lies on the computer "server". Read it?`,
      rows: ["\\\\server\\share\\plans\\plan.pdf"],
    });
    expect(cards[0]!.yes?.title).toBe("read a file on another computer");
    expect(cards[0]!.grants).toEqual(["session"]);
  });

  it("stays unread after a no, and says why", async () => {
    const plan = at("server", "plan.pdf");
    const { closed, stays } = await ask([plan], ["no"]);
    expect(closed).toEqual([plan]);
    expect(stays(plan)).toBe(
      `it lies on the computer "server", and Omega reads it there only after your yes`,
    );
  });

  it("is one question for each computer", async () => {
    const [a, b, c] = [at("server", "a.png"), at("other", "b.png"), at("server", "c.png")];
    const { cards, closed } = await ask([a, b, c, a], ["no", "yes"]);
    expect(cards.map(({ outsideFolder }) => outsideFolder!.command)).toEqual([
      `a.png and c.png lie on the computer "server". Read them?`,
      `b.png lies on the computer "other". Read it?`,
    ]);
    expect([...new Set(closed)]).toEqual([a, c]);
    const many = Array.from({ length: 9 }, (_, n) => at("server", `${n}.png`));
    const card = (await ask(many, ["yes"])).cards[0]!.outsideFolder!;
    expect(card.command).toBe(`9 files lie on the computer "server". Read them?`);
    expect(card.rows).toHaveLength(7);
    expect(card.rows.at(-1)).toBe("and 3 more");
  });

  it("needs no further question in this chat after the answer for the chat", async () => {
    const { given } = await ask([at("server", "a.png")], ["chat"]);
    expect(given.allowed).toEqual(["reading files on server that you name"]);
    expect((await ask([at("server", "b.png")], [], given)).cards).toEqual([]);
    expect((await ask([at("other", "b.png")], ["yes"], given)).cards).toHaveLength(1);
    expect((await ask([at("server", "b.png")], [], given.copy())).cards).toEqual([]);
    for (const row of ["SERVER", "\\\\server", given.allowed[0]!]) {
      given.forgetComputer("other");
      expect(given.computers).toEqual(["server"]);
      given.forgetComputer(row);
      expect(given.computers).toEqual([]);
      given.allowComputer("server");
    }
    given.clear();
    expect((await ask([at("server", "b.png")], ["no"], given)).cards).toHaveLength(1);
  });

  it("gets a yes for this one time only where the path does not name the computer", async () => {
    const [a, b] = ["one", "two"].map((name) => path.join(root, `hidden-${name}`, "a.png"));
    const { cards, given } = await ask([a!], ["chat"]);
    expect(cards[0]!.outsideFolder!.command).toBe("a.png lies on another computer. Read it?");
    expect(cards[0]!.grants).toEqual([]);
    expect(cards[0]!.yes?.again).toBeUndefined();
    expect(given.computers).toEqual([]);
    const next = await ask([b!, a!], ["no"], given);
    expect(next.cards).toHaveLength(1);
    expect(next.closed).toEqual([b, a]);
  });

  it("is read as before where nobody can answer", async () => {
    const files = farFilesOf(false);
    expect(files.isThere(ref(at("server", "gone.png")))).toBe(false);
    const confirm = vi.fn(async () => false);
    const stays = await files.ask(
      [ref(at("server", "a.png"))],
      new SessionToolApprovals(),
      confirm,
    );
    expect(stays(at("server", "a.png"))).toBeUndefined();
    expect(confirm).not.toHaveBeenCalled();
  });
});
