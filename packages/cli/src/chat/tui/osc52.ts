/**
 * Zero-dependency OSC-52 and OS clipboard write command helpers.
 * Extracted from transcript-source.ts so fast-boot (`clipboard.ts` -> `clipboard-delivery.ts`)
 * never pulls the full chat/TUI transcript runtime into the first-screen bundle.
 */

/**
 * The default OSC-52 payload limit. Terminals and tmux installations vary, so launches can
 * override it with OMEGA_OSC52_MAX_TEXT_BYTES when a larger or smaller payload is appropriate.
 */
export const OSC52_MAX_TEXT_BYTES = 56000;

export interface Osc52Options {
  readonly env?: NodeJS.ProcessEnv;
  readonly maxBytes?: number;
  readonly tmux?: boolean;
}

function osc52MaxTextBytes(options: Osc52Options): number {
  if (options.maxBytes !== undefined && Number.isFinite(options.maxBytes) && options.maxBytes > 0) {
    return Math.floor(options.maxBytes);
  }
  const configured = Number.parseInt(options.env?.OMEGA_OSC52_MAX_TEXT_BYTES ?? "", 10);
  return Number.isFinite(configured) && configured > 0 ? configured : OSC52_MAX_TEXT_BYTES;
}

/** The OSC-52 set-clipboard escape, or undefined when the text is over the configured cap. */
export function osc52Sequence(text: string, options: Osc52Options = {}): string | undefined {
  if (Buffer.byteLength(text, "utf8") > osc52MaxTextBytes(options)) {
    return undefined;
  }
  const sequence = `\u001b]52;c;${Buffer.from(text, "utf8").toString("base64")}\u0007`;
  if (
    options.tmux === true ||
    (options.tmux === undefined && options.env?.TMUX !== undefined && options.env.TMUX !== "")
  ) {
    // tmux consumes DCS passthrough only when the inner escape's ESC is doubled.
    return `\u001bPtmux;\u001b${sequence}\u001b\\`;
  }
  return sequence;
}

export interface ClipboardWriteCommand {
  readonly cmd: string;
  readonly args: readonly string[];
}

/** The OS clipboard bridges to try (in order) on each platform — stdin carries the text. */
export function clipboardWriteCommands(
  platform: NodeJS.Platform,
): readonly ClipboardWriteCommand[] {
  if (platform === "darwin") {
    return [{ cmd: "pbcopy", args: [] }];
  }
  if (platform === "win32") {
    // `clip` reads its input in the console's code page, which breaks every letter beyond ASCII.
    return [{ cmd: "cmd", args: ["/d", "/c", "chcp 65001>nul&clip"] }];
  }
  return [
    { cmd: "wl-copy", args: [] },
    { cmd: "xclip", args: ["-selection", "clipboard"] },
    { cmd: "xsel", args: ["--clipboard", "--input"] },
  ];
}
