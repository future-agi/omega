// The recorded coder turns of the smallest example: each reply is the next version the coder model
// proposes for the version it was shown. The third proposal simplifies too far and breaks a spec
// check, so the loop refuses it and stops.
import { lastUserText, type ModelRequestView, type ReplyOptions } from "@omega/core/testing";

export const MODEL = "openai:gpt-4o-mini";

export const V0 = "(title) => title.toLowerCase().replace(/ /g, '-')";
export const V1 = "(title) => title.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).join('-')";
export const V2 =
  "(title) => String(title ?? '').normalize('NFKD').replace(/[\\u0300-\\u036f]/g, '')" +
  ".toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).join('-')";
export const V3 = "(title) => String(title ?? '').toLowerCase().replace(/\\s+/g, '-')";

const NEXT: Record<string, string> = { [V0]: V1, [V1]: V2, [V2]: V3 };

export function responder() {
  return (view: ModelRequestView): ReplyOptions => {
    const current = lastUserText(view).split("Current version:\n")[1] ?? "";
    const next = NEXT[current.trim()];
    if (next === undefined) throw new Error(`no recorded coder turn for: ${current.slice(0, 80)}`);
    return { text: "```js\n" + next + "\n```" };
  };
}
