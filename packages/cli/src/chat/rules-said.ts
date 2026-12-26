/**
 * Which save of a rule needs the person's yes, and what Omega says when one was saved. Only the person makes a rule: whole sentences that they typed in
 * this message (typed-rule.ts), or words that stood on a card. What a page, a file or a tool says can so never become one by itself.
 */
import type { ToolDefinition, ToolResult } from "@omega/core";
import { ownField } from "../own-fields.js";
import { asksBeforeChanges } from "./rule-places.js";
import type { Rule } from "./rules.js";

/** On the save tool: why this call needs a yes, or undefined. It travels with every copy of the tool. */
export const NEEDS_YES: unique symbol = Symbol("omega.chat.ruleNeedsYes");
export type NeedsYes = (args: unknown, hasOutsideText: () => boolean) => string | undefined;

/** Why saving this call's rule needs a yes; undefined for a fact, and for what the person typed. */
export function ruleNeedsYes(
  tool: ToolDefinition | undefined,
  args: unknown,
  hasOutsideText: () => boolean,
): string | undefined {
  return (tool as { readonly [NEEDS_YES]?: NeedsYes } | undefined)?.[NEEDS_YES]?.(
    args,
    hasOutsideText,
  );
}

const placeOf = ({ project }: Pick<Rule, "project">): string =>
  project === undefined ? "every chat" : "this project";
const ended = (words: string): string => `${words}${/[.!?…。]$/u.test(words) ? "" : "."}`;

/** The line that says what was saved, and below it how far a rule with places goes. */
export const savedRuleLine = (rule: Rule, isNew: boolean, replaced: readonly Rule[] = []): string =>
  `✓ ${isNew ? "Rule" : "Already a rule"} for ${placeOf(rule)}: ${ended(rule.words)}${replaced.map(({ words }) => ` In place of: ${ended(words)}`).join("")}${rule.places === undefined ? "" : `\n${asksBeforeChanges(rule.places)}`}`;
/** Once behind such lines. */
export const RULES_HINT = "/memory shows your rules and takes one away.";

/** In place of a rule that Omega is to ask less often. */
export const ASKING_IS_SET =
  "Not a rule: when Omega asks you is set with /permissions. It goes on asking as before.";
/** Behind a rule that has to do with asking: the model may promise more than a rule can do. */
export const ASKING_HINT = "When Omega asks you for a yes is set with /permissions, not by a rule.";
const ABOUT_ASKING =
  /(?<!\p{L})(?:ask|confirm|permission|approv|frag(?:e|en|st|t)?(?!\p{L})|nachfrag|rückfrag|bestätig|erlaubnis|demand(?:e|er|es|ez)?(?!\p{L})|autoris|pregunt|permiso|pergunt|permiss|chied|conferm|permess|vraag|vragen|toestemming|pyta|zgod|спр[ао]ш|спроси|подтвержд|разреш|onay|पूछ|अनुमति)|聞[いかく]|確認|許可|[问問]我|确认|批准|물어|확인|허락/iu;

/** Under this name the save tool's answer holds the line that the person is to read. */
export const LINE_FOR_THE_PERSON = "said";

/** The lines about rules that were saved in a turn, one for each rule: written by the program, whatever the model says about it. */
export function savedRuleLines(results: readonly ToolResult[]): readonly string[] {
  const lines = new Map<unknown, string>();
  let [isSaved, isAboutAsking] = [false, false];
  for (const { name, ok, content } of results) {
    if (
      name !== "remember" ||
      ok === false ||
      content === null ||
      typeof content !== "object" ||
      Array.isArray(content)
    )
      continue;
    const [line, id] = [ownField(content, LINE_FOR_THE_PERSON), ownField(content, "id")];
    if (typeof line !== "string") continue;
    if (!lines.has(id ?? line)) lines.set(id ?? line, line);
    isSaved ||= id !== undefined;
    const words = ownField(content, "rule");
    // A rule with a place does ask there, and its own line says how far.
    isAboutAsking ||=
      typeof words === "string" &&
      ABOUT_ASKING.test(words) &&
      ownField(content, "asksBeforeChangesIn") === undefined;
  }
  return [
    ...lines.values(),
    ...(isAboutAsking ? [ASKING_HINT] : []),
    ...(isSaved ? [RULES_HINT] : []),
  ];
}
