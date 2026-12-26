/** "Thanks!" gets short instructions; what the person had saved, and their rules, stay in them. */
import { expect, it } from "vitest";
import { compactConversationalSystemPrompt } from "./deferred-tools-provider.js";
import { ALL_ARE_HERE, FACTS_HEADER, MANY_FACTS } from "./few-facts.js";
import { RULES_HEADER } from "./rules-text.js";
import { RULES_UNREADABLE } from "./standing-section.js";

const LONG = "# Who you are\nOmega.\n\n# Interactive turns\nA long part about turns.";
const FACTS = `${FACTS_HEADER}\n- [f1] written=2026-12-26T20:00:00.000Z always answer me in German\n${ALL_ARE_HERE}`;
const RULES = `${RULES_HEADER}\n- [1] every chat: "end with Fertig"`;

it.each([
  ["facts", FACTS],
  ["too many facts", MANY_FACTS],
  ["rules", RULES],
  ["both", `${FACTS}\n\n${RULES}`],
  ["rules that cannot be read", RULES_UNREADABLE],
])("%s", (_name, standing) => {
  const short = compactConversationalSystemPrompt(`${LONG}\n\n${standing}`);
  expect(short).not.toContain("A long part about turns.");
  expect(short.endsWith(`\n\n${standing}`)).toBe(true);
});
