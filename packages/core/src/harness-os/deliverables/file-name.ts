/**
 * @module harness-os/deliverables/file-name
 *
 * The one place a deliverable's title becomes a download name, shared by every engine's `export`.
 */

/** A name Windows keeps for a device; it refuses a file called `con.xlsx`. */
const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|(?:com|lpt)[\d¹²³])$/;
/** File systems allow 255 bytes for a name; this leaves room for the extension. */
const MAX_BYTES = 240;

/**
 * A file name without its extension: lowercased, with one dash for everything that is not a letter, a mark or a digit
 * of some language, so it is safe on Windows, macOS and Linux and a Japanese or Hindi title stays readable. A long
 * title is cut between letters. `fallback` names a title without any letter or digit.
 */
export function fileSlug(title: string, fallback: string, maxLength = 60): string {
  const slug = title
    .normalize("NFC")
    .toLowerCase()
    .replace(/[\u00AD\u200C\u200D]/g, "")
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, "-")
    .replace(/^[-\p{M}]+|-+$/gu, "");
  let name = "";
  let length = 0;
  for (const letter of slug.match(/\P{M}\p{M}*/gu) ?? []) {
    length += [...letter].length;
    if (length > maxLength || Buffer.byteLength(name + letter) > MAX_BYTES) break;
    name += letter;
  }
  name = name.replace(/-+$/, "");
  if (name.length === 0) return fallback;
  return WINDOWS_DEVICE.test(name) ? `${name}-${fallback}` : name;
}
