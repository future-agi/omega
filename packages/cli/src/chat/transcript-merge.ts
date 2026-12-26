/**
 * Saving one session from several windows. Each window holds its own copy of the conversation, so a save applies what
 * this window changed since its last save to the rows on disk now: rows another window added stay, and a turn's question
 * and answer stay together.
 */

/** What one window knows of a saved transcript. Rows are compared as their JSON text. */
export interface TranscriptSync {
  /** This window's rows at its last save or load. */
  readonly mine: readonly string[];
  /** For each of `mine`, its index in `disk`; undefined once another window removed it. */
  readonly at: readonly (number | undefined)[];
  /** The rows on disk at that moment, as they read back. */
  readonly disk: readonly string[];
  /** This window wrote the last of `mine` itself. When that is a question, the answer to it comes from here. */
  readonly asked?: boolean;
}

export interface TranscriptMerge {
  /** The rows to write: an index into the disk rows given, or into this window's rows. */
  readonly rows: readonly ({ readonly disk: number } | { readonly mine: number })[];
  /** Index in `rows` for each of this window's rows. */
  readonly at: readonly (number | undefined)[];
  /** See {@link TranscriptSync.asked}. */
  readonly asked: boolean;
  /** Rows on disk that this window did not know before. */
  readonly foreign: readonly number[];
  /** Another window removed or rewrote rows this window still shows. */
  readonly rewrittenElsewhere: boolean;
}

export function mergeTranscript(
  sync: TranscriptSync,
  disk: readonly string[],
  mine: readonly string[],
  isUser: (diskIndex: number) => boolean,
  opensTurn: (ownIndex: number) => boolean,
): TranscriptMerge {
  const moved = leftmost(sync.disk, disk) ?? alignRows(sync.disk, disk);
  const placeOf = (old: number): number | undefined => {
    const index = sync.at[old];
    return index === undefined ? undefined : moved[index];
  };
  // Which of this window's rows it already had, wherever a summary or a rewind changed the rest.
  const was = new Array<number | undefined>(mine.length).fill(undefined);
  const removed = new Set<number>();
  alignRows(sync.mine, mine).forEach((own, old) => {
    const place = placeOf(old);
    if (own !== undefined) was[own] = old;
    else if (place !== undefined) removed.add(place);
  });
  const kept = was.map((old) => (old === undefined ? undefined : placeOf(old)));

  const added = new Map<number, number[]>();
  const add = (at: number, from: number, to: number): void => {
    const rows = added.get(at) ?? [];
    for (let own = from; own < to; own += 1) rows.push(own);
    added.set(at, rows);
  };
  for (let from = 0, old = 0; from < mine.length; ) {
    if (was[from] !== undefined) {
      old = was[from]! + 1;
      from += 1;
      continue;
    }
    let to = from + 1;
    while (to < mine.length && was[to] === undefined) to += 1;
    const atEnd = to === mine.length;
    // New rows take the place of the rows this window dropped there.
    let place: number | undefined;
    for (
      const end = atEnd ? sync.mine.length : was[to]!;
      old < end && place === undefined;
      old += 1
    )
      place = placeOf(old);
    if (!atEnd) {
      add(place ?? kept.slice(to).find((index) => index !== undefined) ?? disk.length, from, to);
    } else {
      // Rows after a new question belong to it, and a new turn goes at the end.
      let turn = from + 1;
      while (turn < to && !opensTurn(turn)) turn += 1;
      add(place ?? placeAfterQuestion(from), from, turn);
      add(disk.length, turn, to);
    }
    from = to;
  }

  /** Where rows go that follow this window's last known row. */
  function placeAfterQuestion(from: number): number {
    const last = from > 0 ? kept[from - 1] : undefined;
    if (last === undefined || !isUser(last) || opensTurn(from)) return disk.length;
    // Another window's question can be answered by now; what this window adds then is no part of that turn.
    const answered = last + 1 < disk.length && !isUser(last + 1);
    return answered && sync.asked !== true ? disk.length : last + 1;
  }

  const rows: ({ readonly disk: number } | { readonly mine: number })[] = [];
  const newIndex: number[] = [];
  const mergedAt = new Array<number | undefined>(mine.length).fill(undefined);
  for (let index = 0; index <= disk.length; index += 1) {
    for (const own of added.get(index) ?? []) {
      mergedAt[own] = rows.length;
      rows.push({ mine: own });
    }
    if (index < disk.length && !removed.has(index)) {
      newIndex[index] = rows.length;
      rows.push({ disk: index });
    }
  }
  kept.forEach((index, own) => {
    if (index !== undefined) mergedAt[own] = newIndex[index];
  });
  const known = new Set(moved.filter((index) => index !== undefined));
  const lastWas = was.at(-1);
  return {
    rows,
    at: mergedAt,
    asked:
      mine.length > 0 &&
      (lastWas === undefined || (lastWas === sync.mine.length - 1 && sync.asked === true)),
    foreign: disk.flatMap((_, index) => (known.has(index) ? [] : [index])),
    rewrittenElsewhere: moved.includes(undefined),
  };
}

