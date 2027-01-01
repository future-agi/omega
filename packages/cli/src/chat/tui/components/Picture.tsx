/**
 * A picture on the screen: its title and its file in one row, and below it the picture itself where the terminal draws pictures (pictures-here.ts).
 * Everywhere else, and for everything that cannot be shown, it is one honest row of words — clickable via OSC-8 with dimensions and file size.
 *
 * Its rows are free by the size that stands in the first bytes of the file, before anything else of it is read, so the text around it does not
 * move when it comes. Those bytes are asked for outside the drawing, because a disk can take its time: who knows the name early asks early.
 */
import { existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Box, Text } from "ink";
import { createContext, useContext, useEffect, useReducer, useRef } from "react";
import { isPastedPicture } from "../../pasted-picture.js";
import { cellWidth, cutToCells } from "../../cell-width.js";
import { fileOfAddress, fileOfOwnAddress, isGone, type FindFile } from "../answer-files.js";
import { bidiLtrText, bidiVisualText } from "../bidi.js";
import { osc8Link } from "../markdown-format.js";
import { withoutMark } from "../page.js";
import { pictureMeta, pictureRow, pictureWords } from "../picture-row.js";
import {
  type Cells,
  cellsOf,
  colourOf,
  type PicturePlace,
  type Pictures,
  placeRow,
  roomForPicture,
} from "../pictures-here.js";
import { type NotShown, type PictureHead, pictureHead } from "../small-picture.js";
import { rolesOf } from "../theme.js";
import type { WithTheme } from "../types.js";
import { ANSWER_TONES } from "./surface/AnswerParts.js";
import { type Fill } from "./surface/place.js";
import { toneColour } from "./surface/Words.js";

/** What the first bytes of a file say, or why it is not shown. Nothing while nobody knows: then it is one row of words. */
export type PictureLook = PictureHead | NotShown | undefined;

export interface LookAtPicture {
  (file: string): PictureLook;
  /**
   * A turn is over: names that were not there are looked for once more, because Omega can have made them since, and so are those whose disk did not
   * answer.
   */
  again(): void;
}

/** Chat-wide picture lookup and graphics state provided by App.tsx. */
export interface ChatPicturesValue {
  readonly pictures: Pictures | undefined;
  readonly looks: LookAtPicture;
  readonly window: Cells;
  readonly revision?: number;
}

export const ChatPictures = createContext<ChatPicturesValue | undefined>(undefined);
export const useChatPictures = (): ChatPicturesValue | undefined => useContext(ChatPictures);

/** So often a file that is written again and again is looked at anew. */
const MOST_LOOKS = 4;

/**
 * Looks at the pictures of one answer. What counts and what draws its rows ask the same one, so both have the same number. It answers at once and
 * never waits for a disk: `changed` says when to ask it again. An answer keeps the picture that it showed for as long as the terminal has it, also
 * when the file is written again; after that the file is looked at as it is now, with its new size.
 */
export function pictureLooks(
  pictures: Pictures | undefined,
  changed: () => void,
  headOf: (file: string) => Promise<PictureHead | NotShown> = pictureHead,
): LookAtPicture {
  const known = new Map<string, { look: PictureLook; count: number }>();
  let isOver = false;
  /** `meanwhile`: what the look says until the answer is there. */
  const ask = (file: string, count: number, meanwhile?: NotShown): void => {
    known.set(file, { look: meanwhile, count });
    void headOf(file).then((look) => {
      known.set(file, { look, count });
      if (look !== meanwhile) changed();
    });
  };
  const lookAt = (file: string): PictureLook => {
    const seen = known.get(file);
    if (seen === undefined) ask(file, 1);
    if (seen === undefined || seen.look === undefined || typeof seen.look === "string")
      return seen?.look;
    const why = pictures?.whyNot(file, seen.look.stamp);
    if (why === undefined) return seen.look;
    if (why === "changed" && seen.count < MOST_LOOKS) ask(file, seen.count + 1);
    else seen.look = why; // for this answer it stays so: its text does not move once more
    return known.get(file)!.look;
  };
  return Object.assign(lookAt, {
    again: () => {
      // The first time nobody has said yet that one is missing. Later that sentence stands there, and it does not flicker.
      for (const [file, { look, count }] of [...known])
        if (look === "slow" || look === "gone")
          ask(file, count, look === "slow" || isOver ? look : undefined);
      isOver = true;
    },
  });
}

/** The cells of a picture in an answer; nothing where only its row stands. */
export const cellsOfPicture = (
  head: PictureLook,
  room: Cells | undefined,
  pictures: Pictures | undefined,
): Cells | undefined =>
  pictures === undefined || room === undefined || head === undefined || typeof head === "string"
    ? undefined
    : cellsOf(head, room, pictures.here.cell);

/** The rows that `<Picture>` takes. */
export const rowsOfPicture = (...picture: Parameters<typeof cellsOfPicture>): number =>
  1 + (cellsOfPicture(...picture)?.rows ?? 0);

