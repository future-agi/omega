// Societies: fan-out limits. resolveFanOutConcurrency is the one parser every fan-out width
// goes through: unset gives the default of 4, and a value outside 1 to 32 is refused, naming the
// setting.
import { resolveFanOutConcurrency } from "@omega/core";

export async function main(): Promise<string[]> {
  const lines: string[] = [];
  for (const value of [undefined, "8", 32, "0", "64", "eight"]) {
    try {
      const width = resolveFanOutConcurrency(value, "OMEGA_SOCIETY_FAN_OUT_CONCURRENCY");
      lines.push(`${String(value)} -> ${width}`);
    } catch (error) {
      lines.push(`${String(value)} -> ${(error as Error).message}`); // (1)
    }
  }
  return lines;
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));
