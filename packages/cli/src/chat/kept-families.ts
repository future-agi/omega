/**
 * How a yes to a script or tool of the project is written in the store of kept answers, and read back: its name, the
 * folder it is for and the print of what it ran. An earlier release compares the whole text with a command, so it asks.
 */
import path from "node:path";
import { regExpExec, regExpTest } from "../own-fields.js";
import type { ApprovalRule } from "./approval-rules.js";
import type { AllowedFamily } from "./yes-kinds.js";

const RULE = /^(\S[^*@#]*) \* @(\/.*) #([0-9a-f]{64})$/u;

/** `./run.sh` and `node app/cli.js`: a file of the project. */
const SCRIPT_FILE = /^(?:\.\/|(?:node|tsx|ts-node|python3|ruby|php) )/u;

/** The rule for `family`; undefined when its folder cannot be written so that it reads back the same. */
export function familyRule(family: AllowedFamily): string | undefined {
  // Nobody sees when a script file changes, so its yes ends with the chat.
  if (family.name !== "node --test" && regExpTest(SCRIPT_FILE, family.name)) return undefined;
  const rule = `${family.name} * @${family.place} #${family.print}`;
  const back = family.place === family.ranIn ? readRule(rule) : undefined;
  const same =
    back !== undefined &&
    back.name === family.name &&
    back.place === family.place &&
    back.print === family.print;
  return same && !/\s\s|[^\S ]/u.test(rule) ? rule : undefined;
}

function readRule(pattern: string): AllowedFamily | undefined {
  const parts = regExpExec(RULE, pattern);
  const [name, place, print] = parts === null ? [] : parts.slice(1);
  if (name === undefined || place === undefined || print === undefined) return undefined;
  return path.normalize(place) === place ? { name, place, ranIn: place, print } : undefined;
}

/** The script or tool a kept rule stands for; undefined for every other rule. */
export function keptFamily(
  rule: Pick<ApprovalRule, "kind" | "pattern">,
): AllowedFamily | undefined {
  return rule.kind === "command-prefix" ? readRule(rule.pattern) : undefined;
}

export function keptFamilies(rules: readonly ApprovalRule[]): readonly AllowedFamily[] {
  return rules.flatMap((rule) => keptFamily(rule) ?? []);
}