export interface PictureProps extends WithTheme {
  /** What it shows and the file, as the answer names them. Both are words of the model. */
  readonly title: string;
  readonly name: string;
  /** The file itself, when somebody has looked it up and Omega may read it. */
  readonly file?: string | undefined;
  /** Clickable OSC-8 hyperlink address (validated by answer-files.ts). */
  readonly href?: string | undefined;
  readonly head: PictureLook;
  /** The turn of this answer is over. Before that a file that is not there can still be made, so nobody says that it is missing. */
  readonly isOver?: boolean | undefined;
  /** The columns for its words. */
  readonly columns: number;
  /** The most cells for it, from `roomForPicture`. */
  readonly room?: Cells | undefined;
  /** Optional tighter row ceiling (e.g. 6 rows for user-attached or tool-produced thumbnails). */
  readonly maxRows?: number | undefined;
  /** Include dimensions & file size (`1280×800 · 47 kB`) on the non-graphics fallback row. */
  readonly showMeta?: boolean | undefined;
  /** Missing where this terminal draws none. */
  readonly pictures?: Pictures | undefined;
  /** It could not be shown after all, and is one row now: what counts the rows of the answer has to count again. */
  readonly onNot?: (() => void) | undefined;
}

export function Picture(props: PictureProps) {
  const { theme, title, name, file, href, head, columns, room, maxRows, showMeta, pictures, onNot } = props;
  const [, again] = useReducer((count: number) => count + 1, 0);
  const isRead = head !== undefined && typeof head !== "string" && file !== undefined;
  const isShown = isRead && pictures?.whyNot(file, head.stamp) === undefined;
  const boundedRoom =
    room === undefined || maxRows === undefined
      ? room
      : { columns: room.columns, rows: Math.min(room.rows, maxRows) };
  const cells = isShown ? cellsOfPicture(head, boundedRoom, pictures) : undefined;
  if (cells === undefined || !isRead) {
    const isGoneFile = head === "gone" && file !== undefined && props.isOver === true;
    const meta = showMeta === true && isRead && !isGoneFile ? pictureMeta(head) : undefined;
    const row = bidiLtrText(withoutMark(pictureRow(title, name, columns, isGoneFile ? "gone" : undefined, meta)));
    if (href !== undefined && !isGoneFile) {
      return (
        <Text
          color={toneColour(theme, ANSWER_TONES.opens, undefined)}
          underline={!rolesOf(theme).hasColour}
          wrap="truncate-end"
        >
          {osc8Link(row, href)}
        </Text>
      );
    }
    return (
      <Text color={isGoneFile ? theme.muted : theme.accentBright} wrap="truncate-end">
        {row}
      </Text>
    );
  }
  const where = pictureWords(name).trim();
  const words = pictureWords(title).replace(/\s+/gu, " ").trim();
  const left = cutToCells(words, Math.max(0, columns - cellWidth(where) - 2));
  const whereText = bidiLtrText(withoutMark(where));
  return (
    <Box flexDirection="column" flexShrink={0} width={columns}>
      <Box justifyContent="space-between">
        <Text color={theme.text} wrap="truncate-end">
          {bidiVisualText(withoutMark(left))}
        </Text>
        <Text
          color={theme.accent}
          underline={href !== undefined && !rolesOf(theme).hasColour}
          wrap="truncate-middle"
        >
          {href !== undefined ? osc8Link(whereText, href) : whereText}
        </Text>
      </Box>
      <PictureCells
        file={file}
        head={head}
        cells={cells}
        pictures={pictures!}
        onNot={() => (again(), onNot?.())}
      />
    </Box>
  );
}

/** The picture itself: empty rows until the terminal has it, then Kitty place signs or iTerm2 OSC 1337. */
export function PictureCells({
  file,
  head,
  cells,
  pictures,
  onNot,
}: {
  readonly file: string;
  readonly head: PictureHead;
  readonly cells: Cells;
  readonly pictures: Pictures;
  readonly onNot?: () => void;
}) {
  const [, again] = useReducer((count: number) => count + 1, 0);
  const place = useRef<PicturePlace | undefined>(undefined);
  const { columns, rows } = cells;
  const latest = useRef({ cells, onNot });
  latest.current = { cells, onNot };
  useEffect(() => {
    const shown = pictures.show(file, head, latest.current.cells, () => {
      if (shown.state().kind === "not") latest.current.onNot?.();
      else again();
    });
    place.current = shown;
    again();
    return () => {
      place.current = undefined;
      shown.leave();
    };
  }, [pictures, file, head]);
  useEffect(() => place.current?.resize({ columns, rows }), [columns, rows]);
  const state = place.current?.state();
  const id = state?.kind === "there" ? state.id : undefined;
  const renderedRows = state?.kind === "there" ? state.rows : undefined;
  return (
    <Box flexDirection="column" flexShrink={0} height={rows}>
      {Array.from({ length: rows }, (_, row) =>
        id === undefined ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: a row is its place
          <Text key={row}> </Text>
        ) : renderedRows !== undefined ? (
          // Pre-rendered ANSI half-block, iTerm2 OSC 1337, or Sixel row (never wrapped in Kitty ID colour).
          // biome-ignore lint/suspicious/noArrayIndexKey: a row is its place
          <Text key={row}>{renderedRows[row] ?? " "}</Text>
        ) : (
          // The colour is the number of the picture, and nobody sees it.
          // biome-ignore lint/suspicious/noArrayIndexKey: a row is its place
          <Text key={row} color={colourOf(id)}>
            {placeRow(row, columns)}
          </Text>
        ),
      )}
    </Box>
  );
}

