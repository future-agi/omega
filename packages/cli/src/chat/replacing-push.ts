/** A push that replaces or deletes commits on the other side: Omega asks before each one, also where it asks about little else. */
import type { LocalSandbox, ToolApprovalRequest } from "@omega/core";
import { regExpReplace, regExpTest } from "../own-fields.js";
import { commandsStartedByCall } from "./tool-rule-commands.js";
import { commandLineFromArgs, stringField } from "./utils.js";

const GIT = /(?:^|[\\/])git(?:\.exe)?$/iu;
/** Options of git itself whose value is the next word. */
const TAKES_THE_NEXT =
  /^(?:-[cC]|--(?:git-dir|work-tree|namespace|super-prefix|config-env|attr-source))$/u;
/** `--force` and its kin, `--delete`, `--mirror`, `--prune`, as short as git takes them, and `+main` or `:main`. */
const REPLACES = /^(?:--(?:for|de|m|pru)|-[a-z\d]*[fd]|[+:])/iu;

/** Whether `words` are such a push. */
export function replacesByPush(words: readonly string[]): boolean {
  if (!regExpTest(GIT, words[0] ?? "")) return false;
  let at = 1;
  while (words[at]?.startsWith("-") === true) at += regExpTest(TAKES_THE_NEXT, words[at]!) ? 2 : 1;
  return words[at] === "push" && words.slice(at + 1).some((word) => regExpTest(REPLACES, word));
}

/** Whether the line of `request` starts such a push, wherever it stands in the line. */
export async function startsReplacingPush(
  request: ToolApprovalRequest,
  sandbox: Partial<Pick<LocalSandbox, "environmentOf">>,
  root?: string,
): Promise<boolean> {
  const written = `${commandLineFromArgs(request.arguments)}\n${stringField(request.arguments, "stdin") ?? ""}`;
  const line = regExpReplace(written, /\\\n|['"\\]/gu, "");
  // Most lines hold no such word and are not read a second time.
  if (!regExpTest(/push[\s\S]*[-+:$]|\$[\s\S]*push/iu, line)) return false;
  const { commands, unread } = await commandsStartedByCall(request, sandbox, root);
  return (
    commands.some((command) => replacesByPush(command.split(/\s+/u))) ||
    // A part of the line was not read: then it counts by its look.
    (unread && regExpTest(/\bpush\s(?:[^\n]*\s)?(?:-[a-z\d-]*[fdm]|[+:])/iu, line))
  );
}
