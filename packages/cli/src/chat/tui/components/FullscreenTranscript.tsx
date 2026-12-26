import { Box, Text, type DOMElement } from "ink";
import { memo, useSyncExternalStore, type ReactNode, type RefObject } from "react";
import { belowLine } from "../fullscreen-scroll.js";
import type { TuiMessage, WithTheme } from "../types.js";
import { MessageLine } from "./MessageLine.js";
import type { TipsBarProps } from "./TipsBar.js";

export interface FullscreenTranscriptProps extends WithTheme {
  /** The messages around what is seen, oldest first. */
  readonly messages: readonly TuiMessage[];
  /** Rows between them and the running answer, which then stands out of sight. */
  readonly gap: number;
  /** What is new under a chat that is not at its end; undefined at the end. */
  readonly below: string | undefined;
  /** Read for whether something stands in the message box. */
  readonly draftStore: NonNullable<TipsBarProps["draftStore"]>;
  /** False while a question or a list has the keys. */
  readonly hasKeys: boolean;
  /** Esc goes down also when a message was begun: nothing runs that it would stop. */
  readonly escGoesDown: boolean;
  /** The key that finds words in the chat, unless it was given to something else. */
  readonly findKey: string | undefined;
  /** The window and the line below it: the live block's budget treats it as not-chrome. */
  readonly regionRef: RefObject<DOMElement | null>;
  /** The window (its measured height is the page size). */
  readonly viewportRef: RefObject<DOMElement | null>;
  /** The column in the window (every message is measured through it). */
  readonly contentRef: RefObject<DOMElement | null>;
  readonly columns: number;
  /** Max tool-output lines per card (verbose mode passes a large value). */
  readonly outputMax?: number;
  /** Render assistant replies as raw plain text (`--plain`). */
  readonly plain?: boolean;
  readonly progressGrouping?: boolean;
  /** `/access on`: who speaks is said in words. */
  readonly saysWho?: boolean;
  /** The answer that is being written. */
  readonly children?: ReactNode;
}

/**
 * The scrolling chat of `--fullscreen`. Its region takes whatever rows the fixed-height root has left (flex-basis 0,
 * so it never pushes the composer). The messages and the running answer sit in an ABSOLUTELY positioned column: out of
 * flow, Yoga lays it out at its natural height whatever the window's size, so a message taller than the window loses
 * whole rows at the window's edges instead of being squashed onto fewer rows. `useFullscreenTranscript` puts the column
 * to its place in every layout. Nothing inside the column may clip on its own (`overflow`): Ink applies only the
 * innermost clip. And nothing here may be lower than its content (a fixed height, `flexShrink`): what stands above the
 * window by its own height is not drawn at all, also when its text ran down into the window.
 */
export const FullscreenTranscript = memo(function FullscreenTranscript({ theme, messages, gap, below, draftStore, hasKeys, escGoesDown, findKey, regionRef, viewportRef, contentRef, columns, outputMax, plain = false, progressGrouping = true, saysWho = false, children }: FullscreenTranscriptProps) {
  const isWriting = useSyncExternalStore(draftStore.subscribe, draftStore.hasNonWhitespace);
  return (
    <Box ref={regionRef} flexDirection="column" flexGrow={1} flexShrink={1} flexBasis={0} overflow="hidden">
      <Box ref={viewportRef} flexDirection="column" flexGrow={1} flexShrink={1} flexBasis={0} overflow="hidden" justifyContent="flex-end">
        <Box ref={contentRef} position="absolute" width={columns} flexDirection="column">
          {messages.map((message) => (
            <Box key={message.id} flexDirection="column" flexShrink={0}>
              <MessageLine theme={theme} message={message} columns={columns} fullscreen {...(outputMax !== undefined ? { outputMax } : {})} {...(plain ? { plain: true } : {})} {...(!progressGrouping ? { progressGrouping: false } : {})} {...(saysWho ? { saysWho: true } : {})} />
            </Box>
          ))}
          {gap > 0 ? <Box key="gap" height={gap} flexShrink={0} /> : null}
          <Box key="running-answer" flexDirection="column" flexShrink={0}>{children}</Box>
        </Box>
      </Box>
      {below !== undefined ? (
        <Box paddingLeft={2} flexShrink={0}>
          <Text color={theme.dim} wrap="truncate-end">{belowLine(below, !hasKeys ? "none" : !isWriting ? "Enter" : escGoesDown ? "Esc" : "End", findKey)}</Text>
        </Box>
      ) : null}
    </Box>
  );
});
