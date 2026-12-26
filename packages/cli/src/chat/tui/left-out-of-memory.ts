/** What Omega keeps out of its memory, in the words of a person: the kinds of core's masking are names for programs. */
import type { RunOutput, ToolResult } from "@omega/core";
import { rememberedLine } from "../told-to-remember.js";
import { savedRuleLines } from "../rules-said.js";
import { secretsLeftOutOfFacts } from "../tool-secret-notice.js";

const WORDS: Readonly<Record<string, string>> = {
  "pii.email": "the e-mail address",
  "pii.phone-e164": "the phone number",
  "pii.credit-card": "the card number",
};

/** `Omega did not save the e-mail address and the phone number.` Undefined when nothing was left out. */
export function leftOutLine(kinds: readonly string[]): string | undefined {
  if (kinds.length === 0) return undefined;
  const words = [
    ...new Set(
      kinds.map((kind) => (Object.hasOwn(WORDS, kind) ? WORDS[kind]! : "other personal data")),
    ),
  ];
  const last = words.pop()!;
  return `Omega did not save ${words.length > 0 ? `${words.join(", ")} and ` : ""}${last}.`;
}

/** What stands in the memory in the place of such data. */
const LEFT_OUT_MARK = /\[REDACTED:[^\]]+\]/gu;

/** What the person reads after an order to remember something: what was saved, and what of it was not. */
export function savedLine(...[saved, how]: Parameters<typeof rememberedLine>): string {
  const leftOut = saved.ok ? leftOutLine(saved.masked?.kinds ?? []) : undefined;
  const line = rememberedLine(saved, how).replace(LEFT_OUT_MARK, "[…]");
  return leftOut === undefined ? line : `${line} ${leftOut}`;
}

/** The same for all that one turn saved. */
export function leftOutOfTurn(masked: RunOutput["memoriesMasked"]): string | undefined {
  return leftOutLine((masked ?? []).flatMap(({ kinds }) => kinds));
}

/** The same for the facts alone that the model saved with its `remember` tool: the person asked for them. */
export function leftOutOfFacts(results: readonly ToolResult[]): string | undefined {
  return leftOutLine(
    results.flatMap(({ name, content }) => {
      const masked =
        name === "remember" && content !== null && typeof content === "object"
          ? (content as { readonly masked?: { readonly kinds?: unknown } | null }).masked
          : undefined;
      const kinds = masked?.kinds;
      return Array.isArray(kinds) ? kinds.filter((kind) => typeof kind === "string") : [];
    }),
  );
}

/** What the model saved in a turn: each new rule, and that a fact with a key or a password in it was saved without it. */
export function savedInTurn(results: readonly ToolResult[]): string | undefined {
  const lines = [
    ...savedRuleLines(results),
    ...(secretsLeftOutOfFacts(results) === undefined
      ? []
      : ["What Omega saved holds no key and no password: it left them out."]),
  ];
  return lines.length === 0 ? undefined : lines.join("\n");
}
