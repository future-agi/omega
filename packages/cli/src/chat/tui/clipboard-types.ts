/**
 * Zero-dependency clipboard types and empty-clipboard user copy, extracted from clipboard.ts
 * so Composer (loaded by fast-boot on the first screen) never pulls clipboard-delivery,
 * pasted-picture, or OS process helpers into the stage-1 startup bundle.
 */

export type TuiClipboardEmptyReason = "missing-pngpaste" | "unavailable" | "ssh_remote_clipboard";

export type TuiClipboardContent =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "image"; readonly path: string }
  | { readonly kind: "empty"; readonly reason?: TuiClipboardEmptyReason };

/** Sync readers remain valid (tests, embedders); the real reader resolves asynchronously. */
export type TuiClipboardReader = () => TuiClipboardContent | Promise<TuiClipboardContent>;

export function clipboardEmptyMessage(content: TuiClipboardContent): string {
  if (content.kind !== "empty")
    return "nothing to paste (the clipboard is empty or unreadable here)";
  if (content.reason === "missing-pngpaste") {
    return "pngpaste is not installed; install it or use @<path> to attach an image";
  }
  if (content.reason === "ssh_remote_clipboard") {
    return "remote clipboard is unavailable; use your terminal's paste";
  }
  if (content.reason === "unavailable") {
    return "no system clipboard is available in this session; use @<path> for a remote image";
  }
  return "nothing to paste (the clipboard is empty or unreadable here)";
}
