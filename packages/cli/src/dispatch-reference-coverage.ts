/**
 * WHICH DISPATCHED COMMANDS THE COMPLETE REFERENCE DOES NOT DOCUMENT.
 *
 * `dispatch-inventory.ts` reads what the CLI will execute. This module reads the other side — the
 * text `omega help --all` printed — and answers one question per dispatched command: does the
 * reference document it? Kept apart from the inventory because the two can fail differently: a
 * reader that cannot see a dispatch shape is a hole in the inventory, and a matcher that cannot see
 * a documented line is a FALSE ALARM here, which in a guard is the worse of the two.
 *
 * Matching is per LINE, so a word cannot be satisfied by an unrelated family's line, and it is
 * alias-aware on both ends: the reference may document a family under any of the names main()
 * dispatches (`omega provider <list|…>` for the branch whose canonical name is `providers`), and a
 * branch is documented if ANY of its own names appears (`omega bench bridge-verify` covers the
 * `bridge-verification` alias).
 *
 * Bracketed alternations count. This CLI writes several commands on one line two ways — unbracketed
 * (`omega mcp list | get <name>`) and bracketed (`omega auth <login|status|logout>`) — and both are
 * the reference documenting each alternative. A single bracketed word is a PLACEHOLDER, not a
 * command (`omega memory get <id>` does not document a command called `id`), so only a bracketed run
 * with a pipe in it counts.
 */

import type { DispatchedCommand, DispatchReading } from "./dispatch-inventory.js";
import { canonicalInvocation } from "./dispatch-inventory.js";
import { commandWordsAfter } from "./usage-line-commands.js";

/** Every alias path of a command's ancestors: `[["workflow"],["communication-policy","…"]]` → `workflow communication-policy`, … */
function parentPaths(parents: readonly (readonly string[])[]): string[] {
  let paths: string[] = [""];
  for (const group of parents) {
    const next: string[] = [];
    for (const prefix of paths) {
      for (const name of group) next.push(prefix.length === 0 ? name : `${prefix} ${name}`);
    }
    paths = next;
  }
  return paths;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/** True when a line of the reference documents `omega <parentPath> <name>`. */
function lineDocuments(line: string, parentPath: string, name: string): boolean {
  const head = parentPath.length === 0 ? "omega " : `omega ${parentPath} `;
  if (parentPath.length === 0) {
    // A top-level family is the FIRST word after `omega`, never a word deeper in someone else's line.
    const first = commandWordsAfter(line, head)[0];
    return first === name;
  }
  if (!new RegExp(`(?:^|[\\s|<[])${escapeRegExp(name)}(?:[\\s|>\\],]|$)`, "u").test(line)) return false;
  return commandWordsAfter(line, head).includes(name);
}

/**
 * True when the rendered reference documents any name of this dispatched command.
 *
 * A DEFAULT branch — one the bare parent invocation runs, `if (!command || command === "list")` — is
 * documented by the parent's own line: `omega memory conflicts [--json]` is how a user reaches
 * `memory conflict list`, and demanding a second line for the explicit spelling would be a guard
 * inventing a requirement rather than checking one.
 */
export function referenceDocumentsDispatched(referenceLines: readonly string[], command: DispatchedCommand): boolean {
  for (const parentPath of parentPaths(command.parents)) {
    for (const name of command.names) {
      if (referenceLines.some((line) => lineDocuments(line, parentPath, name))) return true;
    }
    if (command.defaultsToParent && parentPath.length > 0) {
      const words = parentPath.split(" ");
      const parentOfParent = words.slice(0, -1).join(" ");
      const last = words[words.length - 1] ?? "";
      if (referenceLines.some((line) => lineDocuments(line, parentOfParent, last))) return true;
    }
  }
  return false;
}

/**
 * The dispatched commands `omega help --all` does not document, as canonical invocations.
 *
 * Commands withheld from the public CLI are exempt: their branch refuses with "… is not included in
 * the public CLI", so documenting them would advertise a capability this build does not ship.
 */
export function dispatchedCommandsMissingFrom(reading: DispatchReading, fullHelp: string): string[] {
  const lines = fullHelp.split("\n").map((line) => line.trim());
  const missing = new Set<string>();
  for (const command of reading.commands) {
    if (command.withheld) continue;
    if (referenceDocumentsDispatched(lines, command)) continue;
    const aliases = command.names.slice(1);
    missing.add(
      `${canonicalInvocation(command)}${aliases.length > 0 ? ` (also ${aliases.join(", ")})` : ""} [${command.source}]`
    );
  }
  return [...missing].sort();
}
