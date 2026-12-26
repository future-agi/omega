import { Box, Text } from "ink";
import { useRef } from "react";
import type { WithTheme } from "../types.js";
import type { McpToolChecklistItem } from "../../mcp-tool-selection.js";
import { useLiveState } from "../live-state.js";
import { usePickerInput } from "../picker-input.js";
import { CHOICE_HINT, ChoiceHint, markOf } from "./choice-hint.js";
import { linesInView } from "./ChoiceScreen.js";

export interface McpToolsChecklistOverlayProps extends WithTheme {
  readonly server: string;
  readonly items: readonly McpToolChecklistItem[];
  readonly onToggle: (index: number) => void;
  readonly onSave: () => void;
  readonly onClose: () => void;
  readonly columns?: number;
  readonly maxVisible?: number;
}

/** Keys this soon after the overlay opens, or after a key dropped as type-ahead, are not meant for it. */
export const MCP_TOOLS_CHECKLIST_TYPE_AHEAD_MS = 300;

/**
 * Which tools of a connector Omega may use. Enter on a tool switches it on or off, and the first line saves the list, so a message typed
 * ahead ("fix it" + Enter) saves nothing. The list opens after a look at the connector, while somebody may still be typing: keys are
 * dropped until the typing pauses, and each dropped key restarts that wait. Space switches a tool too.
 */
export function McpToolsChecklistOverlay({
  theme,
  server,
  items,
  onToggle,
  onSave,
  onClose,
  columns,
  maxVisible = 12,
}: McpToolsChecklistOverlayProps) {
  // Line 0 saves; the tools are the lines behind it, and the first of them is marked at the start.
  const [sel, setSel, liveSel] = useLiveState(1);
  const quietUntil = useRef(Date.now() + MCP_TOOLS_CHECKLIST_TYPE_AHEAD_MS);
  const marked = Math.min(sel, items.length);
  const { start, end } = linesInView(items.length, Math.max(0, marked - 1), maxVisible);

  usePickerInput((ch, key, pasted) => {
    if (key.escape || (key.ctrl && ch === "c")) {
      onClose();
      return "closed";
    }
    const now = Date.now();
    if (now < quietUntil.current) {
      quietUntil.current = now + MCP_TOOLS_CHECKLIST_TYPE_AHEAD_MS;
      return;
    }
    if (pasted) return "for-message";
    const at = Math.min(liveSel(), items.length);
    if (key.upArrow || key.downArrow) {
      setSel(Math.min(Math.max(0, at + (key.upArrow ? -1 : 1)), items.length));
      return;
    }
    if (key.return) {
      if (at > 0) {
        onToggle(at - 1);
        return;
      }
      onSave();
      return "closed";
    }
    if (!/^ +$/u.test(ch)) return ch.length > 0 ? "drop" : undefined; // typed text, and the Enter that ends it, is not for this list
    if (at > 0) for (const _space of ch) onToggle(at - 1);
  });

  return (
    <Box flexDirection="column" paddingX={2} marginTop={1} {...(columns !== undefined ? { width: Math.max(8, columns) } : {})}>
      <Text color={theme.text} bold wrap="truncate-end">
        {`What Omega may use of ${server}`}
      </Text>
      <Text color={theme.muted} wrap="truncate-end">
        {items.length === 0 ? "It has no tools." : `${items.filter((item) => item.checked).length} of ${items.length} tools are on. Enter switches the marked one.`}
      </Text>
      <Box marginTop={1} flexDirection="column">
        <Text wrap="truncate-end">
          <Text color={theme.accentBright}>{markOf(marked === 0)}</Text>
          <Text color={theme.text} bold={marked === 0}>
            Save
          </Text>
        </Text>
        {items.slice(start, end).map((item, offset) => {
          const isMarked = start + offset + 1 === marked;
          return (
            <Text key={item.tool} wrap="truncate-end">
              <Text color={theme.accentBright}>{markOf(isMarked)}</Text>
              <Text color={theme.text} bold={isMarked}>
                {`${item.checked ? "[x]" : "[ ]"} ${item.tool}`}
              </Text>
              <Text color={theme.muted}>{`  ${item.grade}`}</Text>
            </Text>
          );
        })}
      </Box>
      <Box marginTop={1}>
        <ChoiceHint theme={theme} text={items.length > end - start && marked > 0 ? `${CHOICE_HINT} · ${marked} of ${items.length}` : CHOICE_HINT} />
      </Box>
    </Box>
  );
}
