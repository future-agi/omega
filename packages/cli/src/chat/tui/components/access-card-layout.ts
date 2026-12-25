import { wrapApprovalPaint } from "./approval-card-text.js";

/** What is said in the place of the keys when not even the marked choice has room. */
export const TOO_SMALL_TO_CHOOSE = "window too small to choose · make it larger, or esc";

/** The rows below the card: the status line, and the one that Ink needs. */
const BELOW = 2;

export interface AccessCardInput {
  /** The choices as the card draws them. */
  readonly texts: readonly string[];
  /** The marked one without the words on the kept message, for a card that has no room for them. */
  readonly short: string;
  /** The marked one. */
  readonly at: number;
  readonly title: string;
  /** The keys, or what the card has to say. */
  readonly footer: string;
  /** The footer says something that must be seen. */
  readonly says: boolean;
  readonly columns: number;
  /** Rows of the window; undefined where nobody knows them. */
  readonly rows: number | undefined;
  /** What the person was typing has a row under the card. */
  readonly draft: boolean;
}

/** What has a row on the card. */
export interface AccessCardPlan {
  /** Every choice stands whole. Else only the marked one does, and each other one is cut to one row. */
  readonly whole: boolean;
  readonly title: boolean;
  readonly footer: boolean;
  /** The choices that have a row, by their place in the list. */
  readonly shown: readonly number[];
  readonly hidden: number;
  /** The marked choice as it is drawn. */
  readonly marked: string;
  /** Not even that one fits: these are its first rows, and it cannot be taken. */
  readonly cut: boolean;
}

/**
 * The card of a window with few rows, as inside an editor. First the choices that are not marked give way to one row each,
 * then the title, the keys and the words on the kept message, and at last the choices farthest from the marked one. The
 * marked one always stands whole, because its end says who pays.
 */
export function planAccessCard(input: AccessCardInput): AccessCardPlan {
  const { texts, short, at, title, footer, says, columns, rows, draft } = input;
  const width = Math.max(1, columns - 2);
  const height = (text: string): number => wrapApprovalPaint(text, width).length;
  const everything = texts.map((_, index) => index);
  const room =
    rows === undefined ? Number.POSITIVE_INFINITY : Math.max(1, rows - BELOW - (draft ? 1 : 0));
  const needed = [title, ...texts, footer].reduce((sum, text) => sum + height(text), 0);
  const long = texts[at] ?? "";
  if (needed <= room)
    return {
      whole: true,
      title: true,
      footer: true,
      shown: everything,
      hidden: 0,
      marked: long,
      cut: false,
    };
  const others = texts.length - 1;
  const freeWith = (text: string): number => room - height(text) - (says ? 1 : 0);
  const marked = freeWith(long) >= others ? long : short;
  const free = freeWith(marked);
  if (free < 0)
    return {
      whole: false,
      title: false,
      footer: room > 1,
      shown: [at],
      hidden: others,
      marked: wrapApprovalPaint(marked, width)
        .slice(0, Math.max(1, room - 1))
        .join("\n"),
      cut: true,
    };
  if (others <= free) {
    const left = free - others;
    const keys = !says && left > 0;
    return {
      whole: false,
      title: left - (keys ? 1 : 0) > 0,
      footer: says || keys,
      shown: everything,
      hidden: 0,
      marked,
      cut: false,
    };
  }
  const near = everything
    .filter((index) => index !== at)
    .sort((left, right) => Math.abs(left - at) - Math.abs(right - at))
    .slice(0, Math.max(0, free - 1)); // one row counts the others
  return {
    whole: false,
    title: false,
    footer: says,
    shown: [...near, at].sort((left, right) => left - right),
    hidden: free > 0 ? others - near.length : 0,
    marked,
    cut: false,
  };
}
