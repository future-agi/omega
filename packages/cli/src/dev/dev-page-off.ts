// `omega dev --disable-routes ui`, a server without a page: one concern, whether this start is one and what stands in place of its link.

import { STUDIO_KEY_FILE, type StudioKeyOrigin } from "./dev-key.js";

/** Whether this start leaves the page off (`--disable-routes ui`). */
export function pageIsOff(args: object): boolean {
  const groups = Object.hasOwn(args, "disabledRouteGroups")
    ? (args as { readonly disabledRouteGroups?: readonly string[] }).disabledRouteGroups
    : undefined;
  return groups?.includes("ui") === true;
}

/** Where the API is, in place of the page's address, when the page is switched off. */
export function pageOffLine(url: string): string {
  return `The API is at ${url}/studio/v1  (the Studio page is switched off: --disable-routes ui)`;
}

/** Where the API's key is and how a program sends it. No key value is in these lines. */
export function pageOffKeyLines(key: {
  readonly fromVariable?: boolean | undefined;
  readonly file?: string | undefined;
  /** True when others may read that file (dev-key.ts `shared`). */
  readonly shared?: boolean | undefined;
  readonly note?: string | undefined;
}): string[] {
  const sent = "send it as Authorization: Bearer <key>";
  const where =
    key.fromVariable === true
      ? `Key: the value of OMEGA_STUDIO_TOKEN (${sent})`
      : key.file === undefined
        ? undefined
        : `Key: ${key.file} (${key.shared === true ? "" : "only you can read it; "}${sent})`;
  return [where, key.note].filter((line) => line !== undefined);
}

/** What the listing a script reads says in place of the link. */
export function printPageOff(
  url: string,
  place: {
    readonly key?: StudioKeyOrigin;
    readonly keyShared?: boolean | undefined;
    readonly keyNote?: string | undefined;
  },
  print: (line: string) => void,
): void {
  print(pageOffLine(url));
  const fromVariable = place.key === "environment";
  const file =
    place.key === undefined || fromVariable ? undefined : STUDIO_KEY_FILE.split("\\").join("/");
  for (const line of pageOffKeyLines({
    fromVariable,
    file,
    shared: place.keyShared,
    note: place.keyNote,
  }))
    print(`  ${line}`);
}
