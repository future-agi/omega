// Which hidden value a "[redacted]" stands for that a person sends back: one concern, pure. Studio sends that word in place of a
// secret; a value that is changed around it comes back with the word in it. This says for each one where the shown value had it, and
// refuses it where that is not clear: a guess would put one service's key into another's entry. The page (before the press) and the
// server (which has the values) decide it with this same file: packages/studio/src/fork/hidden-parts.ts and
// packages/studio-ui/src/run-options/hidden-parts.ts are kept word for word the same by hidden-parts.test.ts.

export const HIDDEN = "[redacted]";

export type HiddenPath = readonly (string | number)[];

export interface HiddenParts {
  /** The parts of what was sent that stay as they are: where each stands now, and where the shown value has it. */
  readonly kept: readonly { readonly at: HiddenPath; readonly from: HiddenPath }[];
  /** The parts that nobody can say it for: `unclear` in a list that was changed, `name` as the name of a key, `typed` else. */
  readonly lost: readonly { readonly at: HiddenPath; readonly why: "unclear" | "name" | "typed" }[];
}

/**
 * The hidden parts of `sent`, beside the value as it was `shown`. An object's parts stand by their keys. An entry of a list is the shown
 * one that it reads exactly like, while every shown entry with a hidden part comes back so, each once; after any other change nobody can
 * say it for any of them.
 */
export function hiddenParts(sent: unknown, shown: unknown): HiddenParts {
  const kept: { at: HiddenPath; from: HiddenPath }[] = [];
  const lost: { at: HiddenPath; why: "unclear" | "name" | "typed" }[] = [];
  const walk = (
    item: unknown,
    at: HiddenPath,
    before: { readonly value: unknown; readonly from: HiddenPath } | undefined,
    why: "unclear" | "typed",
  ): void => {
    if (!holdsHidden(item)) return;
    if (before !== undefined && look(item) === look(before.value)) {
      kept.push({ at, from: before.from });
    } else if (Array.isArray(item)) {
      const list = Array.isArray(before?.value) ? before.value : undefined;
      const places = list === undefined ? undefined : placesIn(item, list);
      item.forEach((entry, index) => {
        const place = places?.[index];
        walk(
          entry,
          [...at, index],
          place === undefined ? undefined : { value: list![place], from: [...before!.from, place] },
          list === undefined ? why : "unclear",
        );
      });
    } else if (isObject(item)) {
      const held = isObject(before?.value) ? before.value : {};
      for (const [key, part] of Object.entries(item)) {
        if (key.includes(HIDDEN)) lost.push({ at: [...at, key], why: "name" });
        else if (Object.hasOwn(held, key) && !isAnother(part, key, held))
          walk(part, [...at, key], { value: held[key], from: [...before!.from, key] }, "typed");
        else walk(part, [...at, key], undefined, Object.hasOwn(held, key) ? "unclear" : why);
      }
    } else lost.push({ at, why });
  };
  walk(sent, [], shown === undefined ? undefined : { value: shown, from: [] }, "typed");
  return { kept, lost };
}

/** What to say of a part that nobody can say it for, `name` being what the whole value goes by. */
export function hiddenProblem(name: string, { at, why }: HiddenParts["lost"][number]): string {
  if (why === "name")
    return `${[name, ...at.slice(0, -1)].join(".")} has a name that holds ${HIDDEN}, which stands for a hidden value. Type the name to use, or take it out.`;
  const place = [name, ...at].join(".");
  return why === "unclear"
    ? `${place} holds ${HIDDEN}, and it is not clear which value it stands for. Type the value to use.`
    : `${place} holds ${HIDDEN}, which stands for a hidden value. Type the value to use, or take it out.`;
}

/** Whether a text or the name of a key in `value` holds the word. */
export function holdsHidden(value: unknown): boolean {
  if (typeof value === "string") return value.includes(HIDDEN);
  if (Array.isArray(value)) return value.some(holdsHidden);
  return (
    isObject(value) &&
    Object.entries(value).some(([key, item]) => key.includes(HIDDEN) || holdsHidden(item))
  );
}

/** Each hidden text of `value`, by its place. */
export function hiddenPlaces(value: unknown, at: string): string[] {
  if (typeof value === "string") return value.includes(HIDDEN) ? [at] : [];
  if (Array.isArray(value))
    return value.flatMap((item, index) => hiddenPlaces(item, `${at}.${index}`));
  return isObject(value)
    ? Object.entries(value).flatMap(([key, item]) => hiddenPlaces(item, `${at}.${key}`))
    : [];
}

/**
 * For each entry of `sent`, which entry of `shown` it is, or undefined where that is not clear. Every shown entry with a hidden part has
 * to be there once and as it was: when one is changed, missing or there twice, an entry that reads like another one can be the changed
 * one, and would get that one's secret.
 */
function placesIn(sent: readonly unknown[], shown: readonly unknown[]): (number | undefined)[] {
  const now = sent.map(look);
  const times = new Map<string, number>();
  for (const entry of now) times.set(entry, (times.get(entry) ?? 0) + 1);
  const places = new Map<string, number | undefined>();
  shown.forEach((entry, index) => {
    const read = look(entry);
    places.set(read, places.has(read) ? undefined : index);
  });
  const isClear = shown.every((entry) => !holdsHidden(entry) || times.get(look(entry)) === 1);
  return now.map((entry) => (isClear ? places.get(entry) : undefined));
}

/** Whether `part`, which is not what `key` held, reads like what another key of the same object held: the two may have changed places. */
function isAnother(part: unknown, key: string, held: Readonly<Record<string, unknown>>): boolean {
  if (typeof part !== "object" || look(part) === look(held[key])) return false;
  return Object.entries(held).some(
    ([other, value]) => other !== key && typeof value === "object" && look(part) === look(value),
  );
}

/** A value as one text, the same for the same value whatever the order of its keys. */
function look(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(look).join()}]`;
  if (!isObject(value)) return JSON.stringify(value) ?? "";
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${look(value[key])}`)
    .join()}}`;
}

const isObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
