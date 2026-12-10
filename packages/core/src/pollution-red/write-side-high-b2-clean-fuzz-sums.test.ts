import { describe, expect, it } from "vitest";

// The parser is loaded per test so a missing module fails each named test rather than the whole file at import time.
// The digests below are invented placeholders, not the recorded fuzz digests.
const FAMILIES = ["runInput", "memoryTools", "builders", "durableKeys", "epochReplay"] as const;
const parse = async (text: string): Promise<Readonly<Record<string, string>>> =>
  ((await import("./write-side-high-b2-clean-fuzz-sums.fixture.js")) as { parseFuzzSums: (text: string) => Readonly<Record<string, string>> }).parseFuzzSums(text);
const line = (family: string, hex = "a".repeat(64)): string => `${hex}  ${family}`;
const wellFormed = (): string => `${FAMILIES.map((family) => line(family)).join("\n")}\n`;

describe("write-side-high-b2-clean-fuzz.SUMS parser", () => {
  it("parses a well-formed five-line sidecar into the five families", async () => {
    const parsed = await parse(wellFormed());
    expect(Object.keys(parsed)).toEqual([...FAMILIES]);
    for (const family of FAMILIES) expect(parsed[family]).toBe("a".repeat(64));
    expect(await parse(wellFormed().slice(0, -1))).toEqual(parsed);
  });

  it("rejects a digest line with one changed character", async () => {
    const lines = FAMILIES.map((family) => line(family));
    for (const changed of [`${"a".repeat(63)}A  durableKeys`, `${"a".repeat(63)}g  durableKeys`, `${"a".repeat(63)}  durableKeys`, `${"a".repeat(65)}  durableKeys`, `${"a".repeat(64)} durableKeys`]) {
      const text = `${lines.map((entry) => (entry.endsWith("durableKeys") ? changed : entry)).join("\n")}\n`;
      await expect(parse(text)).rejects.toThrow(/bad line 4/);
    }
  });

  it("rejects a sidecar missing a family", async () => {
    const text = `${FAMILIES.filter((family) => family !== "builders").map((family) => line(family)).join("\n")}\n`;
    await expect(parse(text)).rejects.toThrow(/missing family builders/);
  });

  it("rejects a sidecar naming a family twice", async () => {
    const text = `${[...FAMILIES, "memoryTools"].map((family) => line(family)).join("\n")}\n`;
    await expect(parse(text)).rejects.toThrow(/duplicate family memoryTools/);
  });
});
