import { describe, expect, it } from "vitest";
import {
  SLASH_MENU_FIRST,
  SLASH_MENU_WORDS,
  slashMenuNameOrder,
  slashMenuOffers,
  slashMenuOrder,
  slashMenuPlace,
  slashMenuText,
} from "./slash-menu-words.js";
import { allSlashCommandEntries, renderTuiHelp, withOwnSlashCommands } from "./slash.js";
// Loaded here, because the command list loads it on first use and a test's time limit should not cover that.
import "../command-palette.js";

const sentences = Object.values(SLASH_MENU_WORDS).flatMap((words) => Object.entries(words));

describe("the words of the / menu", () => {
  it("every built-in command has one place and one sentence, and no sentence is left over", async () => {
    const listed = (await allSlashCommandEntries())
      .filter((entry) => entry.isAlias !== true)
      .map((entry) => entry.name);
    const named = sentences.map(([name]) => name);
    expect(new Set(named).size).toBe(named.length);
    expect(
      listed.filter((name) => !named.includes(name)),
      "no sentence in slash-menu-words.ts",
    ).toEqual([]);
    expect(
      named.filter((name) => !listed.includes(name)),
      "a sentence for a command that is not in the list",
    ).toEqual([]);
  }, 30_000);

  it("the sentences are short and plain: no arguments, no words of ours", () => {
    for (const [name, sentence] of sentences) {
      expect(sentence.length, name).toBeLessThanOrEqual(50);
      expect(sentence, name).not.toMatch(/[—|<>[\]`]|--/u);
      expect(sentence, name).not.toMatch(
        /\b(?:societ|organism|lane|receipt|posture|organ|cockpit|elastic|govern|artifact|transcript|composer|provenance|runtime|deterministic|session|turn effect)/iu,
      );
      expect(sentence.endsWith("."), name).toBe(false);
    }
    // The first rows are read whole in a window of 60 columns.
    for (const name of SLASH_MENU_FIRST) {
      expect(sentences.find(([other]) => other === name)?.[1].length, name).toBeLessThanOrEqual(40);
    }
  });

  it("starts with the everyday commands, goes on by name and keeps the rare ones for the end", async () => {
    const offered = (await allSlashCommandEntries()).filter(
      (entry) => entry.isAlias !== true && slashMenuOffers(entry),
    );
    const order = slashMenuOrder(offered);
    expect(order.slice(0, SLASH_MENU_FIRST.length).map((entry) => entry.name)).toEqual(
      SLASH_MENU_FIRST,
    );
    const rest = order.slice(SLASH_MENU_FIRST.length);
    const rareFrom = rest.findIndex((entry) => slashMenuPlace(entry) === "rare");
    expect(rareFrom).toBeGreaterThan(100);
    expect(rest.slice(rareFrom).every((entry) => slashMenuPlace(entry) === "rare")).toBe(true);
    for (const part of [rest.slice(0, rareFrom), rest.slice(rareFrom)]) {
      expect(part.map((entry) => entry.name)).toEqual(
        part.map((entry) => entry.name).sort((a, b) => a.localeCompare(b)),
      );
    }
  }, 30_000);

  it("the short /help and Tab in the line chat keep the same order", async () => {
    const helpNames = [...renderTuiHelp().matchAll(/^ {2}(\/[a-z]+)/gmu)].map((match) => match[1]!);
    for (const { from, to } of [
      { from: "/model", to: "/resume" },
      { from: "/undo", to: "/add" },
      { from: "/agents", to: "/memory" },
      { from: "/settings", to: "/exit" },
    ]) {
      const part = helpNames.slice(helpNames.indexOf(from), helpNames.indexOf(to) + 1);
      expect(part).toEqual(slashMenuNameOrder(part));
      expect(part.length).toBeGreaterThan(1);
    }
    expect(slashMenuNameOrder(["/why", "/zoo", "/bg", "/exit", "/model"])).toEqual([
      "/model",
      "/exit",
      "/bg",
      "/zoo",
      "/why",
    ]);
  });

  it("a command of the person's own keeps its words and stands in All by name; the built-in it hides keeps its tab", async () => {
    const entries = withOwnSlashCommands(await allSlashCommandEntries(), [
      { name: "/pr", summary: "our way to open a pull request", kind: "skill" },
    ]);
    const own = entries.find((entry) => entry.name === "/pr")!;
    const hidden = entries.find((entry) => entry.name === "/omega:pr")!;
    expect([slashMenuPlace(own), slashMenuText(own, "en")]).toEqual([
      "own",
      "our way to open a pull request",
    ]);
    expect([slashMenuPlace(hidden), slashMenuText(hidden, "en")]).toEqual([
      "code",
      "Omega · push and open a draft pull request",
    ]);
    const names = slashMenuOrder(entries.filter(slashMenuOffers)).map((entry) => entry.name);
    const at = names.indexOf("/pr");
    expect(names[at - 1]!.localeCompare("/pr")).toBeLessThan(0);
    expect(names[at + 1]!.localeCompare("/pr")).toBeGreaterThan(0);
  }, 30_000);
});
