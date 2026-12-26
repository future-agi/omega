/**
 * Whether the message box stays at the bottom while the chat scrolls above it (the full-screen chat), when a chat opens.
 * `--fullscreen` says so for one start, `/message-box` for every one. The first screen and the chat that takes its place
 * ask here, so both open the same way.
 */
export interface MessageBoxChoices {
  readonly messageBox?: unknown;
  readonly motion?: unknown;
  readonly theme?: unknown;
  readonly skin?: unknown;
}

/** Below this many rows the chat itself would have almost none. */
const FEWEST_ROWS = 12;

export function messageBoxAtBottom(
  args: readonly string[],
  saved: MessageBoxChoices | undefined,
  terminal: { readonly isTTY?: boolean; readonly rows?: number },
  env: NodeJS.ProcessEnv,
): boolean {
  if (args.includes("--fullscreen")) return true;
  // `/access on`: a screen reader and a magnifier follow what the terminal prints.
  const isCalm = saved?.motion === "off" && saved.theme === "plain" && saved.skin === "mono";
  return (
    saved?.messageBox === "bottom" &&
    !isCalm &&
    terminal.isTTY === true &&
    env.TERM !== "dumb" &&
    (terminal.rows ?? 24) >= FEWEST_ROWS
  );
}