/** Resolve a validated real local path and clickable link via answer-files.ts (or verified clipboard-pasted temp PNG). */
function resolveSafeImage(
  source: string,
  files: FindFile | undefined,
): { readonly file: string; readonly href?: string } | undefined {
  const name = fileOfAddress(source);
  if (name === undefined || files === undefined) return undefined;
  const found = files(name);
  if (found !== undefined) {
    const own = found.href !== undefined ? fileOfOwnAddress(found.href)?.path : undefined;
    const real = own ?? found.full.replace(/:\d+(?::\d+)?$/u, "");
    return { file: real, ...(found.href !== undefined ? { href: found.href } : {}) };
  }
  // Clipboard-pasted screenshots live under OS tmpdir (`omega-paste-<pid>-<rand>/picture-N.png`),
  // outside the workspace root; allow strictly confined verified pasted pictures to preview inline.
  if (path.isAbsolute(name) && isPastedPicture(name) && existsSync(name)) {
    try {
      const real = realpathSync(name);
      const safeTmp = realpathSync(tmpdir());
      if (real.startsWith(`${safeTmp}${path.sep}`) && isPastedPicture(real)) {
        return { file: real };
      }
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** Renders a Markdown `![title](source)` inline when graphics are available, else a crisp clickable fallback row. */
export function InlineMarkdownPicture({
  theme,
  on,
  files,
  title,
  source,
  fallbackText,
  width,
}: WithTheme & {
  readonly on: Fill | undefined;
  readonly files: FindFile | undefined;
  readonly title: string;
  readonly source: string;
  readonly fallbackText: string;
  readonly width: number;
}) {
  const ctx = useChatPictures();
  const resolved = resolveSafeImage(source, files);
  if (ctx !== undefined && resolved !== undefined) {
    return (
      <Picture
        theme={theme}
        title={title}
        name={source}
        file={resolved.file}
        href={resolved.href}
        head={ctx.looks(resolved.file)}
        isOver
        showMeta
        columns={width}
        room={roomForPicture(ctx.window, width)}
        pictures={ctx.pictures}
      />
    );
  }
  const gone = isGone(source, files);
  const row = bidiLtrText(fallbackText);
  return resolved?.href === undefined || gone ? (
    <Text color={toneColour(theme, "muted", on)} wrap="truncate-end">
      {row}
    </Text>
  ) : (
    <Text
      color={toneColour(theme, ANSWER_TONES.opens, on)}
      underline={!rolesOf(theme).hasColour}
      wrap="truncate-end"
    >
      {osc8Link(row, resolved.href)}
    </Text>
  );
}

/** Compact bounded media preview strip for user-attached or tool-produced local image files. */
export function MessageMedia({
  theme,
  refs,
  files,
  columns,
  maxRows = 6,
  indent = 0,
}: WithTheme & {
  readonly refs: readonly { readonly display: string; readonly title: string }[];
  readonly files: FindFile | undefined;
  readonly columns: number;
  readonly maxRows?: number;
  readonly indent?: number;
}) {
  const ctx = useChatPictures();
  if (refs.length === 0 || files === undefined) return null;
  const resolved = refs
    .map((ref) => {
      const safe = resolveSafeImage(ref.display, files);
      return safe === undefined ? undefined : { ...ref, ...safe };
    })
    .filter((item): item is NonNullable<typeof item> => item !== undefined);
  if (resolved.length === 0) return null;
  const width = Math.max(16, columns - indent);
  const pairRoom =
    ctx?.pictures !== undefined && resolved.length === 2
      ? roomForPicture(ctx.window, width, 2)
      : undefined;
  if (pairRoom !== undefined && ctx !== undefined) {
    const eachWidth = Math.max(16, Math.floor((width - 2) / 2));
    return (
      <Box paddingLeft={indent} flexDirection="row" gap={2}>
        {resolved.map((item) => (
          <Picture
            key={item.file}
            theme={theme}
            title={item.title}
            name={item.display}
            file={item.file}
            href={item.href}
            head={ctx.looks(item.file)}
            isOver
            showMeta
            maxRows={maxRows}
            columns={eachWidth}
            room={pairRoom}
            pictures={ctx.pictures}
          />
        ))}
      </Box>
    );
  }
  const singleRoom = ctx !== undefined ? roomForPicture(ctx.window, width, 1) : undefined;
  return (
    <Box paddingLeft={indent} flexDirection="column">
      {resolved.map((item) => (
        <Picture
          key={item.file}
          theme={theme}
          title={item.title}
          name={item.display}
          file={item.file}
          href={item.href}
          head={ctx?.looks(item.file)}
          isOver
          showMeta
          maxRows={maxRows}
          columns={width}
          room={singleRoom}
          pictures={ctx?.pictures}
        />
      ))}
    </Box>
  );
}
