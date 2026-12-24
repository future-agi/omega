/** The ids of a planner's rows. A module of its own, for the task planner and the named team's plan both read it. */

/** Any value as a text to compare: an object as its JSON, for String() makes all objects alike and throws on one without a prototype. */
export function textOfAny(value: unknown): string {
  if (typeof value !== "object" || value === null) return String(value);
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
}

/**
 * A plan's rows, each with an id that no other row has: the second "subtask-1" becomes "subtask-1-2". `writtenIds` holds
 * the new ids with the one the planner wrote.
 *
 * A row that waits for an id with several parts waits for each of them that stands before it, else for the first. In a
 * plan where a part waits for a later one it waits for the first only, as more could close a circle.
 */
export function rowsWithOwnIds(rows: readonly unknown[]): {
  readonly rows: readonly unknown[];
  readonly writtenIds: ReadonlyMap<string, string>;
} {
  const idOf = (row: unknown): string => {
    const id =
      typeof row === "object" && row !== null ? (row as { readonly id?: unknown }).id : undefined;
    return typeof id === "string" ? id : "";
  };
  const writtenIds = new Map<string, string>();
  const placesOf = new Map<string, number[]>();
  for (const [place, row] of rows.entries()) {
    const id = idOf(row);
    if (id === "") continue;
    const places = placesOf.get(id);
    if (places === undefined) placesOf.set(id, [place]);
    else places.push(place);
  }
  if ([...placesOf.values()].every((places) => places.length === 1)) return { rows, writtenIds };
  const taken = new Set(placesOf.keys());
  const ownIds = rows.map(idOf);
  for (const [id, places] of placesOf) {
    let count = 1;
    for (const place of places.slice(1)) {
      do count += 1;
      while (taken.has(`${id}-${count}`));
      ownIds[place] = `${id}-${count}`;
      taken.add(ownIds[place]);
      writtenIds.set(ownIds[place], id);
    }
  }
  const waitsFor = (row: unknown): unknown[] => {
    const dependsOn =
      typeof row === "object" && row !== null
        ? (row as { readonly dependsOn?: unknown }).dependsOn
        : undefined;
    return Array.isArray(dependsOn) ? dependsOn : [];
  };
  const inOrder = rows.every((row, place) =>
    waitsFor(row).every((id) => (placesOf.get(textOfAny(id))?.[0] ?? -1) < place),
  );
  return {
    writtenIds,
    rows: rows.map((row, place) => {
      if (ownIds[place] === "") return row;
      const dependsOn = waitsFor(row).flatMap((id) => {
        const places = typeof id === "string" ? (placesOf.get(id) ?? []) : [];
        return places.length < 2 || !inOrder
          ? [id]
          : places.filter((other) => other < place).map((other) => ownIds[other]);
      });
      return {
        ...(row as object),
        id: ownIds[place],
        ...(dependsOn.length > 0 ? { dependsOn } : {}),
      };
    }),
  };
}
