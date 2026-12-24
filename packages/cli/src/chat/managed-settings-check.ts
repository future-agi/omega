/**
 * What the managed settings hold that has no effect. The parser (managed-settings.ts) drops a key it does not know and a
 * value of the wrong kind, so a company's `"deny": "shell"` or `blockedServers` limited nothing, and nobody was told.
 * Nothing here stops a start: an update must not stop a whole company for a mistake only its administrator can repair.
 */
import { ownField } from "../own-fields.js";
import type { LoadedManagedSettings, ManagedSettingsSource } from "./managed-settings.js";
import {
  checkEntry,
  checkTools,
  isFields,
  isLostRule,
  isRemark,
  listFor,
  quotedValue,
  type Mistakes,
} from "./permission-profile-check.js";
import { printableLine } from "./terminal-text-sanitizer.js";

export interface ManagedSettingsFinding {
  readonly file: string;
  readonly text: string;
}

/** Keys with a second name, which the parser gives back under the first. */
const FIRST_NAMES: Readonly<Record<string, string>> = {
  allowedMethods: "allowedLoginMethods",
  allowedOrgs: "allowedOrgIds",
};

const notInForce = (text: string): string =>
  text.includes("NOT in force") ? text : `${text}, so it is NOT in force`;
const inForceTexts = (found: Mistakes): string[] =>
  [...found.lost, ...found.noEffect].map(notInForce);

type Fields = Record<string, unknown>;

/** A place that was left open. `false` is a setting: `"enabledd": false` leaves on what it was to turn off. */
const isLeftOpen = (value: unknown): boolean =>
  value === undefined || value === null || (typeof value === "string" && value.trim() === "");

/** The keys of `written` that the parser did not take over into `read`. */
function droppedKeys(written: Fields, read: object): string[] {
  return Object.keys(written).filter((key) => {
    const name = ownField(FIRST_NAMES, key) ?? key;
    return !isLeftOpen(ownField(written, key)) && !isRemark(key) && !Object.hasOwn(read, name);
  });
}

/** The items of the list `key` that the parser left out. The rest of the list is in force. */
function droppedItems(written: Fields, read: object, key: string): readonly unknown[] {
  const items = ownField(written, key);
  const kept = ownField(read as Fields, ownField(FIRST_NAMES, key) ?? key);
  if (!Array.isArray(items) || !Array.isArray(kept)) return [];
  const known: readonly unknown[] = kept;
  return items.filter(
    (item: unknown) =>
      !isLeftOpen(item) && !known.includes(typeof item === "string" ? item.trim() : item),
  );
}

/** What is said of items that were left out. The text of a server may hold a key, so it is not quoted. */
function droppedItemsText(name: string, items: readonly unknown[]): string {
  if (name === "mcp.servers")
    return "mcp.servers has items that are not objects, so they are NOT in force";
  const more = items.length > 3 ? ` and ${items.length - 3} more` : "";
  return `${name} has items that are not read (${items.slice(0, 3).map(quotedValue).join(", ")}${more}), so they are NOT in force`;
}

function unreadKeys({ written, settings }: ManagedSettingsSource): string[] {
  const texts: string[] = [];
  const tools = ownField(written, "tools");
  if (isFields(tools)) {
    const found: Mistakes = { lost: [], noEffect: [] };
    checkTools(tools, found);
    texts.push(...inForceTexts(found));
  }
  for (const key of droppedKeys(written, settings)) {
    const value = ownField(written, key);
    // Tools and profiles have their own part here, and a telemetry value of the wrong kind counts as off.
    if (
      (isFields(value) && (key === "tools" || key === "permissionProfiles")) ||
      key === "telemetry"
    )
      continue;
    texts.push(
      notInForce(
        isLostRule(key, value, "profile")
          ? `"${key}" is not read there (write it as ${listFor(key, value)} inside tools)`
          : `"${key}" is not a key Omega reads, or has a value it does not know`,
      ),
    );
  }
  for (const block of ["telemetry", "mcp", "auth", "models", "modes", "sandbox"] as const) {
    const value = ownField(written, block);
    if (!isFields(value)) continue;
    const read = ownField(settings, block) ?? {};
    for (const key of Object.keys(value)) {
      const items = droppedItems(value, read, key);
      if (items.length > 0) texts.push(droppedItemsText(`${block}.${key}`, items));
    }
    for (const key of droppedKeys(value, read)) {
      // The parser has its own words for this one.
      if (block === "sandbox" && key === "network") continue;
      texts.push(
        notInForce(`${block}.${key} is not a key Omega reads, or has a value it does not know`),
      );
    }
  }
  const profiles = ownField(written, "permissionProfiles");
  if (!isFields(profiles)) return texts;
  for (const name of Object.keys(profiles)) {
    const entry = ownField(profiles, name);
    const found = isFields(entry)
      ? checkEntry(entry, "set sandbox.confineShell in the managed settings")
      : { lost: ["it is not an object"], noEffect: [] };
    for (const text of inForceTexts(found))
      if (!text.startsWith("sandboxNetwork is not"))
        texts.push(`permission profile "${name}": ${text}`);
  }
  return texts;
}

/** One printable line for each part of the managed settings without an effect, with the file it is in. */
export function managedSettingsFindings(
  managed: LoadedManagedSettings,
): readonly ManagedSettingsFinding[] {
  return (managed.sources ?? []).flatMap((source) =>
    [...source.errors, ...unreadKeys(source)].map((text) => ({
      file: printableLine(source.file),
      text: printableLine(text),
    })),
  );
}
