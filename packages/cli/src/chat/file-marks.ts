import { stat } from "node:fs/promises";

/**
 * Another text for every change of a file, and for every name that comes into a folder or leaves it. Asked where nothing
 * waits for the answer: a drive in the network takes a while, and one that hangs gives none.
 */
export async function markOf(place: string): Promise<string> {
  try {
    const { dev, ino, size, mtimeNs, ctimeNs } = await stat(place, { bigint: true });
    return [dev, ino, size, mtimeNs, ctimeNs].join(" ");
  } catch (error) {
    return `none: ${String((error as NodeJS.ErrnoException).code)}`;
  }
}

export const sameTexts = (one: readonly string[], other: readonly string[]): boolean =>
  one.length === other.length && one.every((text, at) => text === other[at]);
