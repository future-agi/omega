// Reads the pixel size of a base64 JPEG from its start-of-frame marker, so the screencast test can
// check that maxWidth and maxHeight bound the frames Chromium sends.

/** Width and height of a JPEG, from its start-of-frame marker. */
export function jpegSize(base64: string): { width: number; height: number } {
  const bytes = Buffer.from(base64, "base64");
  let at = 2;
  while (at < bytes.length && !(bytes[at + 1]! >= 0xc0 && bytes[at + 1]! <= 0xc2)) {
    at += 2 + bytes.readUInt16BE(at + 2);
  }
  return { width: bytes.readUInt16BE(at + 7), height: bytes.readUInt16BE(at + 5) };
}
