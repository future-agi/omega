/**
 * The chat without its normal screen parts: plain text, one input line, no colours, no cards. The crash boundary in the
 * App shows it when the normal screen failed twice. The chat itself lives outside that boundary, so the running answer,
 * the queue and the draft go on here. It must not draw anything with a component of the normal screen: a message that
 * cannot be drawn there would fail here too. The one exception, the approval card, stands behind its own guard.
 */
import { Box, Static, Text, useInput, type DOMElement } from "ink";
import {
  Component,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from "react";
import { sanitizeExternalTerminalText } from "../../terminal-text-sanitizer.js";
import type { LiveStreamStore } from "../live-stream-store.js";
import { tailWrappedRows } from "../live-viewport.js";
import { createPasteDecoder, keptTextErase, sanitizeStrayPromptText } from "../terminal-input.js";
import type { TuiMessage, TuiTool, TuiToolCard } from "../types.js";

export const PLAIN_SCREEN_NOTICE =
  "The normal screen failed twice, so the chat goes on here in plain text. Nothing was stopped or lost.";
export const PLAIN_SCREEN_KEYS =
  "Enter sends · Ctrl-C stops · /restart brings the normal screen back";
const HIDDEN_MENU =
  "A menu or form is open that this plain screen cannot show. Type /restart to get the normal screen back.";
/** An Enter this soon after the screen changed was meant for the screen before it. */
const ENTER_ARM_MS = 700;
const TOOL_ROWS = 6;
/** Rows below the text that is still coming: the running step, the state line, the keys, the input and the hints. */
const ROWS_BELOW = 10;

function toolText(tool: TuiToolCard | TuiTool): string {
  const state = tool.state === "ok" ? "done" : tool.state;
  const rows = (tool.summary ?? tool.output ?? "")
    .trimEnd()
    .split("\n")
    .filter((row) => row !== "");
  const more = rows.length > TOOL_ROWS ? [`  … ${rows.length - TOOL_ROWS} more lines`] : [];
  return [
    `[${state}] ${tool.name}${tool.detail === undefined ? "" : ` ${tool.detail}`}`,
    ...rows.slice(0, TOOL_ROWS).map((row) => `  ${row}`),
    ...more,
  ].join("\n");
}

/** One entry of the chat as plain text. An entry that cannot be read costs that entry, never the screen. */
export function plainMessageText(message: TuiMessage): string {
  try {
    const cards = message.toolGroup ?? (message.tool === undefined ? [] : [message.tool]);
    const body =
      message.compactionSummary !== undefined
        ? `${message.compactionSummary.label}\n${message.compactionSummary.text}`
        : cards.length > 0
          ? cards.map(toolText).join("\n")
          : message.text;
    const who = message.role === "user" ? "you: " : message.role === "assistant" ? "omega: " : "";
    return sanitizeExternalTerminalText(`${who}${body}`);
  } catch {
    return "(this entry cannot be shown here)";
  }
}

/** The approval card is a part of the normal screen. When it is what fails, nobody can answer it: `onFail` says so. */
class ApprovalGuard extends Component<
  { readonly children?: ReactNode; readonly onFail: () => void },
  { readonly failed: boolean }
> {
  override state = { failed: false };
  static getDerivedStateFromError(): { readonly failed: boolean } {
    return { failed: true };
  }
  override componentDidCatch(): void {
    this.props.onFail();
  }
  override render(): ReactNode {
    return this.state.failed ? null : this.props.children;
  }
}

export interface PlainChatScreenProps {
  readonly messages: readonly TuiMessage[];
  /** The first message to write below what the terminal already shows. */
  readonly from: number;
  /** Changes when the App cleared the terminal and everything has to be written again. */
  readonly resetKey: number;
  readonly live: Pick<LiveStreamStore, "subscribe" | "getSnapshot">;
  readonly tools: readonly TuiTool[];
  readonly busy: boolean;
  readonly statusLabel?: string | undefined;
  readonly queued: number;
  readonly columns: number;
  readonly rows: number;
  readonly fullscreen: boolean;
  /** The box the App keeps shorter than the terminal (live-region-cap.ts). */
  readonly regionRef?: RefObject<DOMElement | null>;
  readonly hint?: string | undefined;
  readonly menuOpen: boolean;
  readonly approval?:
    | { readonly id: string; readonly card: ReactNode; readonly onFail: () => void }
    | undefined;
  readonly draft: {
    readonly subscribe: (listener: () => void) => () => void;
    readonly getPaintedText: () => string;
  };
  readonly onType: (text: string) => void;
  readonly onErase: () => void;
  readonly onSubmit: (text: string) => void;
}

export function PlainChatScreen(props: PlainChatScreenProps): ReactNode {
  const { messages, columns, rows, fullscreen, approval, draft } = props;
  const live = useSyncExternalStore(props.live.subscribe, props.live.getSnapshot);
  const typed = useSyncExternalStore(draft.subscribe, draft.getPaintedText);
  const paste = useRef(createPasteDecoder());
  const shownAt = useRef(Date.now());
  // An open menu is worth a line after the command that opened it, not for the rest of the chat.
  const [menuLine, setMenuLine] = useState(true);

  const type = (text: string): void => {
    const kept = sanitizeStrayPromptText(text);
    if (kept !== undefined) props.onType(kept);
  };
  const send = (): void => {
    const text = draft.getPaintedText();
    if (Date.now() - shownAt.current < ENTER_ARM_MS || text.trim().length === 0) return;
    setMenuLine(text.trimStart().startsWith("/"));
    props.onSubmit(text);
  };
  useInput(
    (input, key) => {
      const erase = paste.current.isPasting() ? undefined : keptTextErase(input, key);
      if (erase !== undefined) {
        for (let left = erase.erased; left > 0; left -= 1) props.onErase();
        type(erase.text);
        return;
      }
      if (key.return && !paste.current.isPasting()) {
        if (key.shift || key.meta) type("\n");
        else send();
        return;
      }
      if (key.ctrl || key.meta || key.escape || key.tab) return; // the App's own keys
      for (const event of paste.current.push(input)) {
        if (event.kind === "submit") send();
        else if (event.kind === "newline") type("\n");
        else type(event.kind === "raw" ? input : event.text);
      }
    },
    { isActive: approval === undefined },
  );

  const width = Math.max(1, columns);
  const coming =
    live.streaming === "" ? "" : `omega: ${sanitizeExternalTerminalText(live.streaming)}`;
  const label = live.statusLabel ?? props.statusLabel;
  const running = props.tools.filter((tool) => tool.state === "running" || tool.state === "queued");
  const below = (
    <Box flexDirection="column" flexShrink={0}>
      {running.map((tool) => (
        <Text key={tool.id} wrap="truncate-end">
          {sanitizeExternalTerminalText(toolText({ ...tool, output: "", summary: "" }))}
        </Text>
      ))}
      <Text wrap="truncate-end">
        {`-- ${props.busy ? `working${label === undefined || label === "" ? "" : `: ${sanitizeExternalTerminalText(label)}`}` : "ready"}${props.queued > 0 ? ` · ${props.queued} queued` : ""}`}
      </Text>
      {approval !== undefined ? (
        <ApprovalGuard key={approval.id} onFail={approval.onFail}>
          {approval.card}
        </ApprovalGuard>
      ) : (
        <Text>{`> ${sanitizeExternalTerminalText(typed)}_`}</Text>
      )}
      {props.menuOpen && menuLine ? <Text>{HIDDEN_MENU}</Text> : null}
      {props.hint === undefined ? null : <Text>{props.hint}</Text>}
      <Text>{PLAIN_SCREEN_KEYS}</Text>
    </Box>
  );

  if (fullscreen) {
    const newest: string[] = coming === "" ? [] : [coming];
    for (let i = messages.length - 1, room = rows; i >= 0 && room > 0; i -= 1) {
      const text = plainMessageText(messages[i]!);
      newest.unshift(text);
      room -= text.split("\n").length + 1;
    }
    return (
      <Box flexDirection="column" height={Math.max(8, rows)}>
        <Box flexShrink={0}>
          <Text>{PLAIN_SCREEN_NOTICE}</Text>
        </Box>
        <Box
          flexDirection="column"
          flexGrow={1}
          flexShrink={1}
          overflowY="hidden"
          justifyContent="flex-end"
        >
          <Box flexShrink={0}>
            <Text>{tailWrappedRows(newest.join("\n\n"), width, rows).text}</Text>
          </Box>
        </Box>
        {below}
      </Box>
    );
  }
  return (
    <Box ref={props.regionRef} flexDirection="column">
      <Static key={props.resetKey} items={["", ...messages.slice(props.from)]} style={{ width }}>
        {(message) =>
          typeof message === "string" ? (
            <Box key="plain-screen-notice" marginY={1}>
              <Text>{PLAIN_SCREEN_NOTICE}</Text>
            </Box>
          ) : (
            <Box key={message.id} marginBottom={1}>
              <Text>{plainMessageText(message)}</Text>
            </Box>
          )
        }
      </Static>
      {coming === "" ? null : (
        <Box flexShrink={1} overflowY="hidden" flexDirection="column" justifyContent="flex-end">
          <Box flexShrink={0}>
            <Text>{tailWrappedRows(coming, width, Math.max(3, rows - ROWS_BELOW)).text}</Text>
          </Box>
        </Box>
      )}
      {below}
    </Box>
  );
}
