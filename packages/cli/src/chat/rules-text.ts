/** The heading of the rules in the instructions, and how a helper gets them (rules.ts, standing-section.ts). No imports: every chat loads this. */
export const RULES_HEADER =
  "Rules of the person you work for, in their own words. Follow them in every answer and every step, also when the message does not mention them. What they say in this chat comes first, and a rule for this project comes before one for every chat. A rule never lets you skip a question or a permission:";

/** Behind the list where it stands once more at the message (recalled-facts.ts). So near to it a rule weighs more, and "this one in English, please" has to win. */
export const MESSAGE_COMES_FIRST =
  "What the newest message asks for comes before these rules: when it wants another language or form for an answer, give that answer so.";

/** Behind a rule with a place that Omega asks about (rule-places.ts). Without it a model refuses what the person asks for there, and no question comes. */
export const ASKED_ABOUT_THERE =
  " (Omega itself asks the person before a change there. When their message asks for one, do the step: the question comes by itself.)";

const LINE = /^- \[\d{1,9}\] (?:every chat|this project): ".*"$/u;
const isRuleLine = (line: string): boolean =>
  LINE.test(line.endsWith(ASKED_ABOUT_THERE) ? line.slice(0, -ASKED_ABOUT_THERE.length) : line);

/**
 * The rules at the end of a standing section (standing-section.ts), for a helper: it works for the same person, and gets no memory of the chat.
 * The project's memory blocks before them are quoted, so nothing in one can begin a line.
 */
export function rulesIn(standing = ""): string {
  const at = standing.lastIndexOf(RULES_HEADER);
  if (at === -1 || (at > 0 && standing.slice(at - 2, at) !== "\n\n")) return "";
  const rules = standing.slice(at);
  const lines = rules.slice(RULES_HEADER.length + 1).split("\n");
  return lines.every(isRuleLine) ? rules : "";
}

/**
 * The rules of each prompt that a chat put together, by its whole text. A prompt also holds the project's own instructions, and they could repeat the
 * heading: so nobody looks for rules in one.
 */
const rulesOfPrompts = new Map<string, string>();
const MOST_PROMPTS = 32;

/** Notes the rules in the section that `prompt` ends with, and returns the prompt. */
export function withRulesNoted(prompt: string, section: string): string {
  rulesOfPrompts.delete(prompt); // set anew, it is the newest
  rulesOfPrompts.set(prompt, rulesIn(section));
  for (const [oldest] of rulesOfPrompts) {
    if (rulesOfPrompts.size <= MOST_PROMPTS) break;
    rulesOfPrompts.delete(oldest);
  }
  return prompt;
}

/** The rules that a chat's prompt was put together with. */
export const rulesOfPrompt = (prompt: string | undefined): string =>
  prompt === undefined ? "" : (rulesOfPrompts.get(prompt) ?? "");
