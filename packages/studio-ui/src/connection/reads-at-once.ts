// How many reads of one list a screen sends at once (the run titles, the reviewed runs), and the tiny helper that holds them to it.

export const READS_AT_ONCE = 4;

/** `work` on each item, at most `limit` at once; the results in the items' order. */
export async function mapAtMost<T, R>(items: readonly T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) { const index = next++; results[index] = await work(items[index]!); }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}
