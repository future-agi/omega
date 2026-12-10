// extractContentStreamText options: how string operands are decoded, the font state that carries
// across the streams of one page, and the character budget for one call.
import { extractContentStreamText } from "@omega/memory";

const header = "BT /F1 11 Tf 72 720 Td (Supplier terms) Tj ET"; // (1)
const body = "BT 72 700 Td (Net 30 days) Tj T* (Late fee 2%) Tj ET"; // no Tf of its own

export async function main() {
  const fonts: string[] = [];
  const decodeText = (bytes: Uint8Array, font: string | undefined) => {
    fonts.push(font ?? "none"); // (2)
    return new TextDecoder("latin1").decode(bytes);
  };
  const textState = { activeFont: undefined as string | undefined, fontStack: [] }; // (3)
  const options = { decodeText, textState };
  const page = [header, body].map((stream) => extractContentStreamText(stream, options));

  const budget = (maxOutputChars: number) => {
    try {
      return extractContentStreamText(body, { maxOutputChars }); // (4)
    } catch (error) {
      return (error as { code: string }).code;
    }
  };
  const latin1 = extractContentStreamText(header);
  return { page, fonts, latin1, fits: budget(23), over: budget(22) };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
