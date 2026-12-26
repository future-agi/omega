import { describe, expect, it } from "vitest";
import { slashArgChoices } from "./slash-args.js";
import { SLASH_ASKS_NAMES, slashAsks } from "./slash-asks.js";
import { slashCommandRequiresArgument } from "./slash-command-preview.js";
import { slashOpensACard } from "./slash-menu-enter.js";
import { allSlashCommandEntries } from "./slash.js";
// Loaded here, because the command list loads it on first use and a test's time limit should not cover that.
import "../command-palette.js";

describe("what to type behind a command", () => {
  it("every built-in command that cannot do anything alone says it in a sentence, and no sentence is left over", async () => {
    const needWords = (await allSlashCommandEntries())
      .filter(
        (entry) =>
          entry.isAlias !== true &&
          slashCommandRequiresArgument(entry) &&
          !slashOpensACard(entry) &&
          slashArgChoices(entry.name).length === 0,
      )
      .map(({ name }) => name);
    expect([...SLASH_ASKS_NAMES].sort()).toEqual([...needWords].sort());
  }, 30_000);

  it("the sentences are plain: no signs of a form, and short enough for a narrow window", () => {
    for (const name of SLASH_ASKS_NAMES) {
      const words = slashAsks({ name });
      expect(words, name).toMatch(/^Type .+\.$/u);
      expect(words, name).not.toMatch(/[<>[\]|`]|--/u);
      expect(words!.length, name).toBeLessThanOrEqual(76);
    }
  });

  it("a command that can take words, and one of the person's own, show their form as before", () => {
    expect(slashAsks({ name: "/review", usage: "/review [scope]" })).toBe("/review [scope]");
    expect(slashAsks({ name: "/add", usage: "/add <what>", source: "own" })).toBe("/add <what>");
    expect(slashAsks({ name: "/new", usage: "/new" })).toBeUndefined();
  });

  it("a remark in brackets is no word to type: /restart runs", () => {
    expect(
      slashCommandRequiresArgument({ name: "/restart", usage: "/restart (in a terminal only)" }),
    ).toBe(false);
    expect(
      slashCommandRequiresArgument({
        name: "/branch",
        usage: "/branch <name> (to branch this conversation, use /fork)",
      }),
    ).toBe(true);
  });
});
