const BOM = "﻿";
type LineEnding = "\n" | "\r\n" | "\r";

/** Preserve the encoding marker and untouched line endings while replacing one exact text occurrence. */
export function replaceExactWorkspaceText(bytes: Uint8Array, oldText: string, newText: string): string {
  // ignoreBOM=true means preserve, not discard, U+FEFF. Decode strictly before any mutation.
  const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  if (raw.includes("\0")) throw new Error("Workspace edit requires UTF-8 text");
  const bom = raw.startsWith(BOM) ? BOM : "";
  const source = bom ? raw.slice(BOM.length) : raw;
  const lineEnding = dominantLineEnding(source);
  const index = source.indexOf(oldText);
  if (!oldText.length || index < 0 || index !== source.lastIndexOf(oldText)) throw new Error("oldText must occur exactly once");
  const replacement = /[\r\n]/.test(source) ? newText.replace(/\r\n|\r|\n/g, lineEnding) : newText;
  return bom + source.slice(0, index) + replacement + source.slice(index + oldText.length);
}

function dominantLineEnding(text: string): LineEnding {
  const crlf = (text.match(/\r\n/g) ?? []).length;
  const cr = (text.match(/\r(?!\n)/g) ?? []).length;
  const lf = (text.match(/(?<!\r)\n/g) ?? []).length;
  if (crlf === 0 && cr === 0) return "\n";
  if (crlf >= cr && crlf >= lf) return "\r\n";
  if (cr > lf) return "\r";
  return "\n";
}
