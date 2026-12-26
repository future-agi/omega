import type { ModelProvider, ToolDefinition } from "@omega/core";
import { describe, expect, it } from "vitest";
import { currentHelper } from "../society/member-watch.js";
import { chatTools } from "./agent-runtime.js";
import { createDelegateSocietyWiring } from "./delegate-society-wiring.js";
import { TeamBoards } from "./tui/team-boards.js";
import { drawTeam, FIRST_VIEW, openHelpers, teamChatRow } from "./tui/team-draw.js";
import { openedView } from "./tui/team-keys.js";
import { cleaned } from "./tui/team-recorded.test-helper.js";

const INPUT = {
  items: ["acme", "globex", "initech", "umbrella", "hooli"],
  instruction: "One-line profile of",
  concurrency: 2,
};

/** Answers each request when it is let go. */
function provider(fail: string) {
  const open: (() => void)[] = [];
  const asked: string[] = [];
  const made: ModelProvider = {
    id: "made-up",
    supports: ["text"],
    generate: async (request) => {
      const thing = String(request.messages[0]?.content).split("Item: ")[1] ?? "";
      asked.push(`${thing} ${currentHelper()?.task ?? "nobody"}`);
      await new Promise<void>((resolve) => open.push(resolve));
      if (thing === fail) throw new Error("Model provider made-up failed: 400 {}");
      return { content: `${thing} makes things. More about it.` };
    },
  };
  return { made, asked, next: (): void => open.shift()?.() };
}

const wideOf = (tools: readonly ToolDefinition[]): ToolDefinition =>
  tools.find((tool) => tool.name === "wide_research")!;
const rest = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));

describe("wide_research on the team board", () => {
  it("shows each thing as a helper with its result, and says how many are to come", async () => {
    const boards = new TeamBoards(() => ({ text: "use five agents", at: Date.now() }));
    boards.messageBegan();
    const to = cleaned({
      onSocietyBoardEvent: (event) => boards.event(event),
      onTeamWatch: (event) => boards.watch(event),
    });
    const wiring = createDelegateSocietyWiring();
    wiring.attachSocietyStreamSink((event) => to.onSocietyBoardEvent(event as never));
    wiring.attachTeamWatchSink((event) => to.onTeamWatch(event));
    const { made, asked, next } = provider("initech");
    const tool = wideOf(chatTools(made, { delegateSociety: wiring }));
    const done = tool.execute(INPUT, {} as never);
    await rest();
    const board = boards.running!;
    const row = (): string =>
      teamChatRow(board, {}, Date.now(), 110, "/team")
        .map((piece) => piece.text)
        .join("");
    expect(openHelpers(board)).toBe(2);
    expect(row()).toMatch(/team +0 of 5 done, 2 work, 3 to come .*\/team opens it/u);
    for (let index = 0; index < 5; index += 1) {
      next();
      await rest();
    }
    const out = await done;
    expect(asked).toEqual(INPUT.items.map((item) => `${item} ${item}`));
    expect([...board.helpers.values()].map(({ name, end }) => [name.toLowerCase(), end])).toEqual([
      ["acme", "done"],
      ["globex", "done"],
      ["initech", "failed"],
      ["umbrella", "done"],
      ["hooli", "done"],
    ]);
    const [first, , third] = [...board.helpers.values()];
    expect(first?.sentence).toBe("acme makes things.");
    expect(third?.reason).toBe("the provider refused its request");
    const text = drawTeam({
      board,
      view: openedView(FIRST_VIEW, { board }),
      columns: 110,
      rows: 34,
      now: Date.now(),
      controls: false,
    })
      .rows.map((line) => line.map((piece) => piece.text).join(""))
      .join("\n");
    expect(text).toContain("These helpers cannot talk to each other.");
    expect(text).toContain("4 done so far · 1 failed");
    expect(text).not.toContain("to come");
    // The tool gives the model what it gave before.
    const other = provider("initech");
    const plain = wideOf(chatTools(other.made)).execute(INPUT, {} as never);
    await rest();
    for (let index = 0; index < 5; index += 1) {
      other.next();
      await rest();
    }
    expect(await plain).toEqual(out);
  });

  it("a stop leaves nobody working, and what never began is counted", async () => {
    const boards = new TeamBoards(() => ({ text: "use five agents", at: Date.now() }));
    boards.messageBegan();
    const wiring = createDelegateSocietyWiring();
    wiring.attachSocietyStreamSink((event) => boards.event(event as never));
    wiring.attachTeamWatchSink((event) => boards.watch(event));
    const { made } = provider("nobody");
    void wideOf(chatTools(made, { delegateSociety: wiring })).execute(INPUT, {} as never);
    await rest();
    boards.messageEnded("stopped by you", undefined);
    const board = boards.ended!;
    expect(openHelpers(board)).toBe(0);
    expect(
      teamChatRow(board, {}, Date.now(), 200, "/team")
        .map((piece) => piece.text)
        .join(""),
    ).toContain("5 tasks: 0 done, 2 gave no result, 3 not begun");
  });

  it("starts nothing for a call that the tool refuses", async () => {
    const boards = new TeamBoards(() => ({ text: "x", at: 1 }));
    boards.messageBegan();
    const wiring = createDelegateSocietyWiring();
    wiring.attachSocietyStreamSink((event) => boards.event(event as never));
    wiring.attachTeamWatchSink((event) => boards.watch(event));
    const { made } = provider("nobody");
    const tool = wideOf(chatTools(made, { delegateSociety: wiring }));
    expect(await tool.execute({ items: ["a"], instruction: "" }, {} as never)).toHaveProperty(
      "error",
    );
    expect(boards.running).toBeUndefined();
  });
});
