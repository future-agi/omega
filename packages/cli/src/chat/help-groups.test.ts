import { describe, expect, it } from "vitest";
import { HELP_FIRST, HELP_GROUPS, helpText, MORE_HELP } from "./help-groups.js";
import { allSlashCommandEntries, renderTuiHelp, tuiHelpSections } from "./tui/slash.js";
import { slashMenuNameOrder } from "./tui/slash-menu-words.js";

const wishes = [...HELP_GROUPS, MORE_HELP].flatMap(({ commands }) => commands);
const bare = (name: string): string => name.split(" ")[0]!;

describe("the short /help", () => {
  it("is grouped by what a person wants, and fits a window of 24 rows", () => {
    expect(HELP_GROUPS.map(({ title }) => title)).toEqual([
      "Work with agents",
      "Files & undo",
      "Model & speed",
      "Permissions",
      "Chats",
    ]);
    const text = helpText();
    expect(text[0]).toBe(HELP_FIRST);
    expect(text.length).toBeLessThanOrEqual(23);
    expect(Math.max(...text.map((row) => row.length))).toBeLessThanOrEqual(78);
  });

  it("names only commands that are there, each once, in the order of the list that / opens", async () => {
    const known = new Set((await allSlashCommandEntries()).map(({ name }) => name));
    const names = wishes.map(({ name }) => name);
    expect(new Set(names).size).toBe(names.length);
    for (const name of names) expect(known.has(bare(name)), name).toBe(true);
    for (const { commands } of HELP_GROUPS) {
      const own = commands.map(({ name }) => bare(name));
      expect(own).toEqual(slashMenuNameOrder(own));
    }
  }, 30_000);

  it("says each wish in a few plain words", () => {
    for (const { wish } of wishes) {
      expect(wish).toMatch(/^[A-Z]/u);
      expect(wish.length).toBeLessThanOrEqual(28);
      expect(wish).not.toMatch(/provider|session|backend|MCP|token|effective|—/iu);
    }
  });

  it("shows this project's own commands in the list and in the text", () => {
    const own = { name: "/deploy", summary: "deploy the shop", source: "project" as const };
    expect(tuiHelpSections([own]).at(-2)).toEqual({
      title: "Project commands",
      commands: [{ name: "/deploy", wish: "deploy the shop" }],
    });
    expect(renderTuiHelp([own])).toContain("[project] deploy the shop");
    expect(tuiHelpSections().at(-1)).toBe(MORE_HELP);
    const moreNames = MORE_HELP.commands.map((command) => command.name);
    expect(moreNames).toEqual(expect.arrayContaining(["/accounts", "/usage", "/limits"]));
  });
});
