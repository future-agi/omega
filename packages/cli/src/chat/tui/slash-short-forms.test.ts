import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { computeSlashMenus, type SlashMenus } from "./slash-menu-state.js";
import { slashArgChoices } from "./slash-args.js";
import { slashCommandRequiresArgument } from "./slash-command-preview.js";
import { resolveSlashMenuEnter } from "./slash-menu-enter.js";
import { SLASH_LISTED_AFTER_1_9_0, SLASH_NAMES_THAT_RAN_ANOTHER } from "./slash-newer-commands.js";
import { allSlashCommandEntries, unlistedSlashTokens, type TuiSlashCommandInfo } from "./slash.js";

/**
 * Recorded from version 1.9.0; never write it anew from a later one. `names`: every name and alias a command answered
 * to. `enter`: what Enter did on every beginning of every name the composer knew, outcome -> the typed forms.
 * `run typed`: the typed name itself ran. `nothing`: no command answered.
 */
const RECORDED = JSON.parse(
  readFileSync(new URL("./__fixtures__/slash-short-forms-1.9.0.json", import.meta.url), "utf8"),
) as { readonly names: string; readonly enter: Readonly<Record<string, string>> };

/**
 * Forms where 1.9.0 only found a command by scattered letters (`/cla`: CLeAr), while the letters begin a name:
 * they now reach that name.
 */
const BY_SCATTERED_LETTERS: Readonly<Record<string, string>> = {
  "/cla": "run /claims",
  "/vo": "run /voice",
  "/voi": "run /voice",
};

let entries: readonly TuiSlashCommandInfo[];
let known: ReadonlySet<string>;
beforeAll(async () => {
  entries = await allSlashCommandEntries();
  const listed = entries.flatMap((entry) => [entry.name, ...(entry.aliases ?? [])]);
  known = new Set([...listed, ...(await unlistedSlashTokens())].map((name) => name.toLowerCase()));
}, 60_000); // loads the whole command catalog

const menusOf = (value: string): SlashMenus =>
  computeSlashMenus({
    value,
    commandEntries: entries,
    knownCommandTokens: known,
    menuDismissed: false,
    slashCategory: undefined,
    slashArgDismissed: false,
  });

function enterOn(typed: string, navigated = false): string {
  const picked = menusOf(typed).menuMatches[0];
  if (picked === undefined) return known.has(typed) ? "run typed" : "nothing";
  const enter = resolveSlashMenuEnter({
    typed,
    picked,
    fromEnter: true,
    navigated,
    knownTokens: known,
    wantsArgument: slashCommandRequiresArgument(picked) || slashArgChoices(picked.name).length > 0,
  });
  if (enter.kind === "complete") return `fill ${enter.name}`;
  if (enter.text !== typed) return `run ${enter.text}`;
  return known.has(typed) ? "run typed" : "nothing";
}

describe("a short form of a command keeps its meaning", () => {
  it("Enter does what it did in 1.9.0 on every beginning of every name that version had", () => {
    const forms = Object.entries(RECORDED.enter).flatMap(([outcome, typed]) =>
      typed.split(" ").map((form) => [form, outcome] as const),
    );
    expect(forms).toHaveLength(1534);
    const changed: string[] = [];
    for (const [form, before] of forms) {
      if (before === "nothing" || SLASH_NAMES_THAT_RAN_ANOTHER.has(form)) continue;
      const now = enterOn(form);
      if (now !== (BY_SCATTERED_LETTERS[form] ?? before))
        changed.push(`${form}: ${before} -> ${now}`);
    }
    expect(changed, "a new command goes into SLASH_LISTED_AFTER_1_9_0").toEqual([]);
  });

  it("every command the menu did not list in 1.9.0 is on the list, and every name on it is newly listed", () => {
    const before = new Set((RECORDED.enter["run typed"] ?? "").split(" "));
    const names = entries.filter((entry) => entry.isAlias !== true).map((entry) => entry.name);
    expect(
      names.filter((name) => !before.has(name) && !SLASH_LISTED_AFTER_1_9_0.has(name)),
    ).toEqual([]);
    // 1.9.0 ran these two when typed in full, but did not list them.
    expect([...SLASH_LISTED_AFTER_1_9_0].filter((name) => before.has(name))).toEqual([
      "/focus",
      "/voice",
    ]);
  });

  it("a new name that used to run another command shows both, and the first Enter only fills it in", () => {
    for (const [name, former] of SLASH_NAMES_THAT_RAN_ANOTHER) {
      const rows = menusOf(name).menuMatches;
      expect(rows.map((row) => row.name)).toEqual([name, former]);
      expect(rows.every((row) => row.summary.length > 0)).toBe(true);
      expect(enterOn(name)).toBe(`fill ${name}`);
      expect(enterOn(name, true)).toBe("run typed"); // chosen with the arrows
      expect(menusOf(`${name} `).menuMatches).toEqual([]); // filled in: the next Enter sends it
    }
  });
});
