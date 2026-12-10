// Strict parser for write-side-high-b2-clean-fuzz.SUMS (sha256sum format): `<64 lowercase hex>  <family>` per line.
const FAMILIES = ["runInput", "memoryTools", "builders", "durableKeys", "epochReplay"] as const;
const LINE = /^[0-9a-f]{64}  (runInput|memoryTools|builders|durableKeys|epochReplay)$/;

/** The family-to-digest map of a sidecar. Throws an Error naming the problem: bad line N, duplicate family X, missing family X. */
export function parseFuzzSums(text: string): Readonly<Record<string, string>> {
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const parsed: Record<string, string> = {};
  lines.forEach((line, index) => {
    const match = LINE.exec(line);
    if (match === null) throw new Error(`write-side-high-b2-clean-fuzz.SUMS: bad line ${index + 1}`);
    const family = match[1] as string;
    if (Object.hasOwn(parsed, family)) throw new Error(`write-side-high-b2-clean-fuzz.SUMS: duplicate family ${family}`);
    parsed[family] = line.slice(0, 64);
  });
  for (const family of FAMILIES) if (!Object.hasOwn(parsed, family)) throw new Error(`write-side-high-b2-clean-fuzz.SUMS: missing family ${family}`);
  return parsed;
}
