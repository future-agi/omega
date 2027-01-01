/** The terminal tells when its window gets or loses the focus (`ESC [ I`, `ESC [ O`). Whoever switches it on switches it off. */
export const FOCUS_ENABLE = "\x1b[?1004h";
export const FOCUS_DISABLE = "\x1b[?1004l";

// It imports nothing: the first screen, which stands before the rest of the chat is loaded, hears of the focus too.
let hasFocus: boolean | undefined;
/** What the terminal last said about its focus; undefined takes it back, as when nobody asks the terminal any more. */
export const noteTerminalFocus = (isFocused: boolean | undefined): void => {
  hasFocus = isFocused;
};
export const terminalFocusNow = (): boolean | undefined => hasFocus;
