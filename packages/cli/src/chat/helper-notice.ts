/** The one line about a helper program of Omega that is only in the open project, so that Omega goes on without it (own-programs.ts). */
import { isFolderTrusted, onlyInProject } from "../own-programs.js";
import { printableText } from "./directory-trust-inventory.js";

const said = new Set<string>();

/** The line for the programs that were found so since the last time; `undefined` when there is none. Each program is named once. */
export function takeHelperNotice(): string | undefined {
  // One that was looked for before the person's yes to the folder is there now.
  const isTrusted = isFolderTrusted();
  const fresh = [...onlyInProject].filter(
    ([name, { because }]) => !said.has(name) && !(isTrusted && because === "not trusted"),
  );
  const lines = (["not trusted", "relative", undefined] as const).flatMap((because) => {
    const found = fresh.filter(([, one]) => one.because === because);
    if (found.length === 0) return [];
    const names = found.map(([name]) => name).join(" and ");
    const places = found.map(([, { place }]) => printableText(place)).join(" and ");
    const [one, it] =
      found.length === 1 ? ["the only one is", names] : ["the only ones are", "them"];
    const how = because === "relative" ? ", and PATH names that folder without its full path" : "";
    const or = because === "not trusted" ? ", or trust this folder" : "";
    return `Omega works without ${names} here: ${one} in this project (${places})${how}. Install ${it} on this computer${or}.`;
  });
  for (const [name] of fresh) said.add(name);
  return lines.length === 0 ? undefined : lines.join(" ");
}