/**
 * The rows on disk with the ones of `known` that are gone put back, each after the row it followed and never between a
 * question and its answer. For a transcript that an older version wrote over: it knows only its own window's rows, and
 * of a row only its message (`sameMessage` is the same for both forms), so the form with more fields stays. A
 * transcript that was emptied (`/delete`) gets nothing back, also when an old question was asked in it again.
 */
export function withRowsWrittenOver(
  known: readonly string[],
  disk: readonly string[],
  row: {
    readonly isUser: (row: string) => boolean;
    /** Whether the older version emptied the transcript after the known rows were there. */
    readonly emptied: boolean;
    readonly sameMessage: (row: string) => string;
  },
): string[] {
  if (row.emptied) return [...disk];
  const knownKeys = known.map(row.sameMessage);
  const diskKeys = disk.map(row.sameMessage);
  const moved = leftmost(knownKeys, diskKeys) ?? alignRows(knownKeys, diskKeys);
  const result = [...disk];
  // Rows the alignment left out although they are there: past its size limit, or in another order.
  const there = new Map<string, number[]>();
  const placed = new Set(moved);
  diskKeys.forEach((key, index) => {
    if (!placed.has(index)) there.set(key, [...(there.get(key) ?? []), index]);
  });
  const back = new Map<number, string[]>();
  let after = 0;
  let at: number | undefined;
  known.forEach((text, index) => {
    const place = moved[index] ?? there.get(knownKeys[index]!)?.shift();
    if (place !== undefined) {
      if (fields(text) > fields(disk[place]!)) result[place] = text;
      if (moved[index] === undefined) return;
      after = place + 1;
      at = undefined;
      return;
    }
    if (at === undefined) {
      at = after;
      if (row.isUser(text)) while (at < disk.length && !row.isUser(disk[at]!)) at += 1;
    }
    back.set(at, [...(back.get(at) ?? []), text]);
  });
  const rows: string[] = [];
  for (let index = 0; index <= disk.length; index += 1) {
    rows.push(...(back.get(index) ?? []));
    if (index < disk.length) rows.push(result[index]!);
  }
  return rows;
}

const fields = (row: string): number => Object.keys(JSON.parse(row) as object).length;

/**
 * Where the rows of `old` are in `next` when none is gone, each at the first place it can have: other windows add at the
 * end, so of two rows with the same text the first is the one known before. Undefined when a row is gone.
 */
function leftmost(old: readonly string[], next: readonly string[]): number[] | undefined {
  const out: number[] = [];
  for (let index = 0; index < next.length && out.length < old.length; index += 1)
    if (next[index] === old[out.length]) out.push(index);
  return out.length === old.length ? out : undefined;
}

/** Largest table the row alignment fills; past it the rows between the common start and end count as rewritten. */
const MAX_ALIGN_CELLS = 4_000_000;

/** For each old row, where it is in `next` (longest common subsequence), or undefined when it is gone. */
function alignRows(old: readonly string[], next: readonly string[]): (number | undefined)[] {
  const out = new Array<number | undefined>(old.length).fill(undefined);
  let start = 0;
  while (start < old.length && start < next.length && old[start] === next[start]) {
    out[start] = start;
    start += 1;
  }
  let oldEnd = old.length;
  let nextEnd = next.length;
  while (oldEnd > start && nextEnd > start && old[oldEnd - 1] === next[nextEnd - 1]) {
    oldEnd -= 1;
    nextEnd -= 1;
    out[oldEnd] = nextEnd;
  }
  const height = oldEnd - start;
  const width = nextEnd - start;
  if (height === 0 || width === 0 || height * width > MAX_ALIGN_CELLS) return out;
  const stride = width + 1;
  const length = new Uint32Array((height + 1) * stride);
  for (let row = height - 1; row >= 0; row -= 1) {
    for (let column = width - 1; column >= 0; column -= 1) {
      length[row * stride + column] =
        old[start + row] === next[start + column]
          ? length[(row + 1) * stride + column + 1]! + 1
          : Math.max(length[(row + 1) * stride + column]!, length[row * stride + column + 1]!);
    }
  }
  for (let row = 0, column = 0; row < height && column < width; ) {
    if (old[start + row] === next[start + column]) {
      out[start + row] = start + column;
      row += 1;
      column += 1;
    } else if (length[(row + 1) * stride + column]! >= length[row * stride + column + 1]!) row += 1;
    else column += 1;
  }
  return out;
}
